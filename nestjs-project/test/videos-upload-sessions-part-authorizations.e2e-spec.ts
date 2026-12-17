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
import { sha256, storageFixture } from '../src/storage/storage-test.fixture';
import {
  createVideoOwner,
  createVideoPersistenceTest,
} from '../src/test/video-persistence-test';
import { UploadSession } from '../src/uploads/entities/upload-session.entity';
import type { UploadSessionResponseDto } from '../src/uploads/dto/upload-session-response.dto';
import type { AuthorizePartsResponseDto } from '../src/uploads/dto/authorize-parts-response.dto';
import type { GetUploadResponseDto } from '../src/uploads/dto/get-upload-response.dto';

describe('videos-upload-sessions-part-authorizations', () => {
  let storage: Awaited<ReturnType<typeof storageFixture>>;
  let harness: Awaited<ReturnType<typeof createVideoPersistenceTest>>;
  let app: INestApplication<App>;
  let ownerId: string;
  let token: string;
  let session: UploadSession;
  const path = '/videos/upload-sessions';
  const bytes = Buffer.from('direct upload from client');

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
  const input = (numbers = [1]) => ({
    partNumbers: numbers,
    checksums: numbers.map((partNumber) => ({
      partNumber,
      checksumSHA256: sha256(bytes),
    })),
  });
  const authorize = (body = input(), bearer = token, id = session.id) =>
    request(app.getHttpServer())
      .post(`${path}/${id}/part-authorizations`)
      .set('Authorization', `Bearer ${bearer}`)
      .send(body);
  const get = () =>
    request(app.getHttpServer())
      .get(`${path}/${session.id}`)
      .set('Authorization', `Bearer ${token}`);

  it('autorizar-put-direto', async () => {
    const result = await authorize().expect(200);
    const body = result.body as AuthorizePartsResponseDto;
    expect(Object.keys(body)).toEqual(['parts']);
    expect(body.parts).toHaveLength(1);
    const part = body.parts[0];
    expect(Object.keys(part).sort()).toEqual(
      ['partNumber', 'url', 'headers', 'expiresAt'].sort(),
    );
    expect(part.headers).toEqual({ 'x-amz-checksum-sha256': sha256(bytes) });
    expect(part.partNumber).toBe(1);
    expect(new URL(part.url).hostname).toBe('minio');
    const response = await fetch(part.url, {
      method: 'PUT',
      headers: part.headers,
      body: bytes,
      credentials: 'omit',
    });
    await response.arrayBuffer();
    expect(response.status).toBe(200);
    const received = (await get().expect(200)).body as GetUploadResponseDto;
    expect(received.parts[0]).toMatchObject({
      partNumber: 1,
      sizeBytes: bytes.length,
      checksumSHA256: sha256(bytes),
    });
  });
  it('renovar-sem-perder-partes', async () => {
    const initial = (await authorize().expect(200))
      .body as AuthorizePartsResponseDto;
    const response = await fetch(initial.parts[0].url, {
      method: 'PUT',
      headers: initial.parts[0].headers,
      body: bytes,
    });
    await response.arrayBuffer();
    expect(response.status).toBe(200);
    const before = (await get().expect(200)).body as GetUploadResponseDto;
    await authorize(input([2])).expect(200);
    const renewed = (await authorize(input([2])).expect(200))
      .body as AuthorizePartsResponseDto;
    expect(renewed.parts[0].partNumber).toBe(2);
    expect((await get().expect(200)).body as unknown).toEqual(before);
    const after = await harness.dataSource.manager.findOneByOrFail(
      UploadSession,
      { id: session.id },
    );
    expect(after.storageUploadId).toBe(session.storageUploadId);
  });
  it('limitar-validade', async () => {
    const deadline = new Date(Date.now() + 30000);
    await harness.dataSource.manager.update(UploadSession, session.id, {
      expiresAt: deadline,
    });
    const before = Date.now();
    const body = (await authorize().expect(200))
      .body as AuthorizePartsResponseDto;
    const expiresAt = Date.parse(String(body.parts[0].expiresAt));
    expect(expiresAt).toBeLessThanOrEqual(deadline.getTime());
    expect(expiresAt).toBeLessThanOrEqual(before + 900000);
    expect(expiresAt).toBeGreaterThan(before);
  });
  it('rejeitar-expirada', async () => {
    await harness.dataSource.manager.update(UploadSession, session.id, {
      expiresAt: new Date(0),
    });
    const result = await authorize().expect(410);
    expect(result.body as unknown).toMatchObject({
      statusCode: 410,
      error: 'UPLOAD_SESSION_EXPIRED',
    });
    expect(result.body as unknown).not.toHaveProperty('parts');
  });
  it('validar-partes-duplicadas', async () => {
    const result = await authorize(input([1, 1])).expect(400);
    expect(result.body as unknown).toMatchObject({
      statusCode: 400,
      error: 'VALIDATION_ERROR',
    });
    expect(result.body as unknown).not.toHaveProperty('parts');
  });
  it('proteger-propriedade', async () => {
    const endpoint = `${path}/${session.id}/part-authorizations`;
    await request(app.getHttpServer()).post(endpoint).send(input()).expect(401);
    const other = await createVideoOwner(harness.dataSource);
    const otherToken = await sign(other.ownerId);
    const foreign = await authorize(input(), otherToken).expect(404);
    const absent = await authorize(input(), otherToken, randomUUID()).expect(
      404,
    );
    expect(foreign.body as unknown).toEqual(absent.body as unknown);
    expect(foreign.body as unknown).toMatchObject({
      statusCode: 404,
      error: 'UPLOAD_SESSION_NOT_FOUND',
    });
  });
});
