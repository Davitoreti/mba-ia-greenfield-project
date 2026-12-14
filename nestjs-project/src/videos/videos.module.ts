import { randomBytes } from 'node:crypto';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import videoDeliveryConfig from '../config/video-delivery.config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ChannelsModule } from '../channels/channels.module';
import { Video } from './entities/video.entity';
import { PUBLIC_ID_GENERATOR } from './video.types';
import { VideosRepository } from './videos.repository';
import { VideosService } from './videos.service';
import { VideoProcessingStateService } from './video-processing-state.service';
import { StorageModule } from '../storage/storage.module';
import { VideoStatusService } from './video-status.service';
import { VideoDeliveryService } from './video-delivery.service';
import { VideoArtifactReconcilerService } from './video-artifact-reconciler.service';

@Module({
  imports: [
    ConfigModule.forFeature(videoDeliveryConfig),
    TypeOrmModule.forFeature([Video]),
    ChannelsModule,
    StorageModule,
  ],
  providers: [
    VideosRepository,
    VideosService,
    VideoProcessingStateService,
    VideoStatusService,
    VideoDeliveryService,
    VideoArtifactReconcilerService,
    {
      provide: PUBLIC_ID_GENERATOR,
      useValue: () => randomBytes(9).toString('base64url'),
    },
  ],
  exports: [
    VideoArtifactReconcilerService,
    VideosService,
    VideoProcessingStateService,
    VideoStatusService,
    VideoDeliveryService,
  ],
})
export class VideosModule {}
