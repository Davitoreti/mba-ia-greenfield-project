import { Inject, Injectable } from '@nestjs/common';
import { DataSource, type EntityManager, QueryFailedError } from 'typeorm';
import { ChannelOwnershipService } from '../channels/channel-ownership.service';
import type { Video } from './entities/video.entity';
import {
  PUBLIC_ID_ATTEMPTS,
  PUBLIC_ID_GENERATOR,
  type TechnicalStatus,
} from './video.types';
import {
  PublicIdExhaustedException,
  VideoNotFoundException,
  VideoStateConflictException,
} from './video.exceptions';
import { VideosRepository } from './videos.repository';

function isPublicIdCollision(error: unknown): boolean {
  if (!(error instanceof QueryFailedError)) return false;
  const driver = error.driverError as { code?: string; constraint?: string };
  return driver.code === '23505' && driver.constraint === 'UQ_videos_public_id';
}

@Injectable()
export class VideosService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly videos: VideosRepository,
    private readonly channels: ChannelOwnershipService,
    @Inject(PUBLIC_ID_GENERATOR)
    private readonly generatePublicId: () => string,
  ) {}

  async findById(id: string, manager?: EntityManager): Promise<Video | null> {
    return this.videos.findById(id, manager);
  }

  async findOwnedByPublicId(ownerId: string, publicId: string): Promise<Video> {
    const channel = await this.channels.findByOwnerId(ownerId);
    if (!channel) throw new VideoNotFoundException();
    const video = await this.videos.findByPublicIdAndChannel(
      publicId,
      channel.id,
    );
    if (!video) throw new VideoNotFoundException();
    return video;
  }

  async acceptOriginal(
    id: string,
    processingVersion: number,
    objectKey: string,
    sizeBytes: string,
    manager: EntityManager,
  ): Promise<void> {
    const changed = await this.videos.acceptOriginal(
      id,
      processingVersion,
      objectKey,
      sizeBytes,
      manager,
    );
    if (!changed) throw new VideoStateConflictException();
  }

  async createDraft(
    ownerId: string,
    filename: string,
    manager?: EntityManager,
  ): Promise<Video> {
    if (!manager)
      return this.dataSource.transaction((transaction) =>
        this.createDraft(ownerId, filename, transaction),
      );
    const channel = await this.channels.findByOwnerId(ownerId, manager);
    if (!channel) throw new VideoNotFoundException();
    const originalFilename =
      filename
        .replace(/\p{Cc}/gu, '')
        .split(/[\\/]/)
        .pop()
        ?.trim() || 'video';
    const title = originalFilename.slice(0, 255).trim() || 'video';
    for (let attempt = 0; attempt < PUBLIC_ID_ATTEMPTS; attempt++) {
      try {
        return await this.videos.insertDraft(
          channel.id,
          originalFilename,
          title,
          this.generatePublicId(),
          manager,
        );
      } catch (error) {
        if (!isPublicIdCollision(error)) throw error;
      }
    }
    throw new PublicIdExhaustedException();
  }

  async transition(
    id: string,
    processingVersion: number,
    from: TechnicalStatus,
    to: TechnicalStatus,
    manager?: EntityManager,
  ): Promise<void> {
    const allowed: Record<TechnicalStatus, readonly TechnicalStatus[]> = {
      uploading: ['processing'],
      processing: ['ready', 'error'],
      ready: [],
      error: [],
    };
    if (!allowed[from].includes(to)) throw new VideoStateConflictException();
    const changed = await this.videos.transition(
      id,
      processingVersion,
      from,
      to,
      manager ?? this.dataSource.manager,
    );
    if (!changed) throw new VideoStateConflictException();
  }
}
