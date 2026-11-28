import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { UploadSession } from './entities/upload-session.entity';
import { UploadSessionsRepository } from './upload-sessions.repository';
import { UploadSessionsService } from './upload-sessions.service';

@Module({
  imports: [TypeOrmModule.forFeature([UploadSession])],
  providers: [UploadSessionsRepository, UploadSessionsService],
  exports: [UploadSessionsService],
})
export class UploadsModule {}
