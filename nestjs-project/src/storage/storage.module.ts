import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import storageConfig from '../config/storage.config';
import { S3StorageAdapter } from './s3-storage.adapter';
import { STORAGE } from './storage.port';
import { STORAGE_FILES } from './storage-files.port';
import { S3StorageFilesAdapter } from './s3-storage-files.adapter';

@Module({
  imports: [ConfigModule.forFeature(storageConfig)],
  providers: [
    S3StorageAdapter,
    { provide: STORAGE, useExisting: S3StorageAdapter },
    S3StorageFilesAdapter,
    { provide: STORAGE_FILES, useExisting: S3StorageFilesAdapter },
  ],
  exports: [STORAGE, STORAGE_FILES],
})
export class StorageModule {}
