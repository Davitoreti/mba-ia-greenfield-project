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
import { ListMultipartUploadsCommand } from '@aws-sdk/client-s3';
import { AppModule } from '../src/app.module';
import storageConfig from '../src/config/storage.config';
import databaseConfig from '../src/config/database.config';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import { storageFixture } from '../src/storage/storage-test.fixture';
import {
  createVideoPersistenceTest,
  createVideoOwner,
} from '../src/test/video-persistence-test';
import { UploadSession } from '../src/uploads/entities/upload-session.entity';
import { Video } from '../src/videos/entities/video.entity';
import type { UploadSessionResponseDto } from '../src/uploads/dto/upload-session-response.dto';

describe('POST /videos/upload-sessions', () => {
  let storage: Awaited<ReturnType<typeof storageFixture>>;
  let harness: Awaited<ReturnType<typeof createVideoPersistenceTest>>;
  let app: INestApplication<App>;
  let ownerId: string;
  let token: string;
  const input = {
    originalFilename: '../my-clip.mp4',
    sizeBytes: 100,
    contentType: 'video/mp4',
  };
  const path = '/videos/upload-sessions';
  async function bootstrap(): Promise<void> {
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
  }
  beforeAll(async () => {
    storage = await storageFixture();
    harness = await createVideoPersistenceTest(
      storage.module.get<ConfigType<typeof storageConfig>>(storageConfig.KEY),
    );
    await bootstrap();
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
  beforeEach(async () => {
    app.get<ThrottlerStorageService>(ThrottlerStorage).storage.clear();
    ownerId = (await createVideoOwner(harness.dataSource)).ownerId;
    token = await app.get(JwtService).signAsync({
      sub: ownerId,
      email: 'owner@example.test',
      jti: randomUUID(),
    });
  });
  const start = (key: string, body = input) =>
    request(app.getHttpServer())
      .post(path)
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', key)
      .send(body);

  it('criar-rascunho: 201 with persistent draft, owned channel and sanitized title', async () => {
    const result = await start('create').expect(201);
    const body = result.body as UploadSessionResponseDto;
    expect(body).toEqual({
      videoId: expect.any(String) as unknown,
      publicId: expect.stringMatching(/^[A-Za-z0-9_-]{12}$/) as unknown,
      uploadSessionId: expect.any(String) as unknown,
      status: 'uploading',
      expiresAt: expect.any(String) as unknown,
    });
    const session = await harness.dataSource.manager.findOneByOrFail(
      UploadSession,
      {
        id: body.uploadSessionId,
      },
    );
    const video = await harness.dataSource.manager.findOneOrFail(Video, {
      where: { id: body.videoId },
      relations: { channel: true },
    });
    expect(video).toMatchObject({
      title: 'my-clip.mp4',
      originalFilename: 'my-clip.mp4',
      editorialStatus: 'draft',
    });
    expect(video.channel.user_id).toBe(ownerId);
    expect(session.ownerId).toBe(ownerId);
    expect(
      session.expiresAt.getTime() - session.createdAt.getTime(),
    ).toBeCloseTo(86400000, -3);
  });
  it('repetir-inicio-idempotente: 200 and same multipart after restarting the application', async () => {
    const first = await start('repeat').expect(201);
    await app.close();
    await bootstrap();
    const repeated = await start('repeat').expect(200);
    expect(repeated.body).toEqual(first.body);
    const sessions = await harness.dataSource.manager.findBy(UploadSession, {
      ownerId,
    });
    expect(sessions).toHaveLength(1);
    const uploads = await storage.client.send(
      new ListMultipartUploadsCommand({
        Bucket: storage.bucket,
        Prefix: sessions[0].objectKey,
      }),
    );
    expect(uploads.Uploads).toHaveLength(1);
    expect(
      await harness.dataSource.manager.countBy(Video, {
        id: (first.body as UploadSessionResponseDto).videoId,
      }),
    ).toBe(1);
  });
  it('rejeitar-chave-conflitante: 409 preserves the original reservation', async () => {
    await start('conflict').expect(201);
    const response = await start('conflict', {
      ...input,
      sizeBytes: 101,
    }).expect(409);
    expect(response.body).toMatchObject({
      statusCode: 409,
      error: 'IDEMPOTENCY_CONFLICT',
      message: expect.any(String) as unknown,
    });
    expect(
      await harness.dataSource.manager.countBy(UploadSession, { ownerId }),
    ).toBe(1);
  });
  it('limitar-sessoes-ativas: third request returns 409', async () => {
    await start('one').expect(201);
    await start('two').expect(201);
    const response = await start('three').expect(409);
    expect(response.body).toMatchObject({
      statusCode: 409,
      error: 'UPLOAD_SESSION_LIMIT',
    });
    expect(
      await harness.dataSource.manager.countBy(UploadSession, { ownerId }),
    ).toBe(2);
  });
  it('rejeitar-anonimo-e-excesso: rejects unauthorized requests and bytes above limit without allocation', async () => {
    const count = await harness.dataSource.manager.count(Video);
    const before = await storage.client.send(
      new ListMultipartUploadsCommand({ Bucket: storage.bucket }),
    );
    await request(app.getHttpServer())
      .post(path)
      .set('Idempotency-Key', 'anonymous')
      .send(input)
      .expect(401);
    const response = await start('large', {
      ...input,
      sizeBytes: 10000000001,
    }).expect(413);
    expect(response.body).toMatchObject({
      statusCode: 413,
      error: 'VIDEO_TOO_LARGE',
    });
    expect(
      await harness.dataSource.manager.countBy(UploadSession, { ownerId }),
    ).toBe(0);
    expect(await harness.dataSource.manager.count(Video)).toBe(count);
    const after = await storage.client.send(
      new ListMultipartUploadsCommand({ Bucket: storage.bucket }),
    );
    expect(after.Uploads?.length ?? 0).toBe(before.Uploads?.length ?? 0);
  });
  it('validar-request: global validation and required Idempotency-Key reject invalid requests', async () => {
    const response = await request(app.getHttpServer())
      .post(path)
      .set('Authorization', `Bearer ${token}`)
      .send({ sizeBytes: 100, contentType: 'video/mp4' })
      .expect(400);
    expect(response.body).toMatchObject({
      statusCode: 400,
      error: expect.any(String) as unknown,
      message: expect.anything() as unknown,
    });
    await request(app.getHttpServer())
      .post(path)
      .set('Authorization', `Bearer ${token}`)
      .send(input)
      .expect(400);
    expect(
      await harness.dataSource.manager.countBy(UploadSession, { ownerId }),
    ).toBe(0);
  });
});
