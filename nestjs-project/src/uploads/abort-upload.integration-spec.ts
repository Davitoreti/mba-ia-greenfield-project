import type { ConfigType } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import storageConfig from '../config/storage.config';
import { STORAGE, type StoragePort } from '../storage/storage.port';
import { StorageError } from '../storage/storage.errors';
import { storageFixture, uploadPart } from '../storage/storage-test.fixture';
import {
  createVideoOwner,
  createVideoPersistenceTest,
} from '../test/video-persistence-test';
import { UploadSession } from './entities/upload-session.entity';
import { Video } from '../videos/entities/video.entity';
import { AbortUploadService } from './abort-upload.service';
import { StartUploadService } from './start-upload.service';
import { StorageUnavailableException } from './start-upload.exceptions';
import { UploadStateConflictException } from './upload-session.exceptions';
import { UploadSessionsRepository } from './upload-sessions.repository';

describe('Abort with PostgreSQL and MinIO', () => {
  let storage: Awaited<ReturnType<typeof storageFixture>>;
  let harness: Awaited<ReturnType<typeof createVideoPersistenceTest>>;
  let session: UploadSession;
  let ownerId: string;
  let service: AbortUploadService;
  beforeAll(async () => {
    storage = await storageFixture();
    harness = await createVideoPersistenceTest(
      storage.module.get<ConfigType<typeof storageConfig>>(storageConfig.KEY),
    );
    service = harness.module.get(AbortUploadService);
  });
  afterAll(async () => {
    try {
      if (harness) await harness.close();
    } finally {
      if (storage) await storage.cleanup();
    }
  });
  beforeEach(async () => {
    ownerId = (await createVideoOwner(harness.dataSource)).ownerId;
    const result = await harness.module
      .get(StartUploadService)
      .start(ownerId, 'abort', {
        originalFilename: 'clip.mp4',
        sizeBytes: 100,
        contentType: 'video/mp4',
      });
    session = await harness.dataSource.manager.findOneByOrFail(UploadSession, {
      id: result.response.uploadSessionId,
    });
  });
  afterEach(() => jest.restoreAllMocks());
  const persisted = () =>
    harness.dataSource.manager.findOneByOrFail(UploadSession, {
      id: session.id,
    });

  it('cleans real uploaded parts and preserves the exact draft across repeated concurrent aborts', async () => {
    await uploadPart(
      storage.storage,
      session.objectKey,
      session.storageUploadId!,
      1,
      Buffer.from('partial bytes'),
    );
    const video = await harness.dataSource.manager.findOneByOrFail(Video, {
      id: session.videoId,
    });
    await Promise.all([
      service.abort(ownerId, session.id),
      service.abort(ownerId, session.id),
    ]);
    const restarted = await Test.createTestingModule({
      providers: [
        AbortUploadService,
        UploadSessionsRepository,
        { provide: DataSource, useValue: harness.dataSource },
        { provide: STORAGE, useValue: storage.storage },
      ],
    }).compile();
    try {
      await restarted.get(AbortUploadService).abort(ownerId, session.id);
    } finally {
      await restarted.close();
    }
    expect(await persisted()).toMatchObject({
      status: 'aborted',
      storageUploadId: null,
    });
    expect(await storage.storage.findMultipart(session.objectKey)).toBeNull();
    expect(
      await harness.dataSource.manager.findOneByOrFail(Video, {
        id: session.videoId,
      }),
    ).toEqual(video);
  });
  it('commits durable intent before a transient failure, releases the lock, and permits a later retry', async () => {
    const adapter = harness.module.get<StoragePort>(STORAGE);
    jest.spyOn(adapter, 'abort').mockImplementationOnce(async () => {
      // A second connection can lock the row while external I/O is pending.
      await harness.dataSource.transaction(async (manager) => {
        await manager.query("SET LOCAL lock_timeout = '1s'");
        const row = await manager.findOneOrFail(UploadSession, {
          where: { id: session.id },
          lock: { mode: 'pessimistic_write' },
        });
        expect(row).toMatchObject({
          status: 'aborted',
          storageUploadId: session.storageUploadId,
        });
      });
      throw new StorageError('STORAGE_UNAVAILABLE');
    });
    await expect(service.abort(ownerId, session.id)).rejects.toThrow(
      StorageUnavailableException,
    );
    expect(await storage.storage.findMultipart(session.objectKey)).toBe(
      session.storageUploadId,
    );
    expect(await persisted()).toMatchObject({
      status: 'aborted',
      storageUploadId: session.storageUploadId,
    });
    jest.restoreAllMocks();
    await service.abort(ownerId, session.id);
    expect(await storage.storage.findMultipart(session.objectKey)).toBeNull();
    expect(await persisted()).toMatchObject({
      status: 'aborted',
      storageUploadId: null,
    });
  });
  it('discovers an orphan multipart whose activation never committed', async () => {
    await harness.dataSource.manager.update(UploadSession, session.id, {
      status: 'initiating',
      storageUploadId: null,
    });
    await service.abort(ownerId, session.id);
    expect(await storage.storage.findMultipart(session.objectKey)).toBeNull();
    expect(await persisted()).toMatchObject({
      status: 'aborted',
      storageUploadId: null,
    });
  });
  it('respects a completion claim committed by a competing transaction', async () => {
    const runner = harness.dataSource.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      await runner.manager.findOneOrFail(UploadSession, {
        where: { id: session.id },
        lock: { mode: 'pessimistic_write' },
      });
      await runner.manager.update(UploadSession, session.id, {
        status: 'completing',
      });
      const abort = service.abort(ownerId, session.id);
      const assertion = expect(abort).rejects.toThrow(
        UploadStateConflictException,
      );
      await runner.commitTransaction();
      await assertion;
      expect(await persisted()).toMatchObject({
        status: 'completing',
        storageUploadId: session.storageUploadId,
      });
      expect(await storage.storage.findMultipart(session.objectKey)).toBe(
        session.storageUploadId,
      );
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
  });
});
