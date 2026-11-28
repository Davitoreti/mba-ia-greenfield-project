import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { UploadSession } from './entities/upload-session.entity';
import { UploadSessionsRepository } from './upload-sessions.repository';
import { UploadSessionsService } from './upload-sessions.service';
import { VideosModule } from '../videos/videos.module';
import { StorageModule } from '../storage/storage.module';
import { StartUploadService } from './start-upload.service';
import { UploadsController } from './uploads.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([UploadSession]),
    VideosModule,
    StorageModule,
  ],
  controllers: [UploadsController],
  providers: [
    UploadSessionsRepository,
    UploadSessionsService,
    StartUploadService,
  ],
  exports: [UploadSessionsService],
})
export class UploadsModule {}
