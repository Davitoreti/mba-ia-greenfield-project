import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import videoDeliveryConfig from '../config/video-delivery.config';
import {
  STORAGE,
  type StorageAuthorization,
  type StoragePort,
} from '../storage/storage.port';
import { VideosService } from './videos.service';
import { VideoNotReadyException } from './video.exceptions';

export type VideoArtifact = 'original' | 'playback' | 'thumbnail';

@Injectable()
export class VideoDeliveryService {
  constructor(
    private readonly videos: VideosService,
    @Inject(STORAGE) private readonly storage: StoragePort,
    @Inject(videoDeliveryConfig.KEY)
    private readonly config: ConfigType<typeof videoDeliveryConfig>,
  ) {}

  async authorize(
    ownerId: string,
    publicId: string,
    artifact: VideoArtifact,
  ): Promise<StorageAuthorization> {
    const video = await this.videos.findOwnedByPublicId(ownerId, publicId);
    if (
      video.technicalStatus !== 'ready' ||
      !video.mediaMetadata ||
      !video.originalObjectKey ||
      !video.playbackObjectKey ||
      !video.thumbnailObjectKey ||
      !video.durationSeconds ||
      !video.sizeBytes
    )
      throw new VideoNotReadyException();
    const keys: Record<VideoArtifact, string> = {
      original: video.originalObjectKey,
      playback: video.playbackObjectKey,
      thumbnail: video.thumbnailObjectKey,
    };
    const key = keys[artifact];
    if (!(await this.storage.head(key))) throw new VideoNotReadyException();
    return this.storage.authorizeRead(
      key,
      this.config.ttlSeconds,
      artifact === 'original' ? video.originalFilename : undefined,
    );
  }
}
