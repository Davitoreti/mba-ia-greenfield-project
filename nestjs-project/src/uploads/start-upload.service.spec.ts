import { Test, type TestingModule } from '@nestjs/testing';
import { DataSource, type EntityManager } from 'typeorm';
import { StartUploadService } from './start-upload.service';
import { UploadSessionsService } from './upload-sessions.service';
import { UploadSessionsRepository } from './upload-sessions.repository';
import { VideosService } from '../videos/videos.service';
import { STORAGE } from '../storage/storage.port';
import { StorageError } from '../storage/storage.errors';
import type { UploadSession } from './entities/upload-session.entity';

describe('StartUploadService', () => {
  let module: TestingModule;
  let service: StartUploadService;
  const manager = {} as EntityManager;
  const sessions = { findReserved: jest.fn(), reserve: jest.fn() };
  const repository = { lockSession: jest.fn(), activate: jest.fn() };
  const videos = { createDraft: jest.fn(), findById: jest.fn() };
  const storage = {
    findMultipart: jest.fn(),
    initiate: jest.fn(),
    abort: jest.fn(),
  };
  const input = {
    originalFilename: 'clip.mp4',
    sizeBytes: 123,
    contentType: 'video/mp4',
  };
  let session: UploadSession;

  beforeEach(async () => {
    jest.resetAllMocks();
    session = {
      id: 'session',
      videoId: 'video',
      objectKey: 'videos/video/original',
      status: 'initiating',
      expiresAt: new Date(Date.now() + 100000),
    } as UploadSession;
    sessions.findReserved.mockResolvedValue(null);
    sessions.reserve.mockResolvedValue(session);
    repository.lockSession.mockResolvedValue(session);
    repository.activate.mockResolvedValue(undefined);
    videos.createDraft.mockResolvedValue({ id: 'video' });
    videos.findById.mockResolvedValue({
      id: 'video',
      publicId: 'abcdefghijkl',
    });
    storage.findMultipart.mockResolvedValue(null);
    storage.initiate.mockResolvedValue('multipart');
    module = await Test.createTestingModule({
      providers: [
        StartUploadService,
        {
          provide: DataSource,
          useValue: {
            transaction: jest.fn(
              async (work: (m: EntityManager) => Promise<unknown>) =>
                work(manager),
            ),
          },
        },
        { provide: UploadSessionsService, useValue: sessions },
        { provide: UploadSessionsRepository, useValue: repository },
        { provide: VideosService, useValue: videos },
        { provide: STORAGE, useValue: storage },
      ],
    }).compile();
    service = module.get(StartUploadService);
  });
  afterEach(async () => module.close());

  it('creates a durable reservation before contacting storage', async () => {
    storage.initiate.mockImplementation(() => {
      expect(sessions.reserve).toHaveBeenCalled();
      return Promise.resolve('multipart');
    });
    expect(await service.start('owner', 'key', input)).toMatchObject({
      created: true,
      response: { status: 'uploading', videoId: 'video' },
    });
    expect(repository.activate).toHaveBeenCalledWith(
      'session',
      'multipart',
      manager,
    );
  });
  it('reuses a completed reservation without touching storage', async () => {
    session.status = 'uploading';
    sessions.findReserved.mockResolvedValue(session);
    expect((await service.start('owner', 'key', input)).created).toBe(false);
    expect(videos.createDraft).not.toHaveBeenCalled();
    expect(storage.findMultipart).not.toHaveBeenCalled();
  });
  it('adopts an external multipart left by an interrupted activation', async () => {
    sessions.findReserved.mockResolvedValue(session);
    storage.findMultipart.mockResolvedValue('orphan');
    await service.start('owner', 'key', input);
    expect(repository.activate).toHaveBeenCalledWith(
      'session',
      'orphan',
      manager,
    );
    expect(storage.initiate).not.toHaveBeenCalled();
  });
  it('keeps reservation recoverable and maps provider failure without leaking details', async () => {
    storage.initiate.mockRejectedValue(new StorageError('STORAGE_UNAVAILABLE'));
    await expect(service.start('owner', 'key', input)).rejects.toMatchObject({
      errorCode: 'STORAGE_UNAVAILABLE',
      httpStatus: 503,
    });
    expect(repository.activate).not.toHaveBeenCalled();
  });
  it('preserves a discoverable multipart when activation fails', async () => {
    repository.activate.mockRejectedValue(new Error('database unavailable'));
    await expect(service.start('owner', 'key', input)).rejects.toThrow(
      'database unavailable',
    );
    expect(storage.abort).not.toHaveBeenCalled();
  });
  it('propagates conflicts before allocating a draft or multipart', async () => {
    sessions.findReserved.mockRejectedValue(new Error('conflicting key'));
    await expect(service.start('owner', 'key', input)).rejects.toThrow(
      'conflicting key',
    );
    expect(videos.createDraft).not.toHaveBeenCalled();
    expect(storage.initiate).not.toHaveBeenCalled();
  });
  it('rejects a missing header and excessive bytes before reservation', async () => {
    await expect(
      service.start('owner', undefined, input),
    ).rejects.toMatchObject({ httpStatus: 400 });
    await expect(
      service.start('owner', 'key', { ...input, sizeBytes: 10000000001 }),
    ).rejects.toMatchObject({ errorCode: 'VIDEO_TOO_LARGE' });
    expect(sessions.findReserved).not.toHaveBeenCalled();
  });
  it('does not recreate an expired incomplete reservation', async () => {
    session.expiresAt = new Date(0);
    sessions.findReserved.mockResolvedValue(session);
    await expect(service.start('owner', 'key', input)).rejects.toMatchObject({
      errorCode: 'UPLOAD_SESSION_EXPIRED',
    });
    expect(storage.initiate).not.toHaveBeenCalled();
  });
});
