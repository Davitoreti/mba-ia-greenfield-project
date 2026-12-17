import { Injectable } from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';
import { Video } from './entities/video.entity';
import type { TechnicalStatus } from './video.types';

@Injectable()
export class VideosRepository {
  constructor(private readonly dataSource: DataSource) {}

  async acceptOriginal(
    id: string,
    processingVersion: number,
    objectKey: string,
    sizeBytes: string,
    manager: EntityManager,
  ): Promise<boolean> {
    const result = await manager.update(
      Video,
      { id, processingVersion, technicalStatus: 'uploading' },
      {
        technicalStatus: 'processing',
        originalObjectKey: objectKey,
        sizeBytes,
      },
    );
    return result.affected === 1;
  }

  async insertDraft(
    channelId: string,
    originalFilename: string,
    title: string,
    publicId: string,
    manager: EntityManager,
  ): Promise<Video> {
    // Nested transactions use SAVEPOINTs, keeping the caller's transaction usable
    // after a publicId collision. Never retry a failed SQL transaction directly.
    return manager.transaction(async (attempt) =>
      attempt.save(
        Video,
        attempt.create(Video, {
          channelId,
          originalFilename,
          title,
          publicId,
          editorialStatus: 'draft',
          technicalStatus: 'uploading',
          processingVersion: 1,
        }),
      ),
    );
  }

  async findById(
    id: string,
    manager: EntityManager = this.dataSource.manager,
  ): Promise<Video | null> {
    return manager.findOneBy(Video, { id });
  }

  async findByPublicIdAndChannel(
    publicId: string,
    channelId: string,
  ): Promise<Video | null> {
    return this.dataSource.manager.findOneBy(Video, { publicId, channelId });
  }

  async transition(
    id: string,
    processingVersion: number,
    from: TechnicalStatus,
    to: TechnicalStatus,
    manager: EntityManager,
  ): Promise<boolean> {
    const result = await manager.update(
      Video,
      { id, processingVersion, technicalStatus: from },
      { technicalStatus: to },
    );
    return result.affected === 1;
  }
}
