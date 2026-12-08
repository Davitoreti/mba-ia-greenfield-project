import { randomBytes } from 'node:crypto';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ChannelsModule } from '../channels/channels.module';
import { Video } from './entities/video.entity';
import { PUBLIC_ID_GENERATOR } from './video.types';
import { VideosRepository } from './videos.repository';
import { VideosService } from './videos.service';
import { VideoProcessingStateService } from './video-processing-state.service';

@Module({
  imports: [TypeOrmModule.forFeature([Video]), ChannelsModule],
  providers: [
    VideosRepository,
    VideosService,
    VideoProcessingStateService,
    {
      provide: PUBLIC_ID_GENERATOR,
      useValue: () => randomBytes(9).toString('base64url'),
    },
  ],
  exports: [VideosService, VideoProcessingStateService],
})
export class VideosModule {}
