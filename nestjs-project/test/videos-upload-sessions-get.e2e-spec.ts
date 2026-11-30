import { randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  ThrottlerStorage,
  type ThrottlerStorageService,
} from '@nestjs/throttler';
import {
  ListMultipartUploadsCommand,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import storageConfig from '../src/config/storage.config';
import databaseConfig from '../src/config/database.config';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import {
  sha256,
  storageFixture,
  uploadPart,
} from '../src/storage/storage-test.fixture';
import {
  createVideoOwner,
  createVideoPersistenceTest,
} from '../src/test/video-persistence-test';
import { UploadSession } from '../src/uploads/entities/upload-session.entity';
import type { UploadSessionResponseDto } from '../src/uploads/dto/upload-session-response.dto';
import type { GetUploadResponseDto } from '../src/uploads/dto/get-upload-response.dto';

describe('videos-upload-sessions-get', () => {
  let storage: Awaited<ReturnType<typeof storageFixture>>;
  let harness: Awaited<ReturnType<typeof createVideoPersistenceTest>>;
  let app: INestApplication<App>;
  let ownerId: string;
  let token: string;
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
    token = await sign(ownerId);
  });
  async function sign(id: string): Promise<string> {
    return app
      .get(JwtService)
      .signAsync({ sub: id, email: `${id}@example.test`, jti: randomUUID() });
  }
  async function start(): Promise<UploadSession> {
    const result = await request(app.getHttpServer())
      .post(path)
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', randomUUID())
      .send({
        originalFilename: 'resume.mp4',
        sizeBytes: 10000000,
        contentType: 'video/mp4',
      })
      .expect(201);
    return harness.dataSource.manager.findOneByOrFail(UploadSession, {
      id: (result.body as UploadSessionResponseDto).uploadSessionId,
    });
  }
  const get = (id: string, bearer = token) =>
    request(app.getHttpServer())
      .get(`${path}/${id}`)
      .set('Authorization', `Bearer ${bearer}`);

  it('listar-partes-com-cursor', async () => {
    const session = await start();
    const body = Buffer.from('checksum-verified received bytes');
    // Cross the real S3 ListParts page boundary without allocating large media.
    for (let offset = 0; offset < 1001; offset += 20) {
      await Promise.all(
        Array.from({ length: Math.min(20, 1001 - offset) }, (_, index) =>
          storage.client.send(
            new UploadPartCommand({
              Bucket: storage.bucket,
              Key: session.objectKey,
              UploadId: session.storageUploadId!,
              PartNumber: offset + index + 1,
              Body: body,
              ChecksumSHA256: sha256(body),
            }),
          ),
        ),
      );
    }
    const first = (await get(session.id).expect(200))
      .body as GetUploadResponseDto;
    expect(first).toMatchObject({
      videoId: session.videoId,
      uploadSessionId: session.id,
      status: 'uploading',
      expiresAt: session.expiresAt.toISOString(),
      nextPartNumberMarker: 1000,
    });
    expect(first.publicId).toMatch(/^[A-Za-z0-9_-]{12}$/);
    expect(Object.keys(first).sort()).toEqual(
      [
        'videoId',
        'publicId',
        'uploadSessionId',
        'status',
        'expiresAt',
        'parts',
        'nextPartNumberMarker',
      ].sort(),
    );
    expect(first.parts).toHaveLength(1000);
    const last = (
      await get(session.id)
        .query({ partNumberMarker: first.nextPartNumberMarker })
        .expect(200)
    ).body as GetUploadResponseDto;
    expect(last.nextPartNumberMarker).toBeNull();
    const parts = [...first.parts, ...last.parts];
    expect(parts.map((part) => part.partNumber)).toEqual(
      Array.from({ length: 1001 }, (_, i) => i + 1),
    );
    for (const part of parts) {
      expect(part).toEqual({
        partNumber: part.partNumber,
        sizeBytes: body.length,
        etag: expect.any(String) as unknown,
        checksumSHA256: sha256(body),
      });
      expect(part.etag).not.toBe('');
    }
    const end = (
      await get(session.id).query({ partNumberMarker: 1001 }).expect(200)
    ).body as GetUploadResponseDto;
    expect(end.parts).toEqual([]);
    expect(end.nextPartNumberMarker).toBeNull();
  }, 120000);

  it('retomar-apos-reinicio', async () => {
    const session = await start();
    await uploadPart(
      storage.storage,
      session.objectKey,
      session.storageUploadId!,
      1,
      Buffer.from('persistent received part'),
    );
    const before = (await get(session.id).expect(200))
      .body as GetUploadResponseDto;
    await app.close();
    await bootstrap();
    const after = (await get(session.id).expect(200))
      .body as GetUploadResponseDto;
    expect(after).toEqual(before);
    const uploads = await storage.client.send(
      new ListMultipartUploadsCommand({
        Bucket: storage.bucket,
        Prefix: session.objectKey,
      }),
    );
    expect(uploads.Uploads).toHaveLength(1);
    expect(uploads.Uploads?.[0].UploadId).toBe(session.storageUploadId);
  });

  it('ocultar-sessao-alheia', async () => {
    const session = await start();
    // Expiry must not disclose the existence of a foreign session either.
    await harness.dataSource.manager.update(UploadSession, session.id, {
      expiresAt: new Date(0),
    });
    const other = await createVideoOwner(harness.dataSource);
    const otherToken = await sign(other.ownerId);
    const foreign = await get(session.id, otherToken).expect(404);
    const absent = await get(randomUUID(), otherToken).expect(404);
    expect(foreign.body as unknown).toEqual(absent.body as unknown);
    expect(foreign.body as unknown).toEqual({
      statusCode: 404,
      error: 'UPLOAD_SESSION_NOT_FOUND',
      message: 'Upload session not found',
    });
  });

  it('rejeitar-sessao-expirada', async () => {
    const session = await start();
    await harness.dataSource.manager.update(UploadSession, session.id, {
      expiresAt: new Date(0),
    });
    const result = await get(session.id).expect(410);
    expect(result.body as unknown).toEqual({
      statusCode: 410,
      error: 'UPLOAD_SESSION_EXPIRED',
      message: 'Upload session has expired',
    });
  });

  it('exigir-autenticacao', async () => {
    const session = await start();
    const result = await request(app.getHttpServer())
      .get(`${path}/${session.id}`)
      .expect(401);
    expect(result.body as unknown).not.toHaveProperty('parts');
  });

  it('validar-cursor', async () => {
    const session = await start();
    const result = await get(session.id)
      .query({ partNumberMarker: 'not-an-integer' })
      .expect(400);
    expect(result.body as unknown).toMatchObject({
      statusCode: 400,
      error: 'VALIDATION_ERROR',
    });
  });
});
