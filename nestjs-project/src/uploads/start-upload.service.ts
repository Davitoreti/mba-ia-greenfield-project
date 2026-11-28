import { Inject, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { DataSource } from 'typeorm';
import { STORAGE, type StoragePort } from '../storage/storage.port';
import { StorageError } from '../storage/storage.errors';
import { VideosService } from '../videos/videos.service';
import { VideoNotFoundException } from '../videos/video.exceptions';
import { UploadSessionsService } from './upload-sessions.service';
import { UploadSessionsRepository } from './upload-sessions.repository';
import type { StartUploadDto } from './dto/start-upload.dto';
import type { UploadSessionResponseDto } from './dto/upload-session-response.dto';
import {
  InvalidUploadRequestException,
  StorageUnavailableException,
  UploadSessionExpiredException,
  VideoTooLargeException,
} from './start-upload.exceptions';

@Injectable()
export class StartUploadService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly videos: VideosService,
    private readonly sessions: UploadSessionsService,
    private readonly repository: UploadSessionsRepository,
    @Inject(STORAGE) private readonly storage: StoragePort,
  ) {}

  async start(
    ownerId: string,
    key: string | undefined,
    input: StartUploadDto,
  ): Promise<{ created: boolean; response: UploadSessionResponseDto }> {
    if (!key || !key.trim() || key.length > 128)
      throw new InvalidUploadRequestException();
    if (input.sizeBytes > 10_000_000_000) throw new VideoTooLargeException();
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify([
          input.originalFilename,
          input.sizeBytes,
          input.contentType,
        ]),
      )
      .digest('hex');
    const reservation = await this.dataSource.transaction(async (manager) => {
      const existing = await this.sessions.findReserved(
        ownerId,
        key,
        fingerprint,
        manager,
      );
      if (existing) return { session: existing, created: false };
      const video = await this.videos.createDraft(
        ownerId,
        input.originalFilename,
        manager,
      );
      const session = await this.sessions.reserve(
        {
          videoId: video.id,
          ownerId,
          idempotencyKey: key,
          requestFingerprint: fingerprint,
          objectKey: `videos/${video.id}/original`,
          declaredSizeBytes: String(input.sizeBytes),
        },
        manager,
      );
      return { session, created: true };
    });
    // The durable reservation survives provider failure or process termination.
    // Row locking serializes concurrent retries, including across API instances.
    const session = await this.dataSource.transaction(async (manager) => {
      const locked = await this.repository.lockSession(
        reservation.session.id,
        manager,
      );
      if (locked.status !== 'initiating') return locked;
      if (locked.expiresAt.getTime() <= Date.now())
        throw new UploadSessionExpiredException();
      try {
        const uploadId =
          (await this.storage.findMultipart(locked.objectKey)) ??
          (await this.storage.initiate(locked.objectKey, input.contentType));
        // If this write/commit fails, keep the multipart discoverable by key.
        // Retrying adopts it instead of allocating a second upload.
        await this.repository.activate(locked.id, uploadId, manager);
        locked.storageUploadId = uploadId;
        locked.status = 'uploading';
        return locked;
      } catch (error) {
        if (error instanceof StorageError)
          throw new StorageUnavailableException();
        throw error;
      }
    });
    const video = await this.videos.findById(session.videoId);
    if (!video) throw new VideoNotFoundException();
    return {
      created: reservation.created,
      response: {
        videoId: video.id,
        publicId: video.publicId,
        uploadSessionId: session.id,
        status: session.status,
        expiresAt: session.expiresAt,
      },
    };
  }
}
