import { Module } from '@nestjs/common';
import { QueuesModule } from '../queues/queues.module';
import { VideosModule } from '../videos/videos.module';
import { VideoProcessingModule } from './video-processing.module';
import { VideoProcessor } from './video-processor';

@Module({
  imports: [QueuesModule, VideosModule, VideoProcessingModule],
  providers: [VideoProcessor],
  exports: [VideoProcessor],
})
export class VideoConsumerModule {}
