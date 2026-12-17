import { randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { getQueueToken } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import {
  ThrottlerStorage,
  type ThrottlerStorageService,
} from '@nestjs/throttler';
import request from 'supertest';
import type { Response } from 'supertest';
import type { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import databaseConfig from '../src/config/database.config';
import storageConfig from '../src/config/storage.config';
import queueConfig from '../src/config/queue.config';
import { VIDEO_PROCESSING_QUEUE } from '../src/queues/queues.constants';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import { configureUploadControlBodyParser } from '../src/uploads/upload-control-body-parser';
import { createVideoOwner } from '../src/test/video-persistence-test';
import { videoStatusFixture } from '../src/test/video-status-test.fixture';
import { VideosService } from '../src/videos/videos.service';

import { Video } from '../src/videos/entities/video.entity';

describe('videos-playback-authorizations', () => {
  let fixture: Awaited<ReturnType<typeof videoStatusFixture>>;
  let app: INestApplication<App>;
  let ownerId: string;
  let token: string;
  const prefix = `si0361-${randomUUID()}`;
  async function closeApp(): Promise<void> {
    try {
      await app
        .get<Queue>(getQueueToken(VIDEO_PROCESSING_QUEUE))
        .obliterate({ force: true });
    } finally {
      await app.close();
    }
  }
  async function bootstrap(): Promise<void> {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(databaseConfig.KEY)
      .useValue({
        ...databaseConfig(),
        name: fixture.harness.dataSource.options.database,
      })
      .overrideProvider(storageConfig.KEY)
      .useValue(fixture.config)
      .overrideProvider(queueConfig.KEY)
      .useValue({ ...queueConfig(), prefix })
      .compile();
    app = module.createNestApplication();
    configureUploadControlBodyParser(app);
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(
      new DomainExceptionFilter(),
      new ValidationExceptionFilter(),
    );
    await app.init();
  }
  async function sign(id: string): Promise<string> {
    return app
      .get(JwtService)
      .signAsync({ sub: id, email: `${id}@example.test`, jti: randomUUID() });
  }
  const path = (publicId: string): string =>
    `/videos/${publicId}/playback-authorizations`;
  beforeAll(async () => {
    fixture = await videoStatusFixture();
    await bootstrap();
  }, 30000);
  afterAll(async () => {
    try {
      if (app) await closeApp();
    } finally {
      if (fixture) await fixture.close();
    }
  });
  beforeEach(async () => {
    app.get<ThrottlerStorageService>(ThrottlerStorage).storage.clear();
    ownerId = (await createVideoOwner(fixture.harness.dataSource)).ownerId;
    token = await sign(ownerId);
  });

  async function authorize(publicId: string): Promise<
    Omit<Response, 'body'> & {
      body: {
        publicId: string;
        url: string;
        expiresAt: string;
        contentType: string;
      };
    }
  > {
    return request(app.getHttpServer())
      .post(path(publicId))
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
  }

  test('autorizar-derivado-pronto', async () => {
    const video = await fixture.ready(ownerId);
    const before = Date.now();
    const result = await authorize(video.publicId);
    expect(Object.keys(result.body).sort()).toEqual([
      'contentType',
      'expiresAt',
      'publicId',
      'url',
    ]);
    expect(result.body).toMatchObject({
      publicId: video.publicId,
      contentType: 'video/mp4',
    });
    const expiry = Date.parse(result.body.expiresAt);
    expect(expiry).toBeGreaterThan(before);
    expect(expiry).toBeLessThanOrEqual(Date.now() + 900000);
    const url = new URL(result.body.url);
    expect(decodeURIComponent(url.pathname)).toContain(video.playbackObjectKey);
    expect(url.searchParams.get('X-Amz-Expires')).toBe('900');
    url.search = '';
    const unsigned = await fetch(url);
    await unsigned.arrayBuffer();
    expect(unsigned.status).toBe(403);
  }, 30000);

  test('ler-range-direto', async () => {
    const video = await fixture.ready(ownerId);
    const result = await authorize(video.publicId);
    const url = result.body.url;
    const full = await fetch(url);
    const expected = Buffer.from(await full.arrayBuffer());
    for (const [start, end] of [
      [0, 1023],
      [1024, 2047],
    ]) {
      const partial = await fetch(url, {
        headers: { Range: `bytes=${start}-${end}` },
      });
      const bytes = Buffer.from(await partial.arrayBuffer());
      expect(partial.status).toBe(206);
      expect(partial.headers.get('content-range')).toBe(
        `bytes ${start}-${end}/${expected.length}`,
      );
      expect(partial.headers.get('content-length')).toBe('1024');
      expect(partial.headers.get('content-type')).toBe('video/mp4');
      expect(bytes).toEqual(expected.subarray(start, end + 1));
      expect(bytes.length).toBeLessThan(expected.length);
    }
  }, 30000);

  test('rejeitar-range-invalido', async () => {
    const video = await fixture.ready(ownerId);
    const result = await authorize(video.publicId);
    const object = await fixture.storage.storage.head(video.playbackObjectKey!);
    const response = await fetch(result.body.url, {
      headers: { Range: `bytes=${object!.sizeBytes}-` },
    });
    await response.arrayBuffer();
    expect(response.status).toBe(416);
  }, 30000);

  test('rejeitar-video-nao-pronto', async () => {
    for (const technicalStatus of [
      'uploading',
      'processing',
      'error',
    ] as const) {
      const video = await fixture.harness.module
        .get(VideosService)
        .createDraft(ownerId, 'pending.mp4');
      await fixture.harness.dataSource
        .getRepository(Video)
        .update(video.id, { technicalStatus });
      const result = await request(app.getHttpServer())
        .post(path(video.publicId))
        .set('Authorization', `Bearer ${token}`)
        .expect(409);
      expect(result.body).toEqual({
        statusCode: 409,
        error: 'VIDEO_NOT_READY',
        message: 'Video is not ready',
      });
      expect(result.body).not.toHaveProperty('url');
    }
  });

  test('proteger-emissao', async () => {
    const video = await fixture.ready(ownerId);
    await request(app.getHttpServer()).post(path(video.publicId)).expect(401);
    const other = await createVideoOwner(fixture.harness.dataSource);
    const otherToken = await sign(other.ownerId);
    const foreign = await request(app.getHttpServer())
      .post(path(video.publicId))
      .set('Authorization', `Bearer ${otherToken}`)
      .expect(404);
    const missing = await request(app.getHttpServer())
      .post(path('missing12345'))
      .set('Authorization', `Bearer ${token}`)
      .expect(404);
    expect(foreign.body).toEqual(missing.body);
    expect(missing.body).toMatchObject({ error: 'VIDEO_NOT_FOUND' });
    expect(missing.body).not.toHaveProperty('url');
  }, 30000);
});
