import { randomUUID } from 'node:crypto';
import {
  createServer,
  createConnection,
  type Server,
  type Socket,
} from 'node:net';
import { UploadPartCommand } from '@aws-sdk/client-s3';
import { Test } from '@nestjs/testing';
import { getQueueToken } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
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
import queueConfig from '../src/config/queue.config';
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
import { Video } from '../src/videos/entities/video.entity';
import { ProcessingOutbox } from '../src/processing-outbox/entities/processing-outbox.entity';
import { OutboxRelayService } from '../src/processing-outbox/outbox-relay.service';
import { VIDEO_PROCESSING_QUEUE } from '../src/queues/queues.constants';
import type { CompleteUploadDto } from '../src/uploads/dto/complete-upload.dto';
import type { UploadSessionResponseDto } from '../src/uploads/dto/upload-session-response.dto';
import { configureUploadControlBodyParser } from '../src/uploads/upload-control-body-parser';

describe('videos-upload-sessions-completion', () => {
  let storage: Awaited<ReturnType<typeof storageFixture>>;
  let harness: Awaited<ReturnType<typeof createVideoPersistenceTest>>;
  let app: INestApplication<App>;
  let ownerId: string;
  let token: string;
  let session: UploadSession;
  let input: CompleteUploadDto;
  let redisGateway: Server;
  let redisPort: number;
  const sockets = new Set<Socket>();
  const path = '/videos/upload-sessions';
  const bytes = Buffer.from('real media fixture');

  async function openRedisGateway(): Promise<void> {
    redisGateway = createServer((socket) => {
      const upstream = createConnection({ host: 'redis', port: 6379 });
      sockets.add(socket);
      sockets.add(upstream);
      socket.on('error', () => upstream.destroy());
      upstream.on('error', () => socket.destroy());
      socket.on('close', () => {
        sockets.delete(socket);
        upstream.destroy();
      });
      upstream.on('close', () => {
        sockets.delete(upstream);
        socket.destroy();
      });
      socket.pipe(upstream).pipe(socket);
    });
    await new Promise<void>((resolve, reject) => {
      redisGateway.once('error', reject);
      redisGateway.listen(redisPort ?? 0, '0.0.0.0', resolve);
    });
    const address = redisGateway.address();
    if (!address || typeof address === 'string')
      throw new Error('Redis gateway has no TCP address');
    redisPort = address.port;
  }
  async function closeRedisGateway(): Promise<void> {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) =>
      redisGateway.close((error) => (error ? reject(error) : resolve())),
    );
  }
  beforeAll(async () => {
    storage = await storageFixture();
    harness = await createVideoPersistenceTest(
      storage.module.get<ConfigType<typeof storageConfig>>(storageConfig.KEY),
    );
    await openRedisGateway();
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
      // A real TCP gateway isolates outage testing from the development worker.
      .overrideProvider(queueConfig.KEY)
      .useValue({
        ...queueConfig(),
        host: 'nestjs-api',
        port: redisPort,
        prefix: `completion-${randomUUID()}`,
      })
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
  });
  afterAll(async () => {
    try {
      if (app) {
        try {
          await app.get(OutboxRelayService).beforeApplicationShutdown();
          await app
            .get<Queue>(getQueueToken(VIDEO_PROCESSING_QUEUE))
            .obliterate({ force: true });
        } finally {
          await app.close();
        }
      }
    } finally {
      try {
        if (redisGateway?.listening) await closeRedisGateway();
      } finally {
        try {
          if (harness) await harness.close();
        } finally {
          if (storage) await storage.cleanup();
        }
      }
    }
  });
  beforeEach(async () => {
    app.get<ThrottlerStorageService>(ThrottlerStorage).storage.clear();
    ownerId = (await createVideoOwner(harness.dataSource)).ownerId;
    token = await app.get(JwtService).signAsync({
      sub: ownerId,
      email: `${ownerId}@example.test`,
      jti: randomUUID(),
    });
    const result = await request(app.getHttpServer())
      .post(path)
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', randomUUID())
      .send({
        originalFilename: 'clip.mp4',
        sizeBytes: bytes.length,
        contentType: 'video/mp4',
      })
      .expect(201);
    session = await harness.dataSource.manager.findOneByOrFail(UploadSession, {
      id: (result.body as UploadSessionResponseDto).uploadSessionId,
    });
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
    input = {
      parts: parts.map(({ partNumber, etag, checksumSHA256 }) => ({
        partNumber,
        etag,
        checksumSHA256,
      })),
      checksumSHA256: compositeSHA256(parts.map((part) => part.checksumSHA256)),
    };
  });
  const complete = (id = session.id, bearer = token) =>
    request(app.getHttpServer())
      .post(`${path}/${id}/completion`)
      .set('Authorization', `Bearer ${bearer}`)
      .send(input);
  const persisted = () =>
    harness.dataSource.manager.findOneByOrFail(UploadSession, {
      id: session.id,
    });
  const eventCount = () =>
    harness.dataSource.manager.countBy(ProcessingOutbox, {
      videoId: session.videoId,
    });

  it('aceitar-original-integro', async () => {
    const response = await complete().expect(202);
    expect(response.body).toEqual({
      videoId: session.videoId,
      publicId: expect.any(String) as string,
      status: 'processing',
    });
    expect(await persisted()).toMatchObject({
      status: 'completed',
      completedAt: expect.any(Date) as Date,
    });
    expect(
      await harness.dataSource.manager.findOneByOrFail(Video, {
        id: session.videoId,
      }),
    ).toMatchObject({
      technicalStatus: 'processing',
      originalObjectKey: session.objectKey,
      sizeBytes: String(bytes.length),
    });
    expect(await eventCount()).toBe(1);
  });
  it('repetir-conclusao', async () => {
    const initial = await complete().expect(202);
    expect((await complete().expect(202)).body).toEqual(initial.body);
    await harness.dataSource.manager.update(Video, session.videoId, {
      technicalStatus: 'ready',
      playbackObjectKey: session.objectKey,
      thumbnailObjectKey: session.objectKey,
      durationSeconds: 1,
      mediaMetadata: {
        container: 'mp4',
        videoCodec: 'h264',
        audioCodec: null,
        width: 16,
        height: 16,
      },
    });
    expect((await complete().expect(200)).body).toEqual({
      ...(initial.body as object),
      status: 'ready',
    });
    expect(await eventCount()).toBe(1);
  });
  it('rejeitar-tamanho-real-excessivo', async () => {
    // Real 10,000,000,001-byte multipart object; one 64 MiB buffer is reused.
    // This tests size rejection only. Full valid-video/resource evidence is SI-03.8.
    const block = Buffer.alloc(64 * 1024 * 1024, 0x61);
    const blockChecksum = sha256(block);
    let remaining = 10_000_000_001;
    const parts: CompleteUploadDto['parts'] = [];
    for (let partNumber = 1; remaining > 0; partNumber++) {
      const body = block.subarray(0, Math.min(block.length, remaining));
      const checksumSHA256 =
        body.length === block.length ? blockChecksum : sha256(body);
      const uploaded = await storage.client.send(
        new UploadPartCommand({
          Bucket: storage.bucket,
          Key: session.objectKey,
          UploadId: session.storageUploadId!,
          PartNumber: partNumber,
          Body: body,
          ChecksumSHA256: checksumSHA256,
        }),
      );
      if (!uploaded.ETag) throw new Error('Provider omitted ETag');
      parts.push({ partNumber, etag: uploaded.ETag, checksumSHA256 });
      remaining -= body.length;
    }
    input = {
      parts,
      checksumSHA256: compositeSHA256(parts.map((part) => part.checksumSHA256)),
    };
    // Completion creates the excessive object outside the API, as in crash recovery.
    await storage.storage.complete(
      session.objectKey,
      session.storageUploadId!,
      parts,
      input.checksumSHA256,
    );
    try {
      expect(await storage.storage.head(session.objectKey)).toMatchObject({
        sizeBytes: 10_000_000_001,
      });
      const rejected = await complete().expect(413);
      expect(rejected.body).toMatchObject({ error: 'VIDEO_TOO_LARGE' });
      expect(await persisted()).toMatchObject({ status: 'rejected' });
      expect(await eventCount()).toBe(0);
    } finally {
      await storage.storage.remove(session.objectKey);
    }
  }, 900000);
  it('rejeitar-integridade-divergente', async () => {
    // Recover a real completed object whose provider checksum differs from the
    // expected checksum. Length remains correct, so only integrity can fail.
    await storage.storage.complete(
      session.objectKey,
      session.storageUploadId!,
      input.parts,
      input.checksumSHA256,
    );
    const parts = input.parts.map((part) => ({
      ...part,
      checksumSHA256: sha256(Buffer.from('different bytes')),
    }));
    input = {
      parts: parts.map(({ partNumber, etag, checksumSHA256 }) => ({
        partNumber,
        etag,
        checksumSHA256,
      })),
      checksumSHA256: compositeSHA256(parts.map((part) => part.checksumSHA256)),
    };
    const response = await complete().expect(422);
    expect(response.body).toMatchObject({ error: 'UPLOAD_INTEGRITY_MISMATCH' });
    expect(await persisted()).toMatchObject({ status: 'rejected' });
    expect(await eventCount()).toBe(0);
  });
  it('aceitar-com-redis-indisponivel', async () => {
    // Prove the real upstream is reachable before disabling only this app's gateway.
    const ping = await new Promise<string>((resolve, reject) => {
      const socket = createConnection(
        { host: 'nestjs-api', port: redisPort },
        () => socket.write('*1\r\n$4\r\nPING\r\n'),
      );
      socket.once('data', (data) => {
        resolve(data.toString());
        socket.destroy();
      });
      socket.once('error', reject);
    });
    expect(ping).toBe('+PONG\r\n');
    await closeRedisGateway();
    try {
      await expect(
        new Promise<void>((resolve, reject) => {
          const socket = createConnection(
            { host: 'nestjs-api', port: redisPort },
            () => {
              socket.destroy();
              resolve();
            },
          );
          socket.once('error', reject);
        }),
      ).rejects.toMatchObject({ code: 'ECONNREFUSED' });
      await complete().expect(202);
      expect(await eventCount()).toBe(1);
    } finally {
      await openRedisGateway();
    }
  });
  it('evitar-commit-parcial', async () => {
    await harness.dataSource.query(
      `CREATE FUNCTION fail_completion() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'controlled completion failure'; END $$`,
    );
    await harness.dataSource.query(
      'CREATE TRIGGER fail_completion BEFORE INSERT ON processing_outbox FOR EACH ROW EXECUTE FUNCTION fail_completion()',
    );
    try {
      const response = await complete();
      expect(response.status).toBeGreaterThanOrEqual(500);
      expect(await persisted()).toMatchObject({
        status: 'completing',
        completedAt: null,
      });
      expect(
        await harness.dataSource.manager.findOneByOrFail(Video, {
          id: session.videoId,
        }),
      ).toMatchObject({
        technicalStatus: 'uploading',
        originalObjectKey: null,
      });
      expect(await eventCount()).toBe(0);
    } finally {
      await harness.dataSource.query(
        'DROP TRIGGER fail_completion ON processing_outbox',
      );
      await harness.dataSource.query('DROP FUNCTION fail_completion()');
    }
    await complete().expect(202);
    expect(await eventCount()).toBe(1);
  });
  it('validar-lista-de-partes', async () => {
    input.parts.push(input.parts[0]);
    await complete().expect(400);
    expect(await eventCount()).toBe(0);
    // A normal 100 KiB parser would reject this control manifest before domain
    // validation. 1000 real-shaped entries fit within the bounded 2 MiB parser.
    input.parts = Array.from({ length: 1000 }, (_, index) => ({
      ...input.parts[0],
      partNumber: index + 1,
    }));
    input.checksumSHA256 = compositeSHA256(
      input.parts.map((part) => part.checksumSHA256),
    );
    expect(Buffer.byteLength(JSON.stringify(input))).toBeGreaterThan(102400);
    const manifest = await complete().expect(400);
    expect(manifest.body).toMatchObject({ error: 'UPLOAD_PARTS_INVALID' });
    expect(await eventCount()).toBe(0);
  });
  it('proteger-conclusao', async () => {
    await request(app.getHttpServer())
      .post(`${path}/${session.id}/completion`)
      .send(input)
      .expect(401);
    const other = await createVideoOwner(harness.dataSource);
    const otherToken = await app.get(JwtService).signAsync({
      sub: other.ownerId,
      email: 'other@example.test',
      jti: randomUUID(),
    });
    const foreign = await complete(session.id, otherToken).expect(404);
    const missing = await complete(randomUUID(), otherToken).expect(404);
    expect(foreign.body).toEqual(missing.body);
    expect(foreign.body).toMatchObject({ error: 'UPLOAD_SESSION_NOT_FOUND' });
    expect(await persisted()).toMatchObject({ status: 'uploading' });
    expect(await eventCount()).toBe(0);
  });
});
