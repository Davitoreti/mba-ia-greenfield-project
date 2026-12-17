import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { UploadSession } from './entities/upload-session.entity';
import { UploadSessionsRepository } from './upload-sessions.repository';
import { UploadSessionsService } from './upload-sessions.service';
import { VideosModule } from '../videos/videos.module';
import { StorageModule } from '../storage/storage.module';
import { StartUploadService } from './start-upload.service';
import { UploadsController } from './uploads.controller';
import { GetUploadService } from './get-upload.service';
import { AuthorizePartsService } from './authorize-parts.service';
import { AbortUploadService } from './abort-upload.service';
import { CompleteUploadService } from './complete-upload.service';
import { ProcessingOutboxModule } from '../processing-outbox/processing-outbox.module';
import { UploadReconcilerService } from './upload-reconciler.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([UploadSession]),
    VideosModule,
    StorageModule,
    ProcessingOutboxModule,
  ],
  controllers: [UploadsController],
  providers: [
    UploadSessionsRepository,
    UploadSessionsService,
    StartUploadService,
    GetUploadService,
    AuthorizePartsService,
    AbortUploadService,
    CompleteUploadService,
    UploadReconcilerService,
  ],
  exports: [UploadSessionsService],
})
export class UploadsModule {}
