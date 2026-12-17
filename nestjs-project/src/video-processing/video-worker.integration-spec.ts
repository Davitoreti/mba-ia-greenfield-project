import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Test, type TestingModule } from '@nestjs/testing';
import { getQueueToken } from '@nestjs/bullmq';
import { Queue, type Job } from 'bullmq';
import databaseConfig from '../config/database.config';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import processingConfig from '../config/processing.config';
import { VideoWorkerModule } from '../video-worker.module';
import { VIDEO_PROCESSING_QUEUE } from '../queues/queues.constants';
import { Video } from '../videos/entities/video.entity';
import { VideosService } from '../videos/videos.service';
import { VideoProcessingStateService } from '../videos/video-processing-state.service';
import {
  storageFixture,
  uploadPart,
  compositeSHA256,
} from '../storage/storage-test.fixture';
import { StartUploadService } from '../uploads/start-upload.service';
import { CompleteUploadService } from '../uploads/complete-upload.service';
import { UploadSession } from '../uploads/entities/upload-session.entity';
import { ProcessingOutbox } from '../processing-outbox/entities/processing-outbox.entity';
import { storageKey } from '../storage/storage-key';
import {
  STORAGE_FILES,
  type StorageFilesPort,
} from '../storage/storage-files.port';
import { PROCESSING_REQUESTED } from '../processing-outbox/entities/processing-outbox.entity';
import {
  createVideoOwner,
  createVideoPersistenceTest,
  type VideoPersistenceTest,
} from '../test/video-persistence-test';
import { mediaFixture } from './media-test.fixture';
import { MediaArtifactsService } from './media-artifacts.service';
import { VideoProcessor } from './video-processor';

