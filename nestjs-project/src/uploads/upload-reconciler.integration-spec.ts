import { Test, type TestingModule } from '@nestjs/testing';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import processingConfig from '../config/processing.config';
import { MediaReconcilerService } from '../video-processing/media-reconciler.service';
import { VideoArtifactReconcilerService } from '../videos/video-artifact-reconciler.service';
import { storageKey } from '../storage/storage-key';
import { STORAGE, type StoragePort } from '../storage/storage.port';
import { Video } from '../videos/entities/video.entity';
import { UploadSession } from './entities/upload-session.entity';
import { UploadReconcilerService } from './upload-reconciler.service';
import { CompleteUploadService } from './complete-upload.service';
import { UploadSessionsRepository } from './upload-sessions.repository';
import {
  reconciliationFixture,
  putReconciliationObject,
} from './upload-reconciliation.fixture';

describe('Upload reconciliation with PostgreSQL and MinIO', () => {
  let fixture: Awaited<ReturnType<typeof reconciliationFixture>>;
  let current: Awaited<ReturnType<typeof fixture.start>>;
  let reconciler: UploadReconcilerService;
  beforeAll(async () => {
    fixture = await reconciliationFixture();
    reconciler = fixture.module.get(UploadReconcilerService);
  });
  afterAll(async () => {
    if (fixture) await fixture.cleanup();
  });
  beforeEach(async () => {
    current = await fixture.start();
  });
  afterEach(() => jest.restoreAllMocks());
  const persisted = () =>
    fixture.dataSource.manager.findOneByOrFail(UploadSession, {
      id: current.session.id,
    });
  const expire = async () => {
    await fixture.dataSource.manager.update(
      UploadSession,
      { id: current.session.id },
      { expiresAt: new Date(0) },
    );
  };

  it('expires reservations, removes real multipart and retains the draft across repeated cleanup', async () => {
    await expire();
    await reconciler.runOnce();
    await reconciler.runOnce();
    expect(await persisted()).toMatchObject({
      status: 'expired',
      storageUploadId: null,
    });
    expect(
      await fixture.storage.findMultipart(current.session.objectKey),
    ).toBeNull();
    expect(
      await fixture.module
        .get(UploadSessionsRepository)
        .countActive(current.ownerId, fixture.dataSource.manager),
    ).toBe(0);
    expect(
      await fixture.dataSource.manager.findOneByOrFail(Video, {
        id: current.session.videoId,
      }),
    ).toMatchObject({ editorialStatus: 'draft', technicalStatus: 'uploading' });
  });
  it('adopts an interrupted initiating upload without allocating another multipart or identity', async () => {
    await fixture.dataSource.manager.update(
      UploadSession,
      { id: current.session.id },
      { status: 'initiating', storageUploadId: null },
    );
    await Promise.all([reconciler.runOnce(), reconciler.runOnce()]);
    expect(await persisted()).toMatchObject({
      status: 'uploading',
      storageUploadId: current.session.storageUploadId,
      videoId: current.session.videoId,
    });
  });
  it('releases an expired reservation during storage downtime and retries its durable cleanup', async () => {
    await expire();
    const abort = jest
      .spyOn(fixture.module.get<StoragePort>(STORAGE), 'abort')
      .mockRejectedValueOnce(new Error('provider offline'));
    await expect(reconciler.runOnce()).rejects.toThrow('provider offline');
    expect(await persisted()).toMatchObject({
      status: 'expired',
      storageUploadId: current.session.storageUploadId,
    });
    expect(
      await fixture.module
        .get(UploadSessionsRepository)
        .countActive(current.ownerId, fixture.dataSource.manager),
    ).toBe(0);
    abort.mockRestore();
    await reconciler.runOnce();
    expect(
      await fixture.storage.findMultipart(current.session.objectKey),
    ).toBeNull();
    expect(await persisted()).toMatchObject({
      status: 'expired',
      storageUploadId: null,
    });
  });
  it.each(['aborted', 'rejected'] as const)(
    'removes an unaccepted %s object and multipart idempotently',
    async (status) => {
      await fixture.storage.complete(
        current.session.objectKey,
        current.session.storageUploadId!,
        current.input.parts,
        current.input.checksumSHA256,
      );
      await fixture.dataSource.manager.update(
        UploadSession,
        { id: current.session.id },
        { status },
      );
      await reconciler.runOnce();
      await reconciler.runOnce();
      expect(await fixture.storage.head(current.session.objectKey)).toBeNull();
      expect(await persisted()).toMatchObject({
        status,
        storageUploadId: null,
      });
    },
  );
  it('preserves the completion winner even when a stale cleanup batch selected the session', async () => {
    await expire();
    const sessions = fixture.module.get(UploadSessionsRepository);
    const lock = sessions.lockSession.bind(
      sessions,
    ) as UploadSessionsRepository['lockSession'];
    const completion = fixture.module.get(CompleteUploadService);
    jest
      .spyOn(sessions, 'lockSession')
      .mockImplementation(async (id, manager) => {
        if (id !== current.session.id) return lock(id, manager);
        await fixture.dataSource.manager.update(
          UploadSession,
          { id },
          { expiresAt: new Date(Date.now() + 60_000) },
        );
        await completion.complete(current.ownerId, id, current.input);
        return lock(id, manager);
      });
    await reconciler.runOnce();
    await reconciler.runOnce();
    expect(await persisted()).toMatchObject({ status: 'completed' });
    expect(await fixture.storage.head(current.session.objectKey)).toMatchObject(
      { sizeBytes: 5 },
    );
  });
  it('preserves an in-flight completing claim even after its original deadline', async () => {
    await expire();
    await fixture.dataSource.manager.update(
      UploadSession,
      { id: current.session.id },
      { status: 'completing', checksumValue: current.input.checksumSHA256 },
    );
    await reconciler.runOnce();
    expect((await persisted()).status).toBe('completing');
    expect(await fixture.storage.findMultipart(current.session.objectKey)).toBe(
      current.session.storageUploadId,
    );
  });
  it('cleans failed-generation artifacts and abandoned workspaces while respecting the worker lock and ready media', async () => {
    const completion = fixture.module.get(CompleteUploadService);
    await completion.complete(
      current.ownerId,
      current.session.id,
      current.input,
    );
    const playback = storageKey(
      current.channelId,
      current.session.videoId,
      'playback',
    );
    await putReconciliationObject(fixture.storage, playback);
    await fixture.dataSource.manager.update(
      Video,
      { id: current.session.videoId },
      { technicalStatus: 'error' },
    );
    const directory = await mkdtemp(join(tmpdir(), 'si037-'));
    const workspace = `job-${current.session.videoId}-1-Abc123`;
    let module: TestingModule | undefined;
    const runner = fixture.dataSource.createQueryRunner();
    const key = `video-processing:${current.session.videoId}`;
    try {
      await mkdir(join(directory, workspace));
      await writeFile(join(directory, workspace, 'partial'), 'partial');
      await mkdir(join(directory, 'unowned'));
      module = await Test.createTestingModule({
        providers: [
          MediaReconcilerService,
          {
            provide: VideoArtifactReconcilerService,
            useValue: fixture.module.get<VideoArtifactReconcilerService>(
              VideoArtifactReconcilerService,
            ),
          },
          {
            provide: processingConfig.KEY,
            useValue: { ...processingConfig(), temporaryDirectory: directory },
          },
        ],
      }).compile();
      const media = module.get(MediaReconcilerService);
      await runner.connect();
      await runner.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [
        key,
      ]);
      await media.runOnce();
      expect(await readdir(directory)).toContain(workspace);
      expect(await fixture.storage.head(playback)).not.toBeNull();
      await runner.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [
        key,
      ]);
      await media.runOnce();
      await media.runOnce();
      expect(await readdir(directory)).toEqual(['unowned']);
      expect(await fixture.storage.head(playback)).toBeNull();
      expect(
        await fixture.storage.head(current.session.objectKey),
      ).not.toBeNull();
      await putReconciliationObject(fixture.storage, playback);
      await fixture.dataSource.manager.update(
        Video,
        { id: current.session.videoId },
        { technicalStatus: 'ready', playbackObjectKey: playback },
      );
      await media.runOnce();
      expect(await fixture.storage.head(playback)).not.toBeNull();
    } finally {
      await runner.release();
      if (module) await module.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
