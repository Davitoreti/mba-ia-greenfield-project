import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { STORAGE, type StoragePort } from '../storage/storage.port';
import { storageKey } from '../storage/storage-key';
import { Video } from './entities/video.entity';

@Injectable()
export class VideoArtifactReconcilerService {
  constructor(
    private readonly dataSource: DataSource,
    @Inject(STORAGE) private readonly storage: StoragePort,
  ) {}

  async whenIdle(id: string, work: () => Promise<void>): Promise<boolean> {
    const runner = this.dataSource.createQueryRunner();
    const key = `video-processing:${id}`;
    let locked = false;
    await runner.connect();
    try {
      const rows = (await runner.query(
        'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked',
        [key],
      )) as { locked: boolean }[];
      locked = rows[0].locked;
      if (!locked) return false;
      await work();
      return true;
    } finally {
      try {
        if (locked)
          await runner.query(
            'SELECT pg_advisory_unlock(hashtextextended($1, 0))',
            [key],
          );
      } finally {
        await runner.release();
      }
    }
  }

  async runOnce(): Promise<void> {
    const candidates = await this.dataSource.manager.find(Video, {
      where: { technicalStatus: 'error' },
      order: { updatedAt: 'ASC' },
      take: 20,
    });
    for (const candidate of candidates) {
      await this.whenIdle(candidate.id, async () => {
        const video = await this.dataSource.manager.findOneBy(Video, {
          id: candidate.id,
        });
        if (
          !video ||
          video.technicalStatus !== 'error' ||
          video.processingVersion !== candidate.processingVersion
        )
          return;
        // Deterministic generation keys survive a crash before metadata commit.
        // Retain original and every committed artifact reference.
        for (const category of ['playback', 'thumbnail'] as const) {
          const key = storageKey(
            video.channelId,
            video.id,
            category,
            video.processingVersion,
          );
          if (
            ![
              video.originalObjectKey,
              video.playbackObjectKey,
              video.thumbnailObjectKey,
            ].includes(key)
          )
            await this.storage.remove(key);
        }
        await this.dataSource.manager.update(
          Video,
          {
            id: video.id,
            technicalStatus: 'error',
            processingVersion: video.processingVersion,
          },
          { updatedAt: new Date() },
        );
      });
    }
  }
}
