import { randomUUID } from 'node:crypto';
import { Test, type TestingModule } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { STORAGE, type StoragePort } from '../storage/storage.port';
import { StorageError } from '../storage/storage.errors';
import type { UploadSession } from './entities/upload-session.entity';
import { AuthorizePartsService } from './authorize-parts.service';
import { UploadSessionsRepository } from './upload-sessions.repository';
import {
  UploadPartsInvalidException,
  UploadSessionNotFoundException,
  UploadStateConflictException,
} from './upload-session.exceptions';
import {
  StorageUnavailableException,
  UploadSessionExpiredException,
} from './start-upload.exceptions';

describe('AuthorizePartsService', () => {
  let module: TestingModule;
  let service: AuthorizePartsService;
  let session: UploadSession;
  const ownerId = randomUUID();
  const sessions = { findOwned: jest.fn() };
  const storage: Pick<jest.Mocked<StoragePort>, 'authorizePart'> = {
    authorizePart: jest.fn(),
  };
  const checksum = Buffer.alloc(32, 1).toString('base64');
  const input = {
    partNumbers: [1],
    checksums: [{ partNumber: 1, checksumSHA256: checksum }],
  };
  beforeAll(async () => {
    module = await Test.createTestingModule({
      providers: [
        AuthorizePartsService,
        { provide: DataSource, useValue: { manager: {} } },
        { provide: UploadSessionsRepository, useValue: sessions },
        { provide: STORAGE, useValue: storage },
      ],
    }).compile();
    service = module.get(AuthorizePartsService);
  });
  afterAll(async () => module.close());
  beforeEach(() => {
    jest.restoreAllMocks();
    jest.resetAllMocks();
    session = {
      id: randomUUID(),
      ownerId,
      objectKey: 'videos/test/original',
      storageUploadId: 'multipart',
      status: 'uploading',
      expiresAt: new Date(Date.now() + 3600000),
    } as UploadSession;
    sessions.findOwned.mockResolvedValue(session);
    storage.authorizePart.mockImplementation(
      (_key, _id, _number, hash, ttl = 900) =>
        Promise.resolve({
          url: 'http://minio:9000/signed',
          headers: { 'x-amz-checksum-sha256': hash },
          expiresAt: new Date(Date.now() + ttl * 1000),
        }),
    );
  });
  afterEach(() => jest.restoreAllMocks());

  it('scopes lookup to owner and hides absent or foreign sessions', async () => {
    sessions.findOwned.mockResolvedValue(null);
    await expect(service.authorize(ownerId, session.id, input)).rejects.toThrow(
      UploadSessionNotFoundException,
    );
    expect(sessions.findOwned).toHaveBeenCalledWith(session.id, ownerId, {});
    expect(storage.authorizePart).not.toHaveBeenCalled();
  });
  it('limits ordinary signatures to 900 seconds and passes the absolute deadline', async () => {
    await service.authorize(ownerId, session.id, input);
    expect(storage.authorizePart).toHaveBeenCalledWith(
      session.objectKey,
      'multipart',
      1,
      checksum,
      900,
      session.expiresAt,
    );
  });
  it('bounds validity by remaining session lifetime', async () => {
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now);
    session.expiresAt = new Date(now + 12400);
    const result = await service.authorize(ownerId, session.id, input);
    expect(storage.authorizePart).toHaveBeenCalledWith(
      session.objectKey,
      'multipart',
      1,
      checksum,
      12,
      session.expiresAt,
    );
    expect(result.parts[0].expiresAt.getTime()).toBeLessThanOrEqual(
      session.expiresAt.getTime(),
    );
  });
  it.each([-1, 500])(
    'does not sign when less than one second remains (%i ms)',
    async (remaining) => {
      session.expiresAt = new Date(Date.now() + remaining);
      await expect(
        service.authorize(ownerId, session.id, input),
      ).rejects.toThrow(UploadSessionExpiredException);
      expect(storage.authorizePart).not.toHaveBeenCalled();
    },
  );
  it('honors explicitly expired status', async () => {
    session.status = 'expired';
    await expect(service.authorize(ownerId, session.id, input)).rejects.toThrow(
      UploadSessionExpiredException,
    );
  });
  it.each([
    'initiating',
    'completing',
    'completed',
    'aborted',
    'rejected',
  ] as const)('rejects %s state before signing', async (status) => {
    session.status = status;
    await expect(service.authorize(ownerId, session.id, input)).rejects.toThrow(
      UploadStateConflictException,
    );
    expect(storage.authorizePart).not.toHaveBeenCalled();
  });
  it('rejects a session with no active storage upload', async () => {
    session.storageUploadId = null;
    await expect(service.authorize(ownerId, session.id, input)).rejects.toThrow(
      UploadStateConflictException,
    );
  });
  it.each([[], [1, 1], [0], [10001], [1.5]].map((numbers) => [numbers]))(
    'rejects invalid part numbers %j',
    async (numbers) => {
      await expect(
        service.authorize(ownerId, session.id, {
          ...input,
          partNumbers: numbers,
        }),
      ).rejects.toThrow(UploadPartsInvalidException);
      expect(storage.authorizePart).not.toHaveBeenCalled();
    },
  );
  it('requires one checksum for every requested number without duplicates or extras', async () => {
    for (const checksums of [
      [],
      [input.checksums[0], input.checksums[0]],
      [{ partNumber: 2, checksumSHA256: checksum }],
    ]) {
      await expect(
        service.authorize(ownerId, session.id, { ...input, checksums }),
      ).rejects.toThrow(UploadPartsInvalidException);
    }
    expect(storage.authorizePart).not.toHaveBeenCalled();
  });
  it.each([
    'not-base64',
    Buffer.alloc(31).toString('base64'),
    `${checksum.slice(0, -2)}F=`,
  ])('rejects noncanonical or wrong-length digest', async (hash) => {
    await expect(
      service.authorize(ownerId, session.id, {
        partNumbers: [1],
        checksums: [{ partNumber: 1, checksumSHA256: hash }],
      }),
    ).rejects.toThrow(UploadPartsInvalidException);
    expect(storage.authorizePart).not.toHaveBeenCalled();
  });
  it('rechecks the remaining lifetime between signatures', async () => {
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    session.expiresAt = new Date(now + 2000);
    storage.authorizePart.mockImplementationOnce(() => {
      clock.mockReturnValue(now + 2100);
      return Promise.resolve({
        url: 'http://minio/part',
        headers: {},
        expiresAt: session.expiresAt,
      });
    });
    await expect(
      service.authorize(ownerId, session.id, {
        partNumbers: [1, 2],
        checksums: [
          input.checksums[0],
          { partNumber: 2, checksumSHA256: checksum },
        ],
      }),
    ).rejects.toThrow(UploadSessionExpiredException);
    expect(storage.authorizePart).toHaveBeenCalledTimes(1);
  });
  it('sanitizes provider failures', async () => {
    storage.authorizePart.mockRejectedValue(
      new StorageError('STORAGE_UNAVAILABLE'),
    );
    await expect(service.authorize(ownerId, session.id, input)).rejects.toThrow(
      StorageUnavailableException,
    );
  });
});
