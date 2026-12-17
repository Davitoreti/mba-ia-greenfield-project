import { randomUUID } from 'node:crypto';
import { Test, type TestingModule } from '@nestjs/testing';
import { DataSource, type EntityManager } from 'typeorm';
import { STORAGE } from '../storage/storage.port';
import { StorageError } from '../storage/storage.errors';
import type { UploadSession } from './entities/upload-session.entity';
import { AbortUploadService } from './abort-upload.service';
import { UploadSessionsRepository } from './upload-sessions.repository';
import { StorageUnavailableException } from './start-upload.exceptions';
import {
  UploadSessionNotFoundException,
  UploadStateConflictException,
} from './upload-session.exceptions';

describe('AbortUploadService', () => {
  let module: TestingModule;
  let service: AbortUploadService;
  let session: UploadSession;
  let inTransaction: boolean;
  const ownerId = randomUUID();
  const manager = {} as EntityManager;
  const committedManager = {} as EntityManager;
  const sessions = {
    lockOwned: jest.fn(),
    markAborted: jest.fn(),
    clearAbortedMultipart: jest.fn(),
  };
  const storage = { abort: jest.fn(), findMultipart: jest.fn() };
  beforeAll(async () => {
    module = await Test.createTestingModule({
      providers: [
        AbortUploadService,
        { provide: UploadSessionsRepository, useValue: sessions },
        { provide: STORAGE, useValue: storage },
        {
          provide: DataSource,
          useValue: {
            manager: committedManager,
            transaction: async (
              callback: (manager: EntityManager) => Promise<UploadSession>,
            ) => {
              inTransaction = true;
              try {
                return await callback(manager);
              } finally {
                inTransaction = false;
              }
            },
          },
        },
      ],
    }).compile();
    service = module.get(AbortUploadService);
  });
  afterAll(async () => module.close());
  beforeEach(() => {
    jest.resetAllMocks();
    session = {
      id: randomUUID(),
      ownerId,
      objectKey: 'videos/test/original',
      storageUploadId: 'multipart',
      status: 'uploading',
    } as UploadSession;
    sessions.lockOwned.mockResolvedValue(session);
    storage.abort.mockImplementation(() => {
      expect(inTransaction).toBe(false);
      expect(sessions.markAborted).toHaveBeenCalled();
      return Promise.resolve();
    });
  });
  it('commits owner-scoped abort intent before storage, clearing the ID only afterward', async () => {
    await service.abort(ownerId, session.id);
    expect(sessions.lockOwned).toHaveBeenCalledWith(
      session.id,
      ownerId,
      manager,
    );
    expect(storage.abort).toHaveBeenCalledWith(session.objectKey, 'multipart');
    expect(sessions.clearAbortedMultipart).toHaveBeenCalledWith(
      session.id,
      committedManager,
    );
  });
  it('hides missing and foreign sessions without storage access', async () => {
    sessions.lockOwned.mockResolvedValue(null);
    await expect(service.abort(ownerId, session.id)).rejects.toThrow(
      UploadSessionNotFoundException,
    );
    expect(storage.abort).not.toHaveBeenCalled();
    expect(storage.findMultipart).not.toHaveBeenCalled();
  });
  it.each(['completing', 'completed'] as const)(
    'preserves completion claimed as %s',
    async (status) => {
      session.status = status;
      await expect(service.abort(ownerId, session.id)).rejects.toThrow(
        UploadStateConflictException,
      );
      expect(sessions.markAborted).not.toHaveBeenCalled();
      expect(storage.abort).not.toHaveBeenCalled();
    },
  );
  it('repeats an already cleaned abort without recreating storage', async () => {
    session.status = 'aborted';
    session.storageUploadId = null;
    storage.findMultipart.mockResolvedValue(null);
    await service.abort(ownerId, session.id);
    expect(sessions.markAborted).not.toHaveBeenCalled();
    expect(storage.abort).not.toHaveBeenCalled();
  });
  it('recovers an initiating orphan by controlled object key', async () => {
    session.status = 'initiating';
    session.storageUploadId = null;
    storage.findMultipart.mockResolvedValue('orphan');
    await service.abort(ownerId, session.id);
    expect(storage.abort).toHaveBeenCalledWith(session.objectKey, 'orphan');
  });
  it('retries pending cleanup after an earlier abort', async () => {
    session.status = 'aborted';
    storage.abort.mockResolvedValue(undefined);
    await service.abort(ownerId, session.id);
    expect(storage.abort).toHaveBeenCalledWith(session.objectKey, 'multipart');
  });
  it.each(['abort', 'findMultipart'] as const)(
    'retains cleanup intent and sanitizes %s failure',
    async (method) => {
      if (method === 'findMultipart') session.storageUploadId = null;
      storage[method].mockRejectedValue(
        new StorageError('STORAGE_UNAVAILABLE'),
      );
      await expect(service.abort(ownerId, session.id)).rejects.toThrow(
        StorageUnavailableException,
      );
      expect(sessions.markAborted).toHaveBeenCalled();
      expect(sessions.clearAbortedMultipart).not.toHaveBeenCalled();
    },
  );
  it('propagates unexpected errors without erasing cleanup evidence', async () => {
    const error = new Error('unexpected');
    storage.abort.mockRejectedValue(error);
    await expect(service.abort(ownerId, session.id)).rejects.toBe(error);
    expect(sessions.clearAbortedMultipart).not.toHaveBeenCalled();
  });
});
