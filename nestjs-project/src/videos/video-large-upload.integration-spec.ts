import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  mkdir,
  open,
  readFile,
  rename,
  stat,
  statfs,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Test } from '@nestjs/testing';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { Queue } from 'bullmq';
import storageConfig from '../config/storage.config';
import queueConfig from '../config/queue.config';
import { VIDEO_PROCESSING_QUEUE } from '../queues/queues.constants';
import {
  storageFixture,
  compositeSHA256,
} from '../storage/storage-test.fixture';
import {
  createVideoOwner,
  createVideoPersistenceTest,
} from '../test/video-persistence-test';
import {
  execMedia,
  mediaFixture,
} from '../video-processing/media-test.fixture';
import type { UploadSessionResponseDto } from '../uploads/dto/upload-session-response.dto';
import type { AuthorizePartsResponseDto } from '../uploads/dto/authorize-parts-response.dto';
import type { GetUploadResponseDto } from '../uploads/dto/get-upload-response.dto';
import { ProcessingOutbox } from '../processing-outbox/entities/processing-outbox.entity';
import { UploadSession } from '../uploads/entities/upload-session.entity';
import { Video } from './entities/video.entity';

const LIMIT = 10_000_000_000;
const PART_BYTES = 64 * 1024 * 1024;
const API = 'http://large-upload-api:3000';
const ARTIFACTS = join(process.cwd(), '.tmp', 'large-upload');
const enabled = process.env.RUN_VIDEO_LARGE_UPLOAD === '1';
// This expensive, opt-in suite is invoked only through scripts/verify-large-upload.ps1.
const describeLarge = enabled ? describe : describe.skip;

interface Snapshot {
  at: number;
  anonBytes: number;
  memoryBytes: number;
  cpuUsec: number;
  oom: number;
  networkBytes: number;
  temporaryBytes: number;
}
interface Sample {
  phase: string;
  api: Snapshot;
  worker: Snapshot;
}
interface Part {
  partNumber: number;
  checksumSHA256: string;
  etag?: string;
}
interface Status {
  publicId: string;
  status: string;
  metadata: {
    sizeBytes: string;
    durationSeconds: number;
    width: number;
    height: number;
  } | null;
  error: unknown;
}

async function waitFor(
  check: () => Promise<boolean>,
  timeoutMs: number,
  intervalMs = 1000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline)
      throw new Error('Large-upload verification wait timed out');
    await delay(intervalMs);
  }
}
async function hashRange(
  path: string,
  start = 0,
  end?: number,
): Promise<string> {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(path, {
    start,
    end,
    highWaterMark: 1024 * 1024,
  }))
    hash.update(bytes as Buffer);
  return hash.digest('base64');
}
const p95 = (values: number[]): number =>
  [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];

