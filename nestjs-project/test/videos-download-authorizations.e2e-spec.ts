import { setTimeout } from 'node:timers/promises';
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
import videoDeliveryConfig from '../src/config/video-delivery.config';
import { VIDEO_PROCESSING_QUEUE } from '../src/queues/queues.constants';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import { configureUploadControlBodyParser } from '../src/uploads/upload-control-body-parser';
import { createVideoOwner } from '../src/test/video-persistence-test';
import { videoStatusFixture } from '../src/test/video-status-test.fixture';
import { VideosService } from '../src/videos/videos.service';

import { Video } from '../src/videos/entities/video.entity';

describe('videos-download-authorizations', () => {
  let fixture: Awaited<ReturnType<typeof videoStatusFixture>>;
  let app: INestApplication<App>;
  let ownerId: string;
  let token: string;
  const prefix = `si0362-${randomUUID()}`;
  async function closeApp(): Promise<void> {
    try {
      await app
        .get<Queue>(getQueueToken(VIDEO_PROCESSING_QUEUE))
        .obliterate({ force: true });
    } finally {
      await app.close();
    }
  }
  async function bootstrap(ttlSeconds = 900): Promise<void> {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(databaseConfig.KEY)
      .useValue({
        ...databaseConfig(),
        name: fixture.harness.dataSource.options.database,
      })
      .overrideProvider(storageConfig.KEY)
      .useValue(fixture.config)
      .overrideProvider(videoDeliveryConfig.KEY)
      .useValue({ ttlSeconds })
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
    `/videos/${publicId}/download-authorizations`;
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
      };
    }
  > {
    return request(app.getHttpServer())
      .post(path(publicId))
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
  }

  test('baixar-original-validado', async () => {
    const video = await fixture.ready(ownerId);
    const result = await authorize(video.publicId);
    expect(Object.keys(result.body).sort()).toEqual([
      'expiresAt',
      'publicId',
      'url',
    ]);
    expect(result.body.publicId).toBe(video.publicId);
    expect(Date.parse(result.body.expiresAt)).toBeGreaterThan(Date.now());
    expect(Date.parse(result.body.expiresAt)).toBeLessThanOrEqual(
      Date.now() + 900000,
    );
    expect(new URL(result.body.url).searchParams.get('X-Amz-Expires')).toBe(
      '900',
    );
    const original = await fixture.storage.storage.authorizeRead(
      video.originalObjectKey!,
    );
    const expected = await fetch(original.url);
    const download = await fetch(result.body.url);
    expect(download.status).toBe(200);
    expect(download.headers.get('content-disposition')).toContain(
      'attachment;',
    );
    expect(Buffer.from(await download.arrayBuffer())).toEqual(
      Buffer.from(await expected.arrayBuffer()),
    );
    expect(
      await fixture.storage.storage.head(video.originalObjectKey!),
    ).not.toBeNull();
    expect(
      await fixture.storage.storage.head(video.playbackObjectKey!),
    ).not.toBeNull();
  }, 30000);

  test('sanitizar-nome-perigoso', async () => {
    const video = await fixture.ready(ownerId);
    const draft = await fixture.harness.module
      .get(VideosService)
      .createDraft(
        ownerId,
        '../unsafe\\vídeo "original"\r\nX-Injected: yes.mp4',
      );
    await fixture.harness.dataSource.getRepository(Video).update(video.id, {
      originalFilename: draft.originalFilename,
    });
    const result = await authorize(video.publicId);
    const download = await fetch(result.body.url);
    const disposition = download.headers.get('content-disposition')!;
    expect(download.status).toBe(200);
    expect(disposition).toMatch(/^attachment;/);
    const filename = decodeURIComponent(
      disposition.split("filename*=UTF-8''")[1],
    );
    expect(filename).toBe(draft.originalFilename);
    expect(filename).not.toMatch(/[\r\n/\\]/);
    expect(disposition).toContain('%22original%22');
    expect(download.headers.has('x-injected')).toBe(false);
    const original = await fixture.storage.storage.authorizeRead(
      video.originalObjectKey!,
    );
    const expected = await fetch(original.url);
    expect(Buffer.from(await download.arrayBuffer())).toEqual(
      Buffer.from(await expected.arrayBuffer()),
    );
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

  test('ocultar-video-alheio', async () => {
    const video = await fixture.ready(ownerId);
    const other = await createVideoOwner(fixture.harness.dataSource);
    const foreign = await request(app.getHttpServer())
      .post(path(video.publicId))
      .set('Authorization', `Bearer ${await sign(other.ownerId)}`)
      .expect(404);
    const missing = await request(app.getHttpServer())
      .post(path('missing12345'))
      .set('Authorization', `Bearer ${token}`)
      .expect(404);
    expect(foreign.body).toEqual(missing.body);
    expect(missing.body).toMatchObject({ error: 'VIDEO_NOT_FOUND' });
    expect(missing.body).not.toHaveProperty('url');
  }, 30000);

  test('expirar-url', async () => {
    await closeApp();
    try {
      await bootstrap(2);
      const video = await fixture.ready(ownerId);
      const result = await authorize(video.publicId);
      expect(new URL(result.body.url).searchParams.get('X-Amz-Expires')).toBe(
        '2',
      );
      const before = await fetch(result.body.url);
      await before.arrayBuffer();
      expect(before.status).toBe(200);
      await setTimeout(3200);
      const after = await fetch(result.body.url);
      expect(after.ok).toBe(false);
      expect(await after.text()).toContain('expired');
    } finally {
      await closeApp();
      await bootstrap();
    }
  }, 30000);

  test('exigir-autenticacao', async () => {
    const result = await request(app.getHttpServer())
      .post(path('missing12345'))
      .expect(401);
    expect(result.body).not.toHaveProperty('url');
  });
});
