import { Injectable } from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';
import { Video } from './entities/video.entity';
import type { MediaMetadata, ProcessingError } from './video.types';

export interface ProcessedVideo {
  durationSeconds: number;
  metadata: MediaMetadata;
  playbackObjectKey: string;
  thumbnailObjectKey: string;
}

export interface ProcessingVideo {
  video: Video;
  signal: AbortSignal;
  ready(this: void, result: ProcessedVideo): Promise<void>;
  fail(this: void, error: ProcessingError): Promise<void>;
}

@Injectable()
export class VideoProcessingStateService {
  constructor(private readonly dataSource: DataSource) {}

  async exclusively(
    id: string,
    version: number,
    work: (state: ProcessingVideo) => Promise<void>,
  ): Promise<boolean> {
    const runner = this.dataSource.createQueryRunner();
    const controller = new AbortController();
    const disconnected = (): void => controller.abort();
    let locked = false;
    const key = `video-processing:${id}`;
    const client = (await runner.connect()) as {
      on(event: 'error', listener: () => void): void;
      removeListener(event: 'error', listener: () => void): void;
    };
    client.on('error', disconnected);
    try {
      // Session lock, deliberately no SQL transaction around storage or FFmpeg.
      const rows = (await runner.query(
        'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked',
        [key],
      )) as { locked: boolean }[];
      locked = rows[0].locked;
      if (!locked) return false;
      const video = await runner.manager.findOneBy(Video, { id });
      if (
        !video ||
        video.processingVersion !== version ||
        video.technicalStatus !== 'processing'
      )
        return true;
      const finish = async (
        values: Parameters<EntityManager['update']>[2],
      ): Promise<void> => {
        controller.signal.throwIfAborted();
        const result = await runner.manager.update(
          Video,
          { id, processingVersion: version, technicalStatus: 'processing' },
          values,
        );
        if (result.affected !== 1)
          throw new Error('Video processing state changed');
      };
      await work({
        video,
        signal: controller.signal,
        ready: async (result) =>
          finish({
            technicalStatus: 'ready',
            durationSeconds: result.durationSeconds,
            mediaMetadata: result.metadata,
            playbackObjectKey: result.playbackObjectKey,
            thumbnailObjectKey: result.thumbnailObjectKey,
            processingError: null,
          }),
        fail: async (error) =>
          finish({ technicalStatus: 'error', processingError: error }),
      });
      return true;
    } finally {
      try {
        if (locked && !runner.isReleased)
          await runner.query(
            'SELECT pg_advisory_unlock(hashtextextended($1, 0))',
            [key],
          );
      } finally {
        client.removeListener('error', disconnected);
        if (!runner.isReleased) await runner.release();
      }
    }
  }
}