describeLarge('video-large-upload', () => {
  it('uploads and resumes 10 GB through the real isolated stack, verifies delivery and rejects one excess byte', async () => {
    let media: Awaited<ReturnType<typeof mediaFixture>> | undefined;
    let storage: Awaited<ReturnType<typeof storageFixture>> | undefined;
    let persistence:
      | Awaited<ReturnType<typeof createVideoPersistenceTest>>
      | undefined;
    let jwtModule:
      | Awaited<
          ReturnType<ReturnType<typeof Test.createTestingModule>['compile']>
        >
      | undefined;
    let queue: Queue | undefined;
    let phase = 'await_services';
    let probeTask: Promise<void> | undefined;
    let probing = true;
    let publishedControl = false;
    const prefix = `large-${randomUUID()}`;
    const latencies: { phase: string; ms: number; ok: boolean }[] = [];
    const times: Record<string, number> = {};
    const control = async (next: string): Promise<void> => {
      phase = next;
      const path = join(ARTIFACTS, 'control.json');
      await writeFile(
        `${path}.tmp`,
        JSON.stringify({
          database: persistence!.dataSource.options.database,
          bucket: storage!.bucket,
          prefix,
          phase,
        }),
      );
      await rename(`${path}.tmp`, path);
      publishedControl = true;
    };
    try {
      await mkdir(ARTIFACTS, { recursive: true });
      media = await mediaFixture();
      storage = await storageFixture();
      persistence = await createVideoPersistenceTest({
        ...storageConfig(),
        bucket: storage.bucket,
      });
      const config = queueConfig();
      queue = new Queue(VIDEO_PROCESSING_QUEUE, {
        prefix,
        connection: {
          host: config.host,
          port: config.port,
          db: config.db,
          password: config.password,
        },
      });
      await queue.waitUntilReady();
      jwtModule = await Test.createTestingModule({
        imports: [
          JwtModule.register({
            secret: 'large-upload-isolated-test-secret',
            signOptions: { expiresIn: '15m' },
          }),
        ],
      }).compile();
      const { ownerId } = await createVideoOwner(persistence.dataSource);
      const requestJson = async <T>(
        path: string,
        method = 'GET',
        body?: unknown,
        expected = 200,
        idempotencyKey?: string,
      ): Promise<T> => {
        const token = await jwtModule!.get(JwtService).signAsync({
          sub: ownerId,
          email: `${ownerId}@example.test`,
          jti: randomUUID(),
        });
        for (let attempt = 0; attempt < 4; attempt++) {
          const response = await fetch(`${API}${path}`, {
            method,
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
              ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
            },
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: AbortSignal.timeout(30000),
          });
          if (response.status === 429) {
            await response.arrayBuffer();
            await delay(
              Math.max(7, Number(response.headers.get('retry-after') ?? 60)) *
                1000,
            );
            continue;
          }
          // Do not print response bodies: authorizations contain signed capabilities.
          if (response.status !== expected)
            throw new Error(
              `${method} ${path.split('?')[0]} returned ${response.status}, expected ${expected}`,
            );
          return (await response.json()) as T;
        }
        throw new Error('Control request exhausted rate-limit retries');
      };
      await control('await_services');
      await waitFor(
        async () => {
          try {
            const response = await fetch(API, {
              signal: AbortSignal.timeout(3000),
            });
            await response.arrayBuffer();
            return response.status === 200;
          } catch {
            return false;
          }
        },
        300000,
        2000,
      );
      const probe = async (): Promise<void> => {
        const started = performance.now();
        let ok = false;
        try {
          const response = await fetch(API, {
            signal: AbortSignal.timeout(5000),
          });
          ok =
            response.status === 200 &&
            (await response.text()) === 'Hello World!';
        } catch {
          ok = false;
        }
        latencies.push({ phase, ms: performance.now() - started, ok });
      };
      await control('baseline');
      for (let i = 0; i < 30; i++) {
        await probe();
        await delay(250);
      }
      probeTask = (async () => {
        while (probing) {
          await probe();
          await delay(1000);
        }
      })();
      await control('fixture');
      const free = await statfs(media.root);
      if (free.bavail * free.bsize < 40 * 1024 ** 3)
        throw new Error('At least 40 GiB free Docker disk required');
      const source = join(media.root, 'valid-10gb.mov');
      const fixtureStarted = Date.now();
      await execMedia(
        media.config.ffmpegPath,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-nostdin',
          '-y',
          '-f',
          'lavfi',
          '-i',
          'color=c=blue:size=1920x1080:rate=24',
          '-frames:v',
          '2400',
          '-c:v',
          'rawvideo',
          '-pix_fmt',
          'uyvy422',
          '-threads',
          '1',
          '-movflags',
          '+faststart',
          source,
        ],
        { timeout: 600000 },
      );
      const mediaBytes = (await stat(source)).size;
      expect(mediaBytes).toBeGreaterThan(LIMIT * 0.99);
      expect(mediaBytes).toBeLessThan(LIMIT - 8);
      const file = await open(source, 'r+');
      try {
        const header = Buffer.alloc(8);
        header.writeUInt32BE(LIMIT - mediaBytes);
        header.write('free', 4, 'ascii');
        await file.write(header, 0, 8, mediaBytes);
        await file.truncate(LIMIT);
      } finally {
        await file.close();
      }
      expect((await stat(source)).size).toBe(LIMIT);
      expect(await media.pipeline.inspect(source)).toMatchObject({
        durationSeconds: 100,
        metadata: {
          container: 'mov',
          videoCodec: 'rawvideo',
          width: 1920,
          height: 1080,
        },
      });
      times.fixtureMs = Date.now() - fixtureStarted;

      const manifests = async (size: number): Promise<Part[]> => {
        const parts: Part[] = [];
        for (let offset = 0; offset < size; offset += PART_BYTES)
          parts.push({
            partNumber: parts.length + 1,
            checksumSHA256: await hashRange(
              source,
              offset,
              Math.min(size, offset + PART_BYTES) - 1,
            ),
          });
        return parts;
      };
      const transfer = async (
        session: UploadSessionResponseDto,
        manifest: Part[],
        size: number,
        resume: boolean,
      ): Promise<void> => {
        const base = `/videos/upload-sessions/${session.uploadSessionId}`;
        // Small first batch gives a real interruption boundary before reauthorizing.
        const send = async (parts: Part[]): Promise<void> => {
          const authorization = await requestJson<AuthorizePartsResponseDto>(
            `${base}/part-authorizations`,
            'POST',
            {
              partNumbers: parts.map((part) => part.partNumber),
              checksums: parts.map(({ partNumber, checksumSHA256 }) => ({
                partNumber,
                checksumSHA256,
              })),
            },
          );
          for (const signed of authorization.parts) {
            const start = (signed.partNumber - 1) * PART_BYTES;
            const end = Math.min(size, start + PART_BYTES) - 1;
            const stream = createReadStream(source, {
              start,
              end,
              highWaterMark: 1024 * 1024,
            });
            try {
              const response = await fetch(signed.url, {
                method: 'PUT',
                headers: {
                  ...signed.headers,
                  'Content-Length': String(end - start + 1),
                },
                body: stream as unknown as BodyInit,
                duplex: 'half',
                signal: AbortSignal.timeout(180000),
              } as RequestInit & { duplex: 'half' });
              await response.arrayBuffer();
              if (response.status !== 200)
                throw new Error(
                  `Direct part ${signed.partNumber} returned ${response.status}`,
                );
              const etag = response.headers.get('etag');
              if (!etag) throw new Error('Storage omitted ETag');
              manifest[signed.partNumber - 1].etag = etag;
            } finally {
              stream.destroy();
            }
          }
        };
        if (resume) {
          await send(manifest.slice(0, 2));
          await delay(1000);
          const resumed = await requestJson<GetUploadResponseDto>(base);
          expect(resumed.publicId).toBe(session.publicId);
          expect(resumed.parts.map((part) => part.partNumber)).toEqual([1, 2]);
          for (const part of resumed.parts)
            expect(part.checksumSHA256).toBe(
              manifest[part.partNumber - 1].checksumSHA256,
            );
          // Renew the next authorization after the interrupted client context.
        }
        for (
          let offset = resume ? 2 : 0;
          offset < manifest.length;
          offset += 50
        )
          await send(manifest.slice(offset, offset + 50));
      };
      const startSession = async (): Promise<UploadSessionResponseDto> =>
        requestJson(
          '/videos/upload-sessions',
          'POST',
          {
            originalFilename: 'valid-10gb.mov',
            sizeBytes: LIMIT,
            contentType: 'video/quicktime',
          },
          201,
          randomUUID(),
        );
      await control('upload');
      const originalHash = await hashRange(source);
      const manifest = await manifests(LIMIT);
      const session = await startSession();
      expect(session.publicId).toMatch(/^[A-Za-z0-9_-]{12}$/);
      const uploadStarted = Date.now();
      await transfer(session, manifest, LIMIT, true);
      times.uploadMs = Date.now() - uploadStarted;
      await control('processing');
      const processingStarted = Date.now();
      const completed = await requestJson<{ publicId: string }>(
        `/videos/upload-sessions/${session.uploadSessionId}/completion`,
        'POST',
        {
          parts: manifest,
          checksumSHA256: compositeSHA256(
            manifest.map((part) => part.checksumSHA256),
          ),
        },
        202,
      );
      expect(completed.publicId).toBe(session.publicId);
      let status: Status | undefined;
      await waitFor(
        async () => {
          status = await requestJson<Status>(
            `/videos/${session.publicId}/processing`,
          );
          if (status.status === 'error')
            throw new Error(`Worker failed: ${JSON.stringify(status.error)}`);
          return status.status === 'ready';
        },
        3600000,
        7000,
      );
      times.processingMs = Date.now() - processingStarted;
      expect(status!.metadata).toMatchObject({
        sizeBytes: String(LIMIT),
        durationSeconds: 100,
        width: 1920,
        height: 1080,
      });
      const video = await persistence.dataSource.manager.findOneByOrFail(
        Video,
        { id: session.videoId },
      );
      expect(video.editorialStatus).toBe('draft');
      expect(
        await storage.storage.head(video.thumbnailObjectKey!),
      ).not.toBeNull();
      const event = await persistence.dataSource.manager.findOneByOrFail(
        ProcessingOutbox,
        { videoId: video.id },
      );
      expect(event.publishedAt).not.toBeNull();
      expect(await queue.getJobCounts('completed')).toMatchObject({
        completed: 1,
      });
      await control('delivery');
      const playback = await requestJson<{ url: string }>(
        `/videos/${session.publicId}/playback-authorizations`,
        'POST',
      );
      const range = await fetch(playback.url, {
        headers: { Range: 'bytes=0-1023' },
      });
      expect(range.status).toBe(206);
      expect(range.headers.get('content-range')).toMatch(/^bytes 0-1023\//);
      expect((await range.arrayBuffer()).byteLength).toBe(1024);
      const download = await requestJson<{ url: string }>(
        `/videos/${session.publicId}/download-authorizations`,
        'POST',
      );
      const downloadStarted = Date.now();
      const response = await fetch(download.url);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-disposition')).toContain(
        'attachment',
      );
      const hash = createHash('sha256');
      let downloaded = 0;
      for await (const bytes of response.body!) {
        downloaded += bytes.length;
        hash.update(bytes);
      }
      expect(downloaded).toBe(LIMIT);
      expect(hash.digest('base64')).toBe(originalHash);
      times.downloadMs = Date.now() - downloadStarted;
      expect((await fetch(download.url.split('?')[0])).status).toBe(403);

      await control('oversize');
      const countBefore =
        await persistence.dataSource.manager.count(ProcessingOutbox);
      const rejected = await requestJson<{ error: string }>(
        '/videos/upload-sessions',
        'POST',
        {
          originalFilename: 'over.mov',
          sizeBytes: LIMIT + 1,
          contentType: 'video/quicktime',
        },
        413,
        randomUUID(),
      );
      expect(rejected.error).toBe('VIDEO_TOO_LARGE');
      const over = await startSession();
      const extra = await open(source, 'r+');
      try {
        const header = Buffer.alloc(4);
        header.writeUInt32BE(LIMIT + 1 - mediaBytes);
        await extra.write(header, 0, 4, mediaBytes);
        await extra.truncate(LIMIT + 1);
      } finally {
        await extra.close();
      }
      const overManifest = await manifests(LIMIT + 1);
      await transfer(over, overManifest, LIMIT + 1, false);
      const overflow = await requestJson<{ error: string }>(
        `/videos/upload-sessions/${over.uploadSessionId}/completion`,
        'POST',
        {
          parts: overManifest,
          checksumSHA256: compositeSHA256(
            overManifest.map((part) => part.checksumSHA256),
          ),
        },
        413,
      );
      expect(overflow.error).toBe('VIDEO_TOO_LARGE');
      expect(await persistence.dataSource.manager.count(ProcessingOutbox)).toBe(
        countBefore,
      );
      expect(
        await queue.getJobCounts('completed', 'waiting', 'active', 'failed'),
      ).toMatchObject({ completed: 1, waiting: 0, active: 0, failed: 0 });
      expect(
        (
          await persistence.dataSource.manager.findOneByOrFail(UploadSession, {
            id: over.uploadSessionId,
          })
        ).status,
      ).toBe('rejected');
      probing = false;
      await probeTask;
      await control('stop_services');
      await waitFor(async () => {
        try {
          await stat(join(ARTIFACTS, 'services-stopped'));
          return true;
        } catch {
          return false;
        }
      }, 60000);
      const samples = JSON.parse(
        await readFile(join(ARTIFACTS, 'metrics.json'), 'utf8'),
      ) as Sample[];
      const baseline = samples.filter((sample) => sample.phase === 'baseline');
      const loaded = samples.filter(
        (sample) =>
          !['baseline', 'await_services', 'stop_services'].includes(
            sample.phase,
          ),
      );
      expect(baseline.length).toBeGreaterThan(0);
      expect(loaded.length).toBeGreaterThan(0);
      const baselineAnon = Math.max(
        ...baseline.map((sample) => sample.api.anonBytes),
      );
      const apiGrowthBytes =
        Math.max(...loaded.map((sample) => sample.api.anonBytes)) -
        baselineAnon;
      const first = baseline[0];
      const last = samples[samples.length - 1];
      const apiNetworkBytes = last.api.networkBytes - first.api.networkBytes;
      const workerCpu =
        (last.worker.cpuUsec - first.worker.cpuUsec) /
        ((last.worker.at - first.worker.at) * 1000);
      const baselineLatency = latencies.filter(
        (sample) => sample.phase === 'baseline',
      );
      const loadedLatency = latencies.filter(
        (sample) => sample.phase !== 'baseline',
      );
      const baselineP95 = p95(baselineLatency.map((sample) => sample.ms));
      const loadedP95 = p95(loadedLatency.map((sample) => sample.ms));
      const result = {
        fixtureBytes: LIMIT,
        mediaBytes,
        originalHash,
        downloaded,
        resumedParts: 2,
        ready: true,
        oversizeBytes: LIMIT + 1,
        rejected: true,
        times,
        baselineAnon,
        apiGrowthBytes,
        apiNetworkBytes,
        baselineP95,
        loadedP95,
        baselineProbes: baselineLatency.length,
        loadedProbes: loadedLatency.length,
        failedProbes: latencies.filter((sample) => !sample.ok).length,
        workerCpu,
        workerMemoryPeak: Math.max(
          ...samples.map((sample) => sample.worker.memoryBytes),
        ),
        workerTemporaryPeak: Math.max(
          ...samples.map((sample) => sample.worker.temporaryBytes),
        ),
        workerOom: last.worker.oom,
        apiOom: last.api.oom,
        samples: samples.length,
      };
      await writeFile(
        join(ARTIFACTS, 'result.json'),
        JSON.stringify(result, null, 2),
      );
      expect(result.failedProbes).toBe(0);
      expect(result.baselineProbes).toBeGreaterThanOrEqual(20);
      expect(apiGrowthBytes).toBeLessThanOrEqual(256 * 1024 ** 2);
      expect(apiNetworkBytes).toBeLessThan(128 * 1024 ** 2);
      expect(loadedP95).toBeLessThanOrEqual(Math.max(1000, 3 * baselineP95));
      expect(workerCpu).toBeLessThanOrEqual(2.1);
      expect(result.workerOom).toBe(0);
      expect(result.apiOom).toBe(0);
      expect(result.workerMemoryPeak).toBeLessThanOrEqual(2 * 1024 ** 3);
      expect(result.workerTemporaryPeak).toBeLessThanOrEqual(25_769_803_776);
      expect(times.processingMs).toBeLessThanOrEqual(3600000);
    } finally {
      probing = false;
      await probeTask;
      if (publishedControl && phase !== 'stop_services')
        await control('stop_services');
      if (publishedControl)
        await waitFor(async () => {
          try {
            await stat(join(ARTIFACTS, 'services-stopped'));
            return true;
          } catch {
            return false;
          }
        }, 60000);
      try {
        if (queue) {
          await queue.obliterate({ force: true });
          await queue.close();
        }
      } finally {
        try {
          if (persistence) await persistence.close();
        } finally {
          try {
            if (storage) await storage.cleanup();
          } finally {
            try {
              if (jwtModule) await jwtModule.close();
            } finally {
              if (media) await media.cleanup();
            }
          }
        }
      }
    }
  }, 7200000);
});
