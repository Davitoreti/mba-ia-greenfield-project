import { randomUUID } from 'node:crypto';
import { Test, type TestingModule } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { STORAGE, type StoragePort } from '../storage/storage.port';
import { StorageError } from '../storage/storage.errors';
import { VideosService } from '../videos/videos.service';
import type { UploadSession } from './entities/upload-session.entity';
import { GetUploadService } from './get-upload.service';
import { UploadSessionsRepository } from './upload-sessions.repository';
import { UploadSessionNotFoundException } from './upload-session.exceptions';
import {
  StorageUnavailableException,
  UploadSessionExpiredException,
} from './start-upload.exceptions';

describe('GetUploadService', () => {
  let module: TestingModule;
  let service: GetUploadService;
  let session: UploadSession;
  const ownerId = randomUUID();
  const sessions = { findOwned: jest.fn() };
  const videos = { findById: jest.fn() };
  const storage: Pick<jest.Mocked<StoragePort>, 'listParts'> = {
    listParts: jest.fn(),
  };
  beforeAll(async () => {
    module = await Test.createTestingModule({
      providers: [
        GetUploadService,
        { provide: DataSource, useValue: { manager: {} } },
        { provide: UploadSessionsRepository, useValue: sessions },
        { provide: VideosService, useValue: videos },
        { provide: STORAGE, useValue: storage },
      ],
    }).compile();
    service = module.get(GetUploadService);
  });
  afterAll(async () => module.close());
  beforeEach(() => {
    jest.resetAllMocks();
    session = {
      id: randomUUID(),
      ownerId,
      videoId: randomUUID(),
      objectKey: 'videos/test/original',
      storageUploadId: 'multipart',
      status: 'uploading',
      expiresAt: new Date(Date.now() + 60000),
    } as UploadSession;
    sessions.findOwned.mockResolvedValue(session);
    videos.findById.mockResolvedValue({
      id: session.videoId,
      publicId: 'public',
    });
    storage.listParts.mockResolvedValue({ parts: [] });
  });

  it('hides missing and foreign sessions before consulting storage or video', async () => {
    sessions.findOwned.mockResolvedValue(null);
    await expect(service.get(ownerId, session.id)).rejects.toThrow(
      UploadSessionNotFoundException,
    );
    expect(sessions.findOwned).toHaveBeenCalledWith(session.id, ownerId, {});
    expect(videos.findById).not.toHaveBeenCalled();
    expect(storage.listParts).not.toHaveBeenCalled();
  });
  it('rejects an owned expired session before consulting storage', async () => {
    session.expiresAt = new Date(Date.now() - 1);
    await expect(service.get(ownerId, session.id)).rejects.toThrow(
      UploadSessionExpiredException,
    );
    expect(storage.listParts).not.toHaveBeenCalled();
  });
  it('honors an explicitly expired persistent status', async () => {
    session.status = 'expired';
    await expect(service.get(ownerId, session.id)).rejects.toThrow(
      UploadSessionExpiredException,
    );
  });
  it('forwards the cursor and returns received part integrity without internals', async () => {
    const part = {
      partNumber: 4,
      sizeBytes: 9,
      etag: 'storage-etag',
      checksumSHA256: 'storage-checksum',
    };
    storage.listParts.mockResolvedValue({
      parts: [part],
      nextPartNumberMarker: 4,
    });
    const result = await service.get(ownerId, session.id, 3);
    expect(storage.listParts).toHaveBeenCalledWith(
      session.objectKey,
      session.storageUploadId,
      3,
    );
    expect(result.parts).toEqual([part]);
    expect(result.nextPartNumberMarker).toBe(4);
    expect(result).not.toHaveProperty('objectKey');
    expect(result).not.toHaveProperty('storageUploadId');
    expect(result).not.toHaveProperty('ownerId');
  });
  it('marks the final page with a null cursor', async () => {
    expect(
      (await service.get(ownerId, session.id)).nextPartNumberMarker,
    ).toBeNull();
  });
  it('returns persistent metadata while initiation has no storage upload yet', async () => {
    session.status = 'initiating';
    session.storageUploadId = null;
    expect(await service.get(ownerId, session.id)).toMatchObject({
      status: 'initiating',
      parts: [],
      nextPartNumberMarker: null,
    });
    expect(storage.listParts).not.toHaveBeenCalled();
  });
  it.each(['completed', 'aborted', 'rejected'] as const)(
    'does not query a disposed multipart for a %s session',
    async (status) => {
      session.status = status;
      expect((await service.get(ownerId, session.id)).status).toBe(status);
      expect(storage.listParts).not.toHaveBeenCalled();
    },
  );
  it('sanitizes storage failures', async () => {
    storage.listParts.mockRejectedValue(
      new StorageError('STORAGE_UNAVAILABLE'),
    );
    await expect(service.get(ownerId, session.id)).rejects.toThrow(
      StorageUnavailableException,
    );
  });
  it('does not hide unexpected programming failures', async () => {
    const failure = new Error('unexpected failure');
    storage.listParts.mockRejectedValue(failure);
    await expect(service.get(ownerId, session.id)).rejects.toBe(failure);
  });
});
