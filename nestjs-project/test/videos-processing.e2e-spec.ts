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
import { VideoProcessingStateService } from '../src/videos/video-processing-state.service';
import { Video } from '../src/videos/entities/video.entity';

describe('videos-processing', () => {
  let fixture: Awaited<ReturnType<typeof videoStatusFixture>>;
  let app: INestApplication<App>;
  let ownerId: string;
  let token: string;
  const prefix = `si036-${randomUUID()}`;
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
  const path = (publicId: string): string => `/videos/${publicId}/processing`;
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

  test('consultar-estado-persistido', async () => {
    const video = await fixture.ready(ownerId);
    await closeApp();
    await bootstrap();
    const result = await request(app.getHttpServer())
      .get(path(video.publicId))
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(result.body).toEqual({
      publicId: video.publicId,
      status: 'ready',
      metadata: {
        ...video.mediaMetadata,
        durationSeconds: video.durationSeconds,
        sizeBytes: video.sizeBytes,
      },
      error: null,
    });
    expect(JSON.stringify(result.body)).not.toMatch(
      /ObjectKey|progress|percent|signature/i,
    );
  }, 30000);

  test('consultar-erro-sanitizado', async () => {
    const video = await fixture.harness.module
      .get(VideosService)
      .createDraft(ownerId, 'failed.mp4');
    await fixture.harness.dataSource
      .getRepository(Video)
      .update(video.id, { technicalStatus: 'processing' });
    await fixture.harness.module
      .get(VideoProcessingStateService)
      .exclusively(video.id, 1, async ({ fail }) => {
        await fail({
          error: 'PROCESSING_FAILED',
          message: 'ffmpeg /tmp/secret --password=secret stack trace',
          retryable: true,
        });
      });
    const result = await request(app.getHttpServer())
      .get(path(video.publicId))
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(result.body).toEqual({
      publicId: video.publicId,
      status: 'error',
      metadata: null,
      error: {
        error: 'PROCESSING_FAILED',
        message: 'Video processing failed',
        retryable: true,
      },
    });
    expect(JSON.stringify(result.body)).not.toMatch(/ffmpeg|tmp|secret|stack/);
  });

  test('proteger-consulta', async () => {
    const video = await fixture.harness.module
      .get(VideosService)
      .createDraft(ownerId, 'private.mp4');
    await request(app.getHttpServer()).get(path(video.publicId)).expect(401);
    const other = await createVideoOwner(fixture.harness.dataSource);
    const otherToken = await sign(other.ownerId);
    const foreign = await request(app.getHttpServer())
      .get(path(video.publicId))
      .set('Authorization', `Bearer ${otherToken}`)
      .expect(404);
    const missing = await request(app.getHttpServer())
      .get(path('missing12345'))
      .set('Authorization', `Bearer ${token}`)
      .expect(404);
    expect(foreign.body).toEqual(missing.body);
    expect(missing.body).toEqual({
      statusCode: 404,
      error: 'VIDEO_NOT_FOUND',
      message: 'Video not found',
    });
  });

  test('consultar-processamento-pendente', async () => {
    const video = await fixture.harness.module
      .get(VideosService)
      .createDraft(ownerId, 'pending.mp4');
    for (const status of ['uploading', 'processing'] as const) {
      await fixture.harness.dataSource
        .getRepository(Video)
        .update(video.id, { technicalStatus: status });
      const result = await request(app.getHttpServer())
        .get(path(video.publicId))
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      expect(result.body).toEqual({
        publicId: video.publicId,
        status,
        metadata: null,
        error: null,
      });
    }
  });
});
