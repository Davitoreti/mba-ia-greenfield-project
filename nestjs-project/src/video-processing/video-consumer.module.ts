import { Module } from '@nestjs/common';
import { QueuesModule } from '../queues/queues.module';
import { VideosModule } from '../videos/videos.module';
import { VideoProcessingModule } from './video-processing.module';
import { VideoProcessor } from './video-processor';
import { MediaReconcilerService } from './media-reconciler.service';
import { ConfigModule } from '@nestjs/config';
import processingConfig from '../config/processing.config';

@Module({
  imports: [
    ConfigModule.forFeature(processingConfig),
    QueuesModule,
    VideosModule,
    VideoProcessingModule,
  ],
  providers: [VideoProcessor, MediaReconcilerService],
  exports: [VideoProcessor],
})
export class VideoConsumerModule {}