describe('Video worker with real PostgreSQL, Redis, MinIO and FFmpeg', () => {
  let persistence: VideoPersistenceTest;
  let storage: Awaited<ReturnType<typeof storageFixture>>;
  let media: Awaited<ReturnType<typeof mediaFixture>>;
  let module: TestingModule | undefined;
  let queue: Queue;
  let source: string;
  let child: ChildProcess | undefined;
  const prefix = `worker-test-${randomUUID()}`;

  const startWorker = async (): Promise<TestingModule> => {
    const result = await Test.createTestingModule({
      imports: [VideoWorkerModule],
    })
      .overrideProvider(databaseConfig.KEY)
      .useValue({
        ...databaseConfig(),
        name: persistence.dataSource.options.database,
      })
      .overrideProvider(queueConfig.KEY)
      .useValue({ ...queueConfig(), prefix })
      .overrideProvider(storageConfig.KEY)
      .useValue({ ...storageConfig(), bucket: storage.bucket })
      .overrideProvider(processingConfig.KEY)
      .useValue(media.config)
      .compile();
    await result.init();
    queue = result.get<Queue>(getQueueToken(VIDEO_PROCESSING_QUEUE));
    await queue.waitUntilReady();
    await result.get(VideoProcessor).worker.waitUntilReady();
    return result;
  };

  beforeAll(async () => {
    media = await mediaFixture();
    storage = await storageFixture();
    persistence = await createVideoPersistenceTest({
      ...storageConfig(),
      bucket: storage.bucket,
    });
    source = await media.create();
    module = await startWorker();
  }, 120000);

  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await once(child, 'exit');
    }
    try {
      if (queue) await queue.obliterate({ force: true });
      if (module) await module.close();
    } finally {
      try {
        if (persistence) await persistence.close();
      } finally {
        try {
          if (storage) await storage.cleanup();
        } finally {
          if (media) await media.cleanup();
        }
      }
    }
  }, 30000);

  const acceptedVideo = async (path = source): Promise<Video> => {
    const owner = await createVideoOwner(persistence.dataSource);
    const service = persistence.module.get(VideosService);
    const video = await service.createDraft(owner.ownerId, 'video.mp4');
    const key = storageKey(owner.channelId, video.id, 'original');
    await module!
      .get<StorageFilesPort>(STORAGE_FILES)
      .upload(key, path, 'video/mp4', AbortSignal.timeout(10000));
    await service.acceptOriginal(
      video.id,
      1,
      key,
      String((await stat(path)).size),
      persistence.dataSource.manager,
    );
    return persistence.dataSource
      .getRepository(Video)
      .findOneByOrFail({ id: video.id });
  };
  const enqueue = async (video: Video, version = 1): Promise<Job> =>
    queue.add(
      PROCESSING_REQUESTED,
      {
        eventId: randomUUID(),
        videoId: video.id,
        processingVersion: version,
      },
      {
        jobId: randomUUID(),
        attempts: 3,
        backoff: { type: 'exponential', delay: 50 },
        removeOnComplete: false,
        removeOnFail: false,
      },
    );
  const finished = async (job: Job): Promise<Job> => {
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
      const current = await queue.getJob(job.id!);
      const state = await current?.getState();
      // getState is a fresh Redis read; the earlier Job snapshot may predate
      // the terminal transition (including its attemptsMade increment).
      if (state === 'completed' || state === 'failed')
        return (await queue.getJob(job.id!))!;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`Worker did not finish job ${job.id}`);
  };
  const reload = async (video: Video) =>
    persistence.dataSource
      .getRepository(Video)
      .findOneByOrFail({ id: video.id });

  it('compiles production worker wiring and persists ready only with private artifacts and metadata', async () => {
    const video = await acceptedVideo();
    const job = await finished(await enqueue(video));
    expect(await job.getState()).toBe('completed');
    const result = await reload(video);
    expect(result).toMatchObject({
      technicalStatus: 'ready',
      editorialStatus: 'draft',
      processingError: null,
      mediaMetadata: { videoCodec: 'h264', audioCodec: 'aac' },
    });
    expect(result.durationSeconds).toBeGreaterThan(0);
    for (const key of [
      result.originalObjectKey,
      result.playbackObjectKey,
      result.thumbnailObjectKey,
    ]) {
      expect(await storage.storage.head(key!)).not.toBeNull();
      const url = await storage.storage.authorizeRead(key!, 60);
      expect((await fetch(url.url.split('?')[0])).status).toBe(403);
    }
    const previous = result.updatedAt;
    await finished(await enqueue(video));
    expect((await reload(video)).updatedAt).toEqual(previous);
  }, 30000);

  it('ignores stale generations without touching artifacts', async () => {
    const video = await acceptedVideo();
    const process = jest.spyOn(module!.get(MediaArtifactsService), 'process');
    await finished(await enqueue(video, 2));
    expect(process).not.toHaveBeenCalled();
    expect((await reload(video)).technicalStatus).toBe('processing');
  });

  it('processes the exact original accepted through upload initiation and completion', async () => {
    const { ownerId, channelId } = await createVideoOwner(
      persistence.dataSource,
    );
    const bytes = await readFile(source);
    const started = await persistence.module
      .get(StartUploadService)
      .start(ownerId, randomUUID(), {
        originalFilename: 'uploaded.mp4',
        sizeBytes: bytes.length,
        contentType: 'video/mp4',
      });
    const session = await persistence.dataSource.manager.findOneByOrFail(
      UploadSession,
      {
        id: started.response.uploadSessionId,
      },
    );
    expect(session.objectKey).not.toBe(
      storageKey(channelId, session.videoId, 'original'),
    );
    await uploadPart(
      storage.storage,
      session.objectKey,
      session.storageUploadId!,
      1,
      bytes,
    );
    const { parts } = await storage.storage.listParts(
      session.objectKey,
      session.storageUploadId!,
    );
    await persistence.module
      .get(CompleteUploadService)
      .complete(ownerId, session.id, {
        parts,
        checksumSHA256: compositeSHA256(
          parts.map((part) => part.checksumSHA256),
        ),
      });
    const video = await persistence.dataSource.manager.findOneByOrFail(Video, {
      id: session.videoId,
    });
    expect(video.originalObjectKey).toBe(session.objectKey);
    expect(
      await persistence.dataSource.manager.countBy(ProcessingOutbox, {
        videoId: video.id,
      }),
    ).toBe(1);
    expect(await (await finished(await enqueue(video))).getState()).toBe(
      'completed',
    );
    const result = await reload(video);
    expect(result).toMatchObject({
      technicalStatus: 'ready',
      originalObjectKey: session.objectKey,
      mediaMetadata: { videoCodec: 'h264', audioCodec: 'aac' },
    });
    for (const key of [
      result.originalObjectKey,
      result.playbackObjectKey,
      result.thumbnailObjectKey,
    ]) {
      expect(await storage.storage.head(key!)).not.toBeNull();
    }
    expect(
      await storage.storage.head(storageKey(channelId, video.id, 'original')),
    ).toBeNull();
  }, 30000);

  it('serializes competing executions across database connections without a long SQL transaction', async () => {
    const video = await acceptedVideo();
    const state = module!.get(VideoProcessingStateService);
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const first = state.exclusively(video.id, 1, async () => {
      entered();
      await gate;
    });
    await started;
    try {
      expect(
        await state.exclusively(video.id, 1, () =>
          Promise.reject(new Error('Must not run')),
        ),
      ).toBe(false);
      const sessions = await persistence.dataSource.query<{ state: string }[]>(
        "SELECT state FROM pg_stat_activity WHERE datname = current_database() AND query LIKE 'SELECT pg_try_advisory_lock%'",
      );
      expect(sessions.length).toBeGreaterThan(0);
      expect(sessions.every((session) => session.state === 'idle')).toBe(true);
    } finally {
      release();
      await first;
    }
    expect(await state.exclusively(video.id, 1, () => Promise.resolve())).toBe(
      true,
    );
  });

  it('retries a transient storage failure exactly three times and persists a sanitized terminal error', async () => {
    const video = await acceptedVideo();
    const upload = jest
      .spyOn(module!.get<StorageFilesPort>(STORAGE_FILES), 'download')
      .mockRejectedValue(new Error('private/path?signature=secret'));
    const job = await finished(await enqueue(video));
    expect(await job.getState()).toBe('failed');
    expect(job.attemptsMade).toBe(3);
    expect(upload).toHaveBeenCalledTimes(3);
    expect((await reload(video)).processingError).toEqual({
      error: 'PROCESSING_FAILED',
      message: 'Media processing could not be completed',
      retryable: true,
    });
    expect(job.failedReason).not.toMatch(/private|signature|secret/);
    expect(await storage.storage.head(video.originalObjectKey!)).not.toBeNull();
  }, 15000);

  it('fences finalization when a newer generation replaces an active execution', async () => {
    const video = await acceptedVideo();
    const state = module!.get(VideoProcessingStateService);
    await expect(
      state.exclusively(video.id, 1, async ({ fail }) => {
        await persistence.dataSource
          .getRepository(Video)
          .update(video.id, { processingVersion: 2 });
        await fail({
          error: 'PROCESSING_FAILED',
          message: 'Media processing could not be completed',
          retryable: true,
        });
      }),
    ).rejects.toThrow('Video processing state changed');
    expect(await reload(video)).toMatchObject({
      processingVersion: 2,
      technicalStatus: 'processing',
      processingError: null,
    });
  });

  it('rejects invalid media permanently on the first attempt', async () => {
    const path = join(media.root, 'invalid.mp4');
    await writeFile(path, 'not an mp4');
    const video = await acceptedVideo(path);
    const job = await finished(await enqueue(video));
    expect(job.attemptsMade).toBe(1);
    expect((await reload(video)).processingError).toMatchObject({
      error: 'MEDIA_INVALID',
      retryable: false,
    });
  }, 15000);

  it('recovers an active job after process death and leaves the video private and draft', async () => {
    const video = await acceptedVideo();
    await module!.close();
    module = undefined;
    const config = queueConfig();
    queue = new Queue(VIDEO_PROCESSING_QUEUE, {
      connection: {
        host: config.host,
        port: config.port,
        password: config.password,
        db: config.db,
      },
      prefix,
    });
    // A separate OS process uses the production module and real media. Kill it
    // after artifact upload but before SQL finalization, then recover the lock.
    const script = `
      process.stderr.write('loading worker modules\\n');
      require('reflect-metadata');
      const { NestFactory } = require('@nestjs/core');
      const { VideoWorkerModule } = require('./src/video-worker.module');
      const { VideoProcessor } = require('./src/video-processing/video-processor');
      const { MediaArtifactsService } = require('./src/video-processing/media-artifacts.service');
      const original = MediaArtifactsService.prototype.process;
      MediaArtifactsService.prototype.process = async function (...args) {
        const result = await original.apply(this, args);
        process.send('artifacts');
        await new Promise(() => {});
        return result;
      };
      (async () => {
        process.stderr.write('bootstrapping worker\\n');
        const app = await NestFactory.createApplicationContext(VideoWorkerModule, { logger: ['error', 'warn'] });
        app.get(VideoProcessor).worker.opts.lockDuration = 500;
        process.send('ready');
      })().catch(() => { process.stderr.write('worker bootstrap failed\\n'); process.exit(1); });
    `;
    let stderr = '';
    child = spawn(
      process.execPath,
      ['-r', 'ts-node/register/transpile-only', '-e', script],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          DB_NAME: String(persistence.dataSource.options.database),
          DB_DATABASE: String(persistence.dataSource.options.database),
          STORAGE_BUCKET: storage.bucket,
          QUEUE_PREFIX: prefix,
          VIDEO_TEMP_DIRECTORY: media.config.temporaryDirectory,
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      },
    );
    child.stderr?.on('data', (data: Buffer) => {
      stderr += data.toString();
    });
    child.stdout?.on('data', (data: Buffer) => {
      stderr += data.toString();
    });
    const message = async (expected: string): Promise<void> => {
      const received = await Promise.race([
        once(child!, 'message').then(([value]) => value as string),
        once(child!, 'exit').then(([code]) => {
          throw new Error(`Worker exited ${code}: ${stderr}`);
        }),
        new Promise<never>((_resolve, reject) =>
          setTimeout(
            () =>
              reject(new Error(`Worker did not send ${expected}: ${stderr}`)),
            60000,
          ).unref(),
        ),
      ]);
      expect(received).toBe(expected);
    };
    await message('ready');
    const processing = message('artifacts');
    const job = await enqueue(video);
    await processing;
    expect((await reload(video)).technicalStatus).toBe('processing');
    child.kill('SIGKILL');
    await once(child, 'exit');
    await queue.close();
    module = await startWorker();
    const recovered = await finished(job);
    expect(await recovered.getState()).toBe('completed');
    expect(recovered.stalledCounter).toBeGreaterThan(0);
    const result = await reload(video);
    expect(result).toMatchObject({
      technicalStatus: 'ready',
      editorialStatus: 'draft',
    });
    expect(
      await storage.storage.head(result.playbackObjectKey!),
    ).not.toBeNull();
    expect(
      await storage.storage.head(result.thumbnailObjectKey!),
    ).not.toBeNull();
  }, 120000);
});
