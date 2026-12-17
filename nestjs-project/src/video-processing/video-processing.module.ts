import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import processingConfig from '../config/processing.config';
import { StorageModule } from '../storage/storage.module';
import { MediaExecutor, mediaSpawnProvider } from './media-executor';
import { MediaPipelineService } from './media-pipeline.service';
import { MediaArtifactsService } from './media-artifacts.service';

@Module({
  imports: [ConfigModule.forFeature(processingConfig), StorageModule],
  providers: [
    mediaSpawnProvider,
    MediaExecutor,
    MediaPipelineService,
    MediaArtifactsService,
  ],
  exports: [MediaArtifactsService],
})
export class VideoProcessingModule {}
