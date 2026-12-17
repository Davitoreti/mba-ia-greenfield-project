import { randomUUID } from 'node:crypto';
import { Test, type TestingModule } from '@nestjs/testing';
import { DataSource, type EntityManager } from 'typeorm';
import { CompleteUploadService } from './complete-upload.service';
import { UploadSessionsRepository } from './upload-sessions.repository';
import type { UploadSession } from './entities/upload-session.entity';
import { VideosService } from '../videos/videos.service';
import { ProcessingOutboxService } from '../processing-outbox/processing-outbox.service';
import { STORAGE } from '../storage/storage.port';
import { StorageError } from '../storage/storage.errors';
import { sha256, compositeSHA256 } from '../storage/storage-test.fixture';
import type { CompleteUploadDto } from './dto/complete-upload.dto';

describe('CompleteUploadService', () => {
  let module: TestingModule;
  let service: CompleteUploadService;
  let session: UploadSession;
  let input: CompleteUploadDto;
  let transactionActive = false;
  const manager = {} as EntityManager;
  const sessions = {
    findOwned: jest.fn(),
    lockOwned: jest.fn(),
    claimCompletion: jest.fn(),
    finishCompletion: jest.fn(),
    rejectCompletion: jest.fn(),
  };
  const storage = {
    head: jest.fn(),
    listParts: jest.fn(),
    complete: jest.fn(),
  };
  const videos = { findById: jest.fn(), acceptOriginal: jest.fn() };
  const outbox = { recordRequested: jest.fn() };
  beforeAll(async () => {
    module = await Test.createTestingModule({
      providers: [
        CompleteUploadService,
        {
          provide: DataSource,
          useValue: {
            manager,
            transaction: async (
              cb: (manager: EntityManager) => Promise<unknown>,
            ) => {
              transactionActive = true;
              try {
                return await cb(manager);
              } finally {
                transactionActive = false;
              }
            },
          },
        },
        { provide: UploadSessionsRepository, useValue: sessions },
        { provide: STORAGE, useValue: storage },
        { provide: VideosService, useValue: videos },
        { provide: ProcessingOutboxService, useValue: outbox },
      ],
    }).compile();
    service = module.get(CompleteUploadService);
  });
  afterAll(async () => module.close());
  beforeEach(() => {
    jest.resetAllMocks();
    const checksumSHA256 = sha256(Buffer.from('bytes'));
    input = {
      parts: [{ partNumber: 1, etag: 'opaque-etag', checksumSHA256 }],
      checksumSHA256: compositeSHA256([checksumSHA256]),
    };
    session = {
      id: randomUUID(),
      ownerId: randomUUID(),
      videoId: randomUUID(),
      objectKey: 'private/original',
      storageUploadId: 'multipart',
      declaredSizeBytes: '5',
      status: 'uploading',
      checksumValue: null,
      expiresAt: new Date(Date.now() + 60000),
    } as UploadSession;
    sessions.findOwned.mockImplementation(() =>
      Promise.resolve({ ...session }),
    );
    sessions.lockOwned.mockImplementation(() =>
      Promise.resolve({ ...session }),
    );
    sessions.claimCompletion.mockImplementation(() => {
      session.status = 'completing';
      session.checksumValue = input.checksumSHA256;
      return Promise.resolve();
    });
    sessions.finishCompletion.mockImplementation(() => {
      session.status = 'completed';
      return Promise.resolve();
    });
    storage.head.mockResolvedValue(null);
    storage.listParts.mockResolvedValue({
      parts: [{ ...input.parts[0], sizeBytes: 5 }],
    });
    storage.complete.mockImplementation(() => {
      expect(transactionActive).toBe(false);
      return Promise.resolve({
        sizeBytes: 5,
        etag: 'object-etag',
        checksumSHA256: input.checksumSHA256,
        checksumType: 'COMPOSITE',
      });
    });
    videos.findById.mockResolvedValue({
      id: session.videoId,
      publicId: 'a_public_id_',
      processingVersion: 1,
      technicalStatus: 'processing',
    });
  });
  const complete = () => service.complete(session.ownerId, session.id, input);
  it('accepts only after provider verification and shares the transaction manager for every domain write', async () => {
    expect(await complete()).toMatchObject({
      videoId: session.videoId,
      status: 'processing',
    });
    expect(videos.acceptOriginal).toHaveBeenCalledWith(
      session.videoId,
      1,
      session.objectKey,
      '5',
      manager,
    );
    expect(outbox.recordRequested).toHaveBeenCalledWith(
      session.videoId,
      1,
      manager,
    );
    expect(sessions.finishCompletion).toHaveBeenCalledWith(session.id, manager);
  });
  it('returns ready on repeated accepted completion without new provider calls or outbox', async () => {
    await complete();
    videos.findById.mockResolvedValue({
      id: session.videoId,
      publicId: 'a_public_id_',
      technicalStatus: 'ready',
    });
    expect(await complete()).toMatchObject({ status: 'ready' });
    expect(outbox.recordRequested).toHaveBeenCalledTimes(1);
    expect(storage.complete).toHaveBeenCalledTimes(1);
  });
  it.each(['aborted', 'initiating', 'rejected'] as const)(
    'rejects incompatible state %s before provider I/O',
    async (status) => {
      session.status = status;
      await expect(complete()).rejects.toMatchObject({
        errorCode: 'UPLOAD_STATE_CONFLICT',
      });
      expect(storage.head).not.toHaveBeenCalled();
    },
  );
  it('hides foreign and missing sessions', async () => {
    sessions.findOwned.mockResolvedValue(null);
    await expect(complete()).rejects.toMatchObject({
      errorCode: 'UPLOAD_SESSION_NOT_FOUND',
    });
    expect(storage.head).not.toHaveBeenCalled();
  });
  it('rejects duplicate or nonconsecutive parts', async () => {
    input.parts.push(input.parts[0]);
    await expect(complete()).rejects.toMatchObject({
      errorCode: 'UPLOAD_PARTS_INVALID',
    });
    expect(sessions.claimCompletion).not.toHaveBeenCalled();
  });
  it('rejects a list differing from provider parts before claiming completion', async () => {
    storage.listParts.mockResolvedValue({
      parts: [{ ...input.parts[0], sizeBytes: 5, etag: 'different' }],
    });
    await expect(complete()).rejects.toMatchObject({
      errorCode: 'UPLOAD_PARTS_INVALID',
    });
    expect(sessions.claimCompletion).not.toHaveBeenCalled();
  });
  it('reads every provider page and rejects an omitted received part', async () => {
    storage.listParts
      .mockResolvedValueOnce({
        parts: [{ ...input.parts[0], sizeBytes: 5 }],
        nextPartNumberMarker: 1,
      })
      .mockResolvedValueOnce({
        parts: [{ ...input.parts[0], partNumber: 2, sizeBytes: 5 }],
      });
    await expect(complete()).rejects.toMatchObject({
      errorCode: 'UPLOAD_PARTS_INVALID',
    });
    expect(storage.listParts).toHaveBeenCalledTimes(2);
  });
  it.each([
    [{ sizeBytes: 10000000001, checksumType: 'COMPOSITE' }, 'VIDEO_TOO_LARGE'],
    [{ sizeBytes: 6, checksumType: 'COMPOSITE' }, 'UPLOAD_INTEGRITY_MISMATCH'],
    [
      { sizeBytes: 5, checksumType: 'FULL_OBJECT' },
      'UPLOAD_INTEGRITY_MISMATCH',
    ],
  ])(
    'persists rejection for unacceptable object metadata %j',
    async (metadata, errorCode) => {
      storage.complete.mockResolvedValue({
        ...metadata,
        etag: 'opaque',
        checksumSHA256: input.checksumSHA256,
      });
      await expect(complete()).rejects.toMatchObject({ errorCode });
      expect(sessions.rejectCompletion).toHaveBeenCalledWith(
        session.id,
        input.checksumSHA256,
        manager,
      );
      expect(outbox.recordRequested).not.toHaveBeenCalled();
    },
  );
  it('recovers a completed object after storage responded ambiguously', async () => {
    storage.complete.mockRejectedValue(new StorageError('STORAGE_UNAVAILABLE'));
    storage.head.mockResolvedValueOnce(null).mockResolvedValueOnce({
      sizeBytes: 5,
      etag: 'opaque',
      checksumSHA256: input.checksumSHA256,
      checksumType: 'COMPOSITE',
    });
    await expect(complete()).resolves.toMatchObject({ status: 'processing' });
  });
  it.each(['expired', 'uploading'] as const)(
    'returns expiry for %s sessions without storage I/O',
    async (status) => {
      session.status = status;
      session.expiresAt = new Date(0);
      await expect(complete()).rejects.toMatchObject({
        errorCode: 'UPLOAD_SESSION_EXPIRED',
      });
      expect(storage.head).not.toHaveBeenCalled();
    },
  );
  it('rejects a mismatched composite checksum from completed storage', async () => {
    storage.head.mockResolvedValue({
      sizeBytes: 5,
      etag: 'opaque',
      checksumType: 'COMPOSITE',
      checksumSHA256: compositeSHA256([sha256(Buffer.from('other'))]),
    });
    await expect(complete()).rejects.toMatchObject({
      errorCode: 'UPLOAD_INTEGRITY_MISMATCH',
    });
    expect(sessions.rejectCompletion).toHaveBeenCalled();
    expect(outbox.recordRequested).not.toHaveBeenCalled();
  });
  it('retains the durable claim on temporary storage failure', async () => {
    storage.complete.mockRejectedValue(new StorageError('STORAGE_UNAVAILABLE'));
    await expect(complete()).rejects.toMatchObject({
      errorCode: 'STORAGE_UNAVAILABLE',
    });
    expect(session.status).toBe('completing');
    expect(sessions.rejectCompletion).not.toHaveBeenCalled();
    expect(outbox.recordRequested).not.toHaveBeenCalled();
  });
});
