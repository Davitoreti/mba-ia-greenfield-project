import { randomUUID, createHash } from 'node:crypto';
import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Test, type TestingModule } from '@nestjs/testing';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import processingConfig from '../config/processing.config';
import storageConfig from '../config/storage.config';
import {
  STORAGE_FILES,
  type StorageFilesPort,
} from '../storage/storage-files.port';
import { StorageError } from '../storage/storage.errors';
import { storageFixture } from '../storage/storage-test.fixture';
import { storageKey } from '../storage/storage-key';
import {
  MediaArtifactsService,
  type MediaArtifactRequest,
} from './media-artifacts.service';
import { VideoProcessingModule } from './video-processing.module';
import { mediaFixture, mp4Atoms } from './media-test.fixture';

describe('Private media artifacts with real MinIO and FFmpeg', () => {
  let media: Awaited<ReturnType<typeof mediaFixture>>;
  let storage: Awaited<ReturnType<typeof storageFixture>>;
  let module: TestingModule;
  let files: StorageFilesPort;
  let artifacts: MediaArtifactsService;
  let request: MediaArtifactRequest;
  let source: string;

  beforeAll(async () => {
    media = await mediaFixture();
    storage = await storageFixture();
    module = await Test.createTestingModule({
      imports: [VideoProcessingModule],
    })
      .overrideProvider(processingConfig.KEY)
      .useValue(media.config)
      .overrideProvider(storageConfig.KEY)
      .useValue({ ...storageConfig(), bucket: storage.bucket })
      .compile();
    files = module.get<StorageFilesPort>(STORAGE_FILES);
    artifacts = module.get(MediaArtifactsService);
    source = await media.create();
  });

  beforeEach(async () => {
    jest.restoreAllMocks();
    request = {
      channelId: randomUUID(),
      videoId: randomUUID(),
      processingVersion: 2,
      sizeBytes: (await stat(source)).size,
    };
    await files.upload(
      storageKey(request.channelId, request.videoId, 'original'),
      source,
      'video/mp4',
      AbortSignal.timeout(10000),
    );
  });

  afterEach(async () => {
    expect(await readdir(media.config.temporaryDirectory)).toEqual([]);
    expect(
      await storage.storage.head(
        storageKey(request.channelId, request.videoId, 'original'),
      ),
    ).not.toBeNull();
  });

  afterAll(async () => {
    try {
      if (module) await module.close();
    } finally {
      try {
        if (storage) await storage.cleanup();
      } finally {
        if (media) await media.cleanup();
      }
    }
  });

  const outputKey = (category: 'playback' | 'thumbnail'): string =>
    storageKey(
      request.channelId,
      request.videoId,
      category,
      request.processingVersion,
    );

  it('compiles the module and transfers generation-scoped artifacts privately without exposing filesystem metadata', async () => {
    const result = await artifacts.process(request);
    expect(result).toMatchObject({
      playbackObjectKey: outputKey('playback'),
      thumbnailObjectKey: outputKey('thumbnail'),
      metadata: { videoCodec: 'h264', audioCodec: 'aac' },
    });
    expect(JSON.stringify(result)).not.toContain(media.root);
    for (const [key, contentType] of [
      [result.playbackObjectKey, 'video/mp4'],
      [result.thumbnailObjectKey, 'image/jpeg'],
    ]) {
      const authorization = await storage.storage.authorizeRead(key);
      const signed = await fetch(authorization.url);
      expect(signed.status).toBe(200);
      expect(signed.headers.get('content-type')).toBe(contentType);
      expect((await signed.arrayBuffer()).byteLength).toBeGreaterThan(0);
      const unsigned = new URL(authorization.url);
      unsigned.search = '';
      const denied = await fetch(unsigned);
      expect(denied.status).toBe(403);
      await denied.arrayBuffer();
    }
    const playback = join(media.root, 'downloaded.mp4');
    await files.download(
      result.playbackObjectKey,
      playback,
      10_000_000,
      AbortSignal.timeout(10000),
    );
    const atoms = await mp4Atoms(playback);
    expect(atoms.indexOf('moov')).toBeLessThan(atoms.indexOf('mdat'));
  });

  it('rejects truncated media without publishing either output and cleans the workspace', async () => {
    const truncated = join(media.root, 'truncated-input.mp4');
    const bytes = await readFile(source);
    await writeFile(
      truncated,
      bytes.subarray(0, Math.floor(bytes.length * 0.6)),
    );
    request.sizeBytes = (await stat(truncated)).size;
    await files.upload(
      storageKey(request.channelId, request.videoId, 'original'),
      truncated,
      'video/mp4',
      AbortSignal.timeout(10000),
    );
    await expect(artifacts.process(request)).rejects.toMatchObject({
      error: 'MEDIA_INVALID',
    });
    expect(await storage.storage.head(outputKey('playback'))).toBeNull();
    expect(await storage.storage.head(outputKey('thumbnail'))).toBeNull();
  });

  it('removes a partially transferred generation when thumbnail upload fails, preserving the original', async () => {
    const upload = files.upload.bind(files) as StorageFilesPort['upload'];
    jest
      .spyOn(files, 'upload')
      .mockImplementationOnce(upload)
      .mockRejectedValueOnce(new StorageError('STORAGE_UNAVAILABLE'));
    await expect(artifacts.process(request)).rejects.toMatchObject({
      error: 'PROCESSING_FAILED',
      retryable: true,
    });
    expect(await storage.storage.head(outputKey('playback'))).toBeNull();
    expect(await storage.storage.head(outputKey('thumbnail'))).toBeNull();
  });

  it('enforces disk and source-byte budgets before publishing any artifact', async () => {
    const budget = media.config.temporaryBudgetBytes;
    try {
      media.config.temporaryBudgetBytes = request.sizeBytes;
      await expect(artifacts.process(request)).rejects.toMatchObject({
        error: 'PROCESSING_RESOURCE_LIMIT',
      });
    } finally {
      media.config.temporaryBudgetBytes = budget;
    }
    request.sizeBytes -= 1;
    await expect(artifacts.process(request)).rejects.toMatchObject({
      error: 'PROCESSING_RESOURCE_LIMIT',
    });
    expect(await storage.storage.head(outputKey('playback'))).toBeNull();
  });

  it.each(['timeout', 'cancel'])(
    'kills the active subprocess and removes temporary files on %s',
    async (mode) => {
      const wrapper = join(media.root, `blocked-${mode}`);
      const pidFile = join(media.root, `child-${mode}.pid`);
      await writeFile(
        wrapper,
        `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);\n`,
        { mode: 0o700 },
      );
      const config = {
        ffmpegPath: media.config.ffmpegPath,
        timeoutMs: media.config.timeoutMs,
      };
      const controller = new AbortController();
      let cancel: NodeJS.Timeout | undefined;
      try {
        media.config.ffmpegPath = wrapper;
        media.config.timeoutMs = mode === 'timeout' ? 1500 : 10000;
        if (mode === 'cancel')
          cancel = setTimeout(() => controller.abort(), 1500);
        await expect(
          artifacts.process(request, controller.signal),
        ).rejects.toMatchObject({
          error:
            mode === 'timeout'
              ? 'PROCESSING_RESOURCE_LIMIT'
              : 'PROCESSING_FAILED',
        });
        const pid = Number(await readFile(pidFile, 'utf8'));
        expect(Number.isSafeInteger(pid) && pid > 1).toBe(true);
        expect(() => process.kill(pid, 0)).toThrow();
        expect(await storage.storage.head(outputKey('playback'))).toBeNull();
      } finally {
        clearTimeout(cancel);
        Object.assign(media.config, config);
      }
    },
  );

  it('streams multiple checksum-protected parts with exact bytes and bounds downloads', async () => {
    const path = join(media.root, 'multipart-source');
    const body = Buffer.alloc(8 * 1024 * 1024 + 1024, 0x5a);
    await writeFile(path, body);
    const key = outputKey('playback');
    await files.upload(
      key,
      path,
      'application/octet-stream',
      AbortSignal.timeout(10000),
    );
    const metadata = await storage.storage.head(key);
    expect(metadata?.sizeBytes).toBe(body.length);
    expect(metadata?.checksumSHA256).toMatch(/-2$/);
    const response = await storage.client.send(
      new GetObjectCommand({ Bucket: storage.bucket, Key: key }),
    );
    const returned = await response.Body!.transformToByteArray();
    expect(createHash('sha256').update(returned).digest('hex')).toBe(
      createHash('sha256').update(body).digest('hex'),
    );
    await expect(
      files.download(
        key,
        join(media.root, 'bounded'),
        100,
        AbortSignal.timeout(10000),
      ),
    ).rejects.toThrow('byte limit');
    const controller = new AbortController();
    controller.abort();
    await expect(
      files.upload(
        outputKey('thumbnail'),
        path,
        'image/jpeg',
        controller.signal,
      ),
    ).rejects.toBeInstanceOf(StorageError);
    expect(await storage.storage.head(outputKey('thumbnail'))).toBeNull();
    await expect(
      files.upload(
        outputKey('thumbnail'),
        join(media.root, 'missing-private-file'),
        'image/jpeg',
        AbortSignal.timeout(10000),
      ),
    ).rejects.toMatchObject({ message: 'STORAGE_UNAVAILABLE' });
  });
});
