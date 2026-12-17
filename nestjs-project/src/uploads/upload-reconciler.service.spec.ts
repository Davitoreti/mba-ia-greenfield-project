import { Test, type TestingModule } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { STORAGE } from '../storage/storage.port';
import {
  UploadReconcilerService,
  UPLOAD_RECONCILIATION,
} from './upload-reconciler.service';
import { UploadSessionsRepository } from './upload-sessions.repository';
import { CompleteUploadService } from './complete-upload.service';
import type { UploadSession } from './entities/upload-session.entity';

describe('UploadReconcilerService', () => {
  let module: TestingModule;
  let service: UploadReconcilerService;
  const now = new Date('2026-12-14T12:00:00Z');
  let candidate: UploadSession;
  const query = {
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    addOrderBy: jest.fn().mockReturnThis(),
    take: jest.fn().mockReturnThis(),
    getMany: jest.fn(),
  };
  const manager = {
    getRepository: () => ({ createQueryBuilder: () => query }),
    update: jest.fn(),
  };
  const sessions = { lockSession: jest.fn(), activate: jest.fn() };
  const storage = {
    findMultipart: jest.fn(),
    abort: jest.fn(),
    remove: jest.fn(),
  };
  const completion = { recoverStored: jest.fn() };
  beforeEach(async () => {
    jest.clearAllMocks();
    candidate = {
      id: 'session',
      status: 'uploading',
      objectKey: 'internal-key',
      storageUploadId: 'multipart',
      expiresAt: new Date(now.getTime() - 1),
    } as UploadSession;
    query.getMany.mockImplementation(() => Promise.resolve([candidate]));
    sessions.lockSession.mockImplementation(() => Promise.resolve(candidate));
    storage.findMultipart.mockResolvedValue(null);
    module = await Test.createTestingModule({
      providers: [
        UploadReconcilerService,
        {
          provide: DataSource,
          useValue: {
            manager,
            transaction: async (work: (m: typeof manager) => Promise<void>) =>
              work(manager),
          },
        },
        { provide: UploadSessionsRepository, useValue: sessions },
        { provide: CompleteUploadService, useValue: completion },
        { provide: STORAGE, useValue: storage },
      ],
    }).compile();
    service = module.get(UploadReconcilerService);
  });
  afterEach(async () => {
    await module.close();
    jest.useRealTimers();
  });

  it('expires at the clock boundary, aborts multipart and durably releases reservation', async () => {
    candidate.expiresAt = now;
    await service.runOnce(now);
    expect(manager.update).toHaveBeenCalledWith(
      expect.anything(),
      { id: candidate.id },
      { status: 'expired' },
    );
    expect(storage.abort).toHaveBeenCalledWith(
      candidate.objectKey,
      'multipart',
    );
    expect(storage.remove).toHaveBeenCalledWith(candidate.objectKey);
  });
  it('does not clean an unexpired upload', async () => {
    candidate.expiresAt = new Date(now.getTime() + 1);
    await service.runOnce(now);
    expect(storage.abort).not.toHaveBeenCalled();
    expect(storage.remove).not.toHaveBeenCalled();
  });
  it('adopts a remote multipart whose identifier never committed', async () => {
    candidate.status = 'initiating';
    candidate.storageUploadId = null;
    candidate.expiresAt = new Date(now.getTime() + 1);
    storage.findMultipart.mockResolvedValue('adopted');
    await service.runOnce(now);
    expect(sessions.activate).toHaveBeenCalledWith(
      candidate.id,
      'adopted',
      manager,
    );
    expect(storage.remove).not.toHaveBeenCalled();
  });
  it('retains an initiating reservation with no remote upload for client retry', async () => {
    candidate.status = 'initiating';
    candidate.expiresAt = new Date(now.getTime() + 1);
    await service.runOnce(now);
    expect(sessions.activate).not.toHaveBeenCalled();
    expect(storage.remove).not.toHaveBeenCalled();
  });
  it.each(['aborted', 'expired', 'rejected'] as const)(
    'cleans durable %s intent by discovering a missing upload identifier',
    async (status) => {
      candidate.status = status;
      candidate.storageUploadId = null;
      storage.findMultipart.mockResolvedValue('discovered');
      await service.runOnce(now);
      expect(storage.abort).toHaveBeenCalledWith(
        candidate.objectKey,
        'discovered',
      );
      expect(storage.remove).toHaveBeenCalledWith(candidate.objectKey);
    },
  );
  it.each(['completing', 'completed'] as const)(
    'rechecks the winner under the row lock: %s',
    async (status) => {
      sessions.lockSession.mockResolvedValue({ ...candidate, status });
      await service.runOnce(now);
      expect(storage.remove).not.toHaveBeenCalled();
      expect(storage.abort).not.toHaveBeenCalled();
    },
  );
  it('delegates recovery without deleting a completing object', async () => {
    candidate.status = 'completing';
    completion.recoverStored.mockResolvedValue(true);
    expect(await service.runOnce(now)).toBe(1);
    expect(completion.recoverStored).toHaveBeenCalledWith(candidate.id);
    expect(storage.remove).not.toHaveBeenCalled();
  });
  it('propagates storage failure so durable cleanup can be retried', async () => {
    storage.abort.mockRejectedValueOnce(new Error('offline'));
    await expect(service.runOnce(now)).rejects.toThrow('offline');
    expect(storage.remove).not.toHaveBeenCalled();
    await expect(service.runOnce(now)).resolves.toBe(1);
  });
  it('coalesces concurrent ticks and drains on shutdown', async () => {
    let release!: (rows: UploadSession[]) => void;
    query.getMany.mockReturnValue(
      new Promise<UploadSession[]>((resolve) => {
        release = resolve;
      }),
    );
    const first = service.runOnce(now);
    expect(service.runOnce(now)).toBe(first);
    const shutdown = service.beforeApplicationShutdown();
    release([]);
    await shutdown;
    expect(await service.runOnce(now)).toBe(0);
  });
  it('runs periodically and cancels scheduling during shutdown', async () => {
    jest.useFakeTimers();
    query.getMany.mockResolvedValue([]);
    service.onApplicationBootstrap();
    await jest.advanceTimersByTimeAsync(UPLOAD_RECONCILIATION.pollMs);
    expect(query.getMany).toHaveBeenCalledTimes(1);
    await service.beforeApplicationShutdown();
    await jest.advanceTimersByTimeAsync(UPLOAD_RECONCILIATION.pollMs);
    expect(query.getMany).toHaveBeenCalledTimes(1);
  });
});
