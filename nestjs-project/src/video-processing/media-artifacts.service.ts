import { mkdir, mkdtemp, readdir, rm, stat, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import processingConfig from '../config/processing.config';
import { STORAGE, type StoragePort } from '../storage/storage.port';
import {
  STORAGE_FILES,
  StorageTransferLimitError,
  type StorageFilesPort,
} from '../storage/storage-files.port';
import { storageKey } from '../storage/storage-key';
import { VIDEO_MAX_SIZE_BYTES } from '../videos/video.types';
import {
  MediaPipelineService,
  type InspectedMedia,
} from './media-pipeline.service';
import { MediaProcessingError } from './media-processing.error';

export interface MediaArtifactRequest {
  channelId: string;
  videoId: string;
  processingVersion: number;
  sizeBytes: number;
}

@Injectable()
export class MediaArtifactsService {
  private busy = false;

  constructor(
    @Inject(STORAGE) private readonly storage: StoragePort,
    @Inject(STORAGE_FILES) private readonly files: StorageFilesPort,
    private readonly pipeline: MediaPipelineService,
    @Inject(processingConfig.KEY)
    private readonly config: ConfigType<typeof processingConfig>,
  ) {}

  async process(
    request: MediaArtifactRequest,
    signal?: AbortSignal,
  ): Promise<
    InspectedMedia & { playbackObjectKey: string; thumbnailObjectKey: string }
  > {
    // One workspace per worker; the consumer also enforces concurrency=1.
    if (this.busy) throw new MediaProcessingError('PROCESSING_RESOURCE_LIMIT');
    const original = storageKey(request.channelId, request.videoId, 'original');
    const playbackObjectKey = storageKey(
      request.channelId,
      request.videoId,
      'playback',
      request.processingVersion,
    );
    const thumbnailObjectKey = storageKey(
      request.channelId,
      request.videoId,
      'thumbnail',
      request.processingVersion,
    );
    if (
      !Number.isSafeInteger(request.sizeBytes) ||
      request.sizeBytes < 1 ||
      request.sizeBytes > VIDEO_MAX_SIZE_BYTES
    )
      throw new MediaProcessingError('MEDIA_INVALID');
    this.busy = true;
    let directory: string | undefined;
    let monitor: NodeJS.Timeout | undefined;
    let monitorWork: Promise<void> | undefined;
    let resourceFailure = false;
    const controller = new AbortController();
    const cancel = (): void => controller.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    const timeout = setTimeout(() => {
      resourceFailure = true;
      controller.abort();
    }, this.config.timeoutMs);
    const attempted: string[] = [];
    try {
      await mkdir(this.config.temporaryDirectory, {
        recursive: true,
        mode: 0o700,
      });
      const available = await statfs(this.config.temporaryDirectory);
      const budget = Math.min(
        this.config.temporaryBudgetBytes,
        available.bavail * available.bsize,
      );
      const maxOutputBytes = Math.floor(
        (budget - request.sizeBytes - 2 * 1024 * 1024) / 2,
      );
      if (maxOutputBytes < 1024 * 1024)
        throw new MediaProcessingError('PROCESSING_RESOURCE_LIMIT');
      directory = await mkdtemp(
        join(
          this.config.temporaryDirectory,
          `job-${request.videoId}-${request.processingVersion}-`,
        ),
      );
      const workspace = directory;
      const checkBudget = async (): Promise<void> => {
        try {
          const entries = await readdir(workspace);
          let used = 0;
          for (const entry of entries)
            used += (await stat(join(workspace, entry))).size;
          const free = await statfs(workspace);
          if (used > budget || free.bavail * free.bsize < 1024 * 1024) {
            resourceFailure = true;
            controller.abort();
          }
        } catch {
          resourceFailure = true;
          controller.abort();
        }
      };
      monitor = setInterval(() => {
        if (!monitorWork) {
          monitorWork = checkBudget().finally(() => {
            monitorWork = undefined;
          });
        }
      }, 100);
      const input = join(directory, 'original');
      const bytes = await this.files.download(
        original,
        input,
        request.sizeBytes,
        controller.signal,
      );
      if (bytes !== request.sizeBytes)
        throw new MediaProcessingError('MEDIA_INVALID');
      const result = await this.pipeline.produce(
        input,
        directory,
        maxOutputBytes,
        controller.signal,
      );
      await checkBudget();
      controller.signal.throwIfAborted();
      attempted.push(playbackObjectKey);
      await this.files.upload(
        playbackObjectKey,
        result.playback,
        'video/mp4',
        controller.signal,
      );
      attempted.push(thumbnailObjectKey);
      await this.files.upload(
        thumbnailObjectKey,
        result.thumbnail,
        'image/jpeg',
        controller.signal,
      );
      controller.signal.throwIfAborted();
      return {
        durationSeconds: result.durationSeconds,
        metadata: result.metadata,
        playbackObjectKey,
        thumbnailObjectKey,
      };
    } catch (error) {
      // These keys belong only to this generation. Never remove the original.
      for (const key of attempted) await this.storage.remove(key);
      if (resourceFailure || error instanceof StorageTransferLimitError)
        throw new MediaProcessingError('PROCESSING_RESOURCE_LIMIT');
      if (error instanceof MediaProcessingError) throw error;
      throw new MediaProcessingError('PROCESSING_FAILED');
    } finally {
      clearTimeout(timeout);
      clearInterval(monitor);
      signal?.removeEventListener('abort', cancel);
      try {
        await monitorWork;
        // mkdtemp is the sole source of this path; no request path is accepted.
        if (directory) await rm(directory, { recursive: true, force: true });
      } finally {
        this.busy = false;
      }
    }
  }
}
