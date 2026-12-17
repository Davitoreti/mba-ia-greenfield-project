import { ListMultipartUploadsCommand } from '@aws-sdk/client-s3';
import type { ConfigType } from '@nestjs/config';
import storageConfig from '../config/storage.config';
import { storageFixture } from '../storage/storage-test.fixture';
import {
  createVideoPersistenceTest,
  createVideoOwner,
} from '../test/video-persistence-test';
import { StartUploadService } from './start-upload.service';
import { UploadSessionsRepository } from './upload-sessions.repository';
import { UploadSession } from './entities/upload-session.entity';
import { Video } from '../videos/entities/video.entity';
import { STORAGE, type StoragePort } from '../storage/storage.port';
import { StorageError } from '../storage/storage.errors';

describe('Start upload persistence and MinIO', () => {
  let storage: Awaited<ReturnType<typeof storageFixture>>;
  let harness: Awaited<ReturnType<typeof createVideoPersistenceTest>>;
  let service: StartUploadService;
  let ownerId: string;
  const input = {
    originalFilename: '../clip.mp4',
    sizeBytes: 10000000000,
    contentType: 'video/mp4',
  };
  beforeAll(async () => {
    storage = await storageFixture();
    harness = await createVideoPersistenceTest(
      storage.module.get<ConfigType<typeof storageConfig>>(storageConfig.KEY),
    );
    service = harness.module.get(StartUploadService);
  });
  afterAll(async () => {
    try {
      if (harness) await harness.close();
    } finally {
      if (storage) await storage.cleanup();
    }
  });
  beforeEach(async () => {
    jest.restoreAllMocks();
    ownerId = (await createVideoOwner(harness.dataSource)).ownerId;
  });

  it('serializes concurrent repeats to one draft, session and multipart', async () => {
    const results = await Promise.all(
      Array.from({ length: 3 }, () =>
        service.start(ownerId, 'same-key', input),
      ),
    );
    expect(results.filter((result) => result.created)).toHaveLength(1);
    expect(new Set(results.map((result) => result.response.videoId)).size).toBe(
      1,
    );
    const sessions = await harness.dataSource.manager.findBy(UploadSession, {
      ownerId,
    });
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      status: 'uploading',
      declaredSizeBytes: '10000000000',
      checksumAlgorithm: 'SHA256',
    });
    const uploads = await storage.client.send(
      new ListMultipartUploadsCommand({
        Bucket: storage.bucket,
        Prefix: sessions[0].objectKey,
      }),
    );
    expect(uploads.Uploads).toHaveLength(1);
    expect(uploads.Uploads?.[0].UploadId).toBe(sessions[0].storageUploadId);
  });
  it('retains identity and adopts multipart after database activation interruption', async () => {
    const repository = harness.module.get(UploadSessionsRepository);
    const failure = jest
      .spyOn(repository, 'activate')
      .mockRejectedValueOnce(new Error('simulated interrupted DB write'));
    await expect(service.start(ownerId, 'recovery', input)).rejects.toThrow(
      'simulated interrupted',
    );
    const reserved = await harness.dataSource.manager.findOneByOrFail(
      UploadSession,
      {
        ownerId,
      },
    );
    expect(reserved.status).toBe('initiating');
    const before = await storage.client.send(
      new ListMultipartUploadsCommand({
        Bucket: storage.bucket,
        Prefix: reserved.objectKey,
      }),
    );
    expect(before.Uploads).toHaveLength(1);
    failure.mockRestore();
    const result = await service.start(ownerId, 'recovery', input);
    expect(result).toMatchObject({
      created: false,
      response: { videoId: reserved.videoId, uploadSessionId: reserved.id },
    });
    const after = await storage.client.send(
      new ListMultipartUploadsCommand({
        Bucket: storage.bucket,
        Prefix: reserved.objectKey,
      }),
    );
    expect(after.Uploads).toHaveLength(1);
    expect(after.Uploads?.[0].UploadId).toBe(before.Uploads?.[0].UploadId);
  });
  it('keeps a reservation when storage is unavailable and recovers on retry', async () => {
    const adapter = harness.module.get<StoragePort>(STORAGE);
    jest
      .spyOn(adapter, 'initiate')
      .mockRejectedValueOnce(new StorageError('STORAGE_UNAVAILABLE'));
    await expect(service.start(ownerId, 'retry', input)).rejects.toMatchObject({
      httpStatus: 503,
    });
    const reserved = await harness.dataSource.manager.findOneByOrFail(
      UploadSession,
      {
        ownerId,
      },
    );
    expect(reserved.status).toBe('initiating');
    expect(
      (await service.start(ownerId, 'retry', input)).response.videoId,
    ).toBe(reserved.videoId);
  });
  it('rolls back the third draft and rejects conflicting payload without external allocation', async () => {
    const first = await service.start(ownerId, 'one', input);
    await expect(
      service.start(ownerId, 'one', { ...input, sizeBytes: 1 }),
    ).rejects.toMatchObject({ errorCode: 'IDEMPOTENCY_CONFLICT' });
    await service.start(ownerId, 'two', input);
    const countBefore = await harness.dataSource.manager.count(Video);
    await expect(service.start(ownerId, 'three', input)).rejects.toMatchObject({
      errorCode: 'UPLOAD_SESSION_LIMIT',
    });
    expect(await harness.dataSource.manager.count(Video)).toBe(countBefore);
    expect(
      await harness.dataSource.manager.countBy(UploadSession, { ownerId }),
    ).toBe(2);
    const video = await harness.dataSource.manager.findOneByOrFail(Video, {
      id: first.response.videoId,
    });
    expect(video.title).toBe('clip.mp4');
  });
});
