import type { ConfigType } from '@nestjs/config';
import storageConfig from '../config/storage.config';
import {
  storageFixture,
  uploadPart,
  compositeSHA256,
} from '../storage/storage-test.fixture';
import {
  createVideoOwner,
  createVideoPersistenceTest,
} from '../test/video-persistence-test';
import { UploadSession } from './entities/upload-session.entity';
import { Video } from '../videos/entities/video.entity';
import { ProcessingOutbox } from '../processing-outbox/entities/processing-outbox.entity';
import { CompleteUploadService } from './complete-upload.service';
import { StartUploadService } from './start-upload.service';
import { AbortUploadService } from './abort-upload.service';
import { STORAGE, type StoragePort } from '../storage/storage.port';
import type { CompleteUploadDto } from './dto/complete-upload.dto';

describe('Completion with PostgreSQL and MinIO', () => {
  let storage: Awaited<ReturnType<typeof storageFixture>>;
  let harness: Awaited<ReturnType<typeof createVideoPersistenceTest>>;
  let session: UploadSession;
  let input: CompleteUploadDto;
  let ownerId: string;
  let service: CompleteUploadService;
  beforeAll(async () => {
    storage = await storageFixture();
    harness = await createVideoPersistenceTest(
      storage.module.get<ConfigType<typeof storageConfig>>(storageConfig.KEY),
    );
    service = harness.module.get(CompleteUploadService);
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
      .start(ownerId, 'complete', {
        originalFilename: 'clip.mp4',
        sizeBytes: 5,
        contentType: 'video/mp4',
      });
    session = await harness.dataSource.manager.findOneByOrFail(UploadSession, {
      id: result.response.uploadSessionId,
    });
    await uploadPart(
      storage.storage,
      session.objectKey,
      session.storageUploadId!,
      1,
      Buffer.from('bytes'),
    );
    const { parts } = await storage.storage.listParts(
      session.objectKey,
      session.storageUploadId!,
    );
    input = {
      parts,
      checksumSHA256: compositeSHA256(parts.map((part) => part.checksumSHA256)),
    };
  });
  afterEach(() => jest.restoreAllMocks());
  const complete = () => service.complete(ownerId, session.id, input);
  const persisted = () =>
    harness.dataSource.manager.findOneByOrFail(UploadSession, {
      id: session.id,
    });

  it('serializes duplicate completions and persists exactly one generation with the private original', async () => {
    const results = await Promise.all([complete(), complete()]);
    expect(results[0]).toEqual(results[1]);
    expect(await persisted()).toMatchObject({
      status: 'completed',
      checksumValue: input.checksumSHA256,
      completedAt: expect.any(Date) as Date,
    });
    expect(
      await harness.dataSource.manager.findOneByOrFail(Video, {
        id: session.videoId,
      }),
    ).toMatchObject({
      technicalStatus: 'processing',
      editorialStatus: 'draft',
      originalObjectKey: session.objectKey,
      sizeBytes: '5',
    });
    expect(
      await harness.dataSource.manager.countBy(ProcessingOutbox, {
        videoId: session.videoId,
      }),
    ).toBe(1);
  });
  it('rolls back all acceptance writes and recovers from the real completed object on retry', async () => {
    await harness.dataSource.query(
      `CREATE FUNCTION reject_completion_event() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'controlled completion failure'; END $$`,
    );
    await harness.dataSource.query(
      'CREATE TRIGGER reject_completion_event BEFORE INSERT ON processing_outbox FOR EACH ROW EXECUTE FUNCTION reject_completion_event()',
    );
    try {
      await expect(complete()).rejects.toThrow('controlled completion failure');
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
      expect(
        await harness.dataSource.manager.countBy(ProcessingOutbox, {
          videoId: session.videoId,
        }),
      ).toBe(0);
      expect(await storage.storage.head(session.objectKey)).toMatchObject({
        sizeBytes: 5,
      });
    } finally {
      await harness.dataSource.query(
        'DROP TRIGGER reject_completion_event ON processing_outbox',
      );
      await harness.dataSource.query('DROP FUNCTION reject_completion_event()');
    }
    await expect(complete()).resolves.toMatchObject({ status: 'processing' });
    expect(
      await harness.dataSource.manager.countBy(ProcessingOutbox, {
        videoId: session.videoId,
      }),
    ).toBe(1);
  });
  it('commits the claim before external completion, releases row locks, and prevents abort', async () => {
    const adapter = harness.module.get<StoragePort>(STORAGE);
    jest.spyOn(adapter, 'complete').mockImplementation(async (...args) => {
      await harness.dataSource.transaction(async (manager) => {
        await manager.query("SET LOCAL lock_timeout = '1s'");
        expect(
          await manager.findOneOrFail(UploadSession, {
            where: { id: session.id },
            lock: { mode: 'pessimistic_write' },
          }),
        ).toMatchObject({ status: 'completing' });
      });
      await expect(
        harness.module.get(AbortUploadService).abort(ownerId, session.id),
      ).rejects.toMatchObject({ errorCode: 'UPLOAD_STATE_CONFLICT' });
      return storage.storage.complete(...args);
    });
    await complete();
  });
  it('retains cleanup intent and no outbox when actual bytes differ from the declaration', async () => {
    await harness.dataSource.manager.update(UploadSession, session.id, {
      declaredSizeBytes: '6',
    });
    await expect(complete()).rejects.toMatchObject({
      errorCode: 'UPLOAD_INTEGRITY_MISMATCH',
    });
    expect(await persisted()).toMatchObject({
      status: 'rejected',
      completedAt: null,
      storageUploadId: session.storageUploadId,
    });
    expect(await storage.storage.head(session.objectKey)).toMatchObject({
      sizeBytes: 5,
    });
    expect(
      await harness.dataSource.manager.countBy(ProcessingOutbox, {
        videoId: session.videoId,
      }),
    ).toBe(0);
  });
});
