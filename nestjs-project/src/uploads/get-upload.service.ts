import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { STORAGE, type StoragePort } from '../storage/storage.port';
import { StorageError } from '../storage/storage.errors';
import { VideosService } from '../videos/videos.service';
import type { GetUploadResponseDto } from './dto/get-upload-response.dto';
import {
  StorageUnavailableException,
  UploadSessionExpiredException,
} from './start-upload.exceptions';
import { UploadSessionNotFoundException } from './upload-session.exceptions';
import { UploadSessionsRepository } from './upload-sessions.repository';

@Injectable()
export class GetUploadService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly sessions: UploadSessionsRepository,
    private readonly videos: VideosService,
    @Inject(STORAGE) private readonly storage: StoragePort,
  ) {}

  async get(
    ownerId: string,
    uploadSessionId: string,
    partNumberMarker?: number,
  ): Promise<GetUploadResponseDto> {
    const session = await this.sessions.findOwned(
      uploadSessionId,
      ownerId,
      this.dataSource.manager,
    );
    if (!session) throw new UploadSessionNotFoundException();
    if (
      session.expiresAt.getTime() <= Date.now() ||
      session.status === 'expired'
    )
      throw new UploadSessionExpiredException();
    const video = await this.videos.findById(session.videoId);
    if (!video) throw new UploadSessionNotFoundException();
    let page: Awaited<ReturnType<StoragePort['listParts']>> = { parts: [] };
    if (
      session.storageUploadId &&
      (session.status === 'uploading' || session.status === 'completing')
    ) {
      try {
        page = await this.storage.listParts(
          session.objectKey,
          session.storageUploadId,
          partNumberMarker,
        );
      } catch (error) {
        if (error instanceof StorageError)
          throw new StorageUnavailableException();
        throw error;
      }
    }
    return {
      videoId: video.id,
      publicId: video.publicId,
      uploadSessionId: session.id,
      status: session.status,
      expiresAt: session.expiresAt,
      parts: page.parts,
      nextPartNumberMarker: page.nextPartNumberMarker ?? null,
    };
  }
}
