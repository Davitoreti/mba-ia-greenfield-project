import { randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  ThrottlerStorage,
  type ThrottlerStorageService,
} from '@nestjs/throttler';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import storageConfig from '../src/config/storage.config';
import databaseConfig from '../src/config/database.config';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import {
  sha256,
  compositeSHA256,
  storageFixture,
  uploadPart,
} from '../src/storage/storage-test.fixture';
import {
  createVideoOwner,
  createVideoPersistenceTest,
} from '../src/test/video-persistence-test';
import { UploadSession } from '../src/uploads/entities/upload-session.entity';
import type { UploadSessionResponseDto } from '../src/uploads/dto/upload-session-response.dto';
import { Video } from '../src/videos/entities/video.entity';
import { VideosService } from '../src/videos/videos.service';
import { ProcessingOutboxService } from '../src/processing-outbox/processing-outbox.service';
import { ProcessingOutbox } from '../src/processing-outbox/entities/processing-outbox.entity';

describe('videos-upload-sessions-abort', () => {
  let storage: Awaited<ReturnType<typeof storageFixture>>;
  let harness: Awaited<ReturnType<typeof createVideoPersistenceTest>>;
  let app: INestApplication<App>;
  let ownerId: string;
  let token: string;
  let session: UploadSession;
  const path = '/videos/upload-sessions';

  beforeAll(async () => {
    storage = await storageFixture();
    harness = await createVideoPersistenceTest(
      storage.module.get<ConfigType<typeof storageConfig>>(storageConfig.KEY),
    );
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(databaseConfig.KEY)
      .useValue({
        ...databaseConfig(),
        name: harness.dataSource.options.database,
      })
      .overrideProvider(storageConfig.KEY)
      .useValue(
        storage.module.get<ConfigType<typeof storageConfig>>(storageConfig.KEY),
      )
      .compile();
    app = module.createNestApplication();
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
  });
  afterAll(async () => {
    try {
      if (app) await app.close();
    } finally {
      try {
        if (harness) await harness.close();
      } finally {
        if (storage) await storage.cleanup();
      }
    }
  });
  async function sign(id: string): Promise<string> {
    return app
      .get(JwtService)
      .signAsync({ sub: id, email: `${id}@example.test`, jti: randomUUID() });
  }
  beforeEach(async () => {
    app.get<ThrottlerStorageService>(ThrottlerStorage).storage.clear();
    ownerId = (await createVideoOwner(harness.dataSource)).ownerId;
    token = await sign(ownerId);
    const result = await request(app.getHttpServer())
      .post(path)
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', randomUUID())
      .send({
        originalFilename: 'parts.mp4',
        sizeBytes: 1000,
        contentType: 'video/mp4',
      })
      .expect(201);
    session = await harness.dataSource.manager.findOneByOrFail(UploadSession, {
      id: (result.body as UploadSessionResponseDto).uploadSessionId,
    });
  });
  const abort = (id = session.id, bearer = token) =>
    request(app.getHttpServer())
      .delete(`${path}/${id}`)
      .set('Authorization', `Bearer ${bearer}`);
  const persisted = () =>
    harness.dataSource.manager.findOneByOrFail(UploadSession, {
      id: session.id,
    });

  it('abortar-multipart', async () => {
    await uploadPart(
      storage.storage,
      session.objectKey,
      session.storageUploadId!,
      1,
      Buffer.from('partial upload'),
    );
    const response = await abort().expect(204);
    expect(response.text).toBe('');
    expect(await persisted()).toMatchObject({
      status: 'aborted',
      storageUploadId: null,
    });
    expect(await storage.storage.findMultipart(session.objectKey)).toBeNull();
  });
  it('repetir-aborto', async () => {
    const video = await harness.dataSource.manager.findOneByOrFail(Video, {
      id: session.videoId,
    });
    await abort().expect(204);
    await abort().expect(204);
    expect(await persisted()).toMatchObject({
      id: session.id,
      videoId: video.id,
      status: 'aborted',
    });
    expect(
      await harness.dataSource.manager.findOneByOrFail(Video, { id: video.id }),
    ).toEqual(video);
    expect(video.editorialStatus).toBe('draft');
    expect(await storage.storage.findMultipart(session.objectKey)).toBeNull();
  });
  it('preservar-original-aceito', async () => {
    const bytes = Buffer.from('accepted original');
    await uploadPart(
      storage.storage,
      session.objectKey,
      session.storageUploadId!,
      1,
      bytes,
    );
    const { parts } = await storage.storage.listParts(
      session.objectKey,
      session.storageUploadId!,
    );
    await storage.storage.complete(
      session.objectKey,
      session.storageUploadId!,
      parts,
      compositeSHA256([sha256(bytes)]),
    );
    await harness.dataSource.transaction(async (manager) => {
      await manager.update(UploadSession, session.id, {
        status: 'completed',
        completedAt: new Date(),
      });
      await harness.module
        .get(VideosService)
        .transition(session.videoId, 1, 'uploading', 'processing', manager);
      await harness.module
        .get(ProcessingOutboxService)
        .recordRequested(session.videoId, 1, manager);
    });
    const original = await storage.storage.head(session.objectKey);
    const events = await harness.dataSource.manager.findBy(ProcessingOutbox, {
      videoId: session.videoId,
    });
    const response = await abort().expect(409);
    expect(response.body).toMatchObject({
      statusCode: 409,
      error: 'UPLOAD_STATE_CONFLICT',
    });
    expect(await storage.storage.head(session.objectKey)).toEqual(original);
    const authorization = await storage.storage.authorizeRead(
      session.objectKey,
    );
    const downloaded = await fetch(authorization.url);
    expect(Buffer.from(await downloaded.arrayBuffer())).toEqual(bytes);
    expect(
      await harness.dataSource.manager.findBy(ProcessingOutbox, {
        videoId: session.videoId,
      }),
    ).toEqual(events);
    expect(await persisted()).toMatchObject({ status: 'completed' });
    expect(
      await harness.dataSource.manager.findOneByOrFail(Video, {
        id: session.videoId,
      }),
    ).toMatchObject({ technicalStatus: 'processing' });
  });
  it('exigir-autenticacao', async () => {
    await request(app.getHttpServer())
      .delete(`${path}/${session.id}`)
      .expect(401);
    expect(await persisted()).toMatchObject({ status: 'uploading' });
    expect(await storage.storage.findMultipart(session.objectKey)).toBe(
      session.storageUploadId,
    );
  });
  it('ocultar-sessao-alheia', async () => {
    const other = (await createVideoOwner(harness.dataSource)).ownerId;
    const bearer = await sign(other);
    const foreign = await abort(session.id, bearer).expect(404);
    const missing = await abort(randomUUID(), bearer).expect(404);
    expect(foreign.body).toEqual(missing.body);
    expect(foreign.body).toMatchObject({ error: 'UPLOAD_SESSION_NOT_FOUND' });
    expect(await storage.storage.findMultipart(session.objectKey)).toBe(
      session.storageUploadId,
    );
    await abort('invalid-uuid').expect(400);
  });
});
