import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ProcessingOutboxService } from '../processing-outbox/processing-outbox.service';
import { StorageError } from '../storage/storage.errors';
import {
  STORAGE,
  type StoragePort,
  type StoredPart,
  type ObjectMetadata,
} from '../storage/storage.port';
import { VideosService } from '../videos/videos.service';
import { VIDEO_MAX_SIZE_BYTES } from '../videos/video.types';
import type { CompleteUploadDto } from './dto/complete-upload.dto';
import type { CompleteUploadResponseDto } from './dto/complete-upload-response.dto';
import type { UploadSession } from './entities/upload-session.entity';
import { UploadSessionsRepository } from './upload-sessions.repository';
import {
  StorageUnavailableException,
  UploadSessionExpiredException,
  VideoTooLargeException,
} from './start-upload.exceptions';
import {
  UploadIntegrityMismatchException,
  UploadPartsInvalidException,
  UploadSessionNotFoundException,
  UploadStateConflictException,
} from './upload-session.exceptions';

const MIN_PART_BYTES = 5 * 1024 * 1024;

@Injectable()
export class CompleteUploadService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly sessions: UploadSessionsRepository,
    private readonly videos: VideosService,
    private readonly outbox: ProcessingOutboxService,
    @Inject(STORAGE) private readonly storage: StoragePort,
  ) {}

  async complete(
    ownerId: string,
    sessionId: string,
    input: CompleteUploadDto,
  ): Promise<CompleteUploadResponseDto> {
    const parts = [...input.parts].sort((a, b) => a.partNumber - b.partNumber);
    if (
      !parts.length ||
      parts.length > 10000 ||
      parts.some(
        (part, index) =>
          part.partNumber !== index + 1 ||
          !part.etag ||
          !/^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/.test(part.checksumSHA256),
      )
    )
      throw new UploadPartsInvalidException();
    const checksum = `${createHash('sha256')
      .update(
        Buffer.concat(
          parts.map((part) => Buffer.from(part.checksumSHA256, 'base64')),
        ),
      )
      .digest('base64')}-${parts.length}`;
    if (checksum !== input.checksumSHA256)
      throw new UploadPartsInvalidException();

    const session = await this.sessions.findOwned(
      sessionId,
      ownerId,
      this.dataSource.manager,
    );
    if (!session) throw new UploadSessionNotFoundException();
    this.checkState(session, checksum);
    if (session.status === 'completed') return this.response(session);

    try {
      // No SQL transaction spans provider I/O. Validate every provider page,
      // then claim with the same row lock used by abort and part authorization.
      let metadata = await this.storage.head(session.objectKey);
      if (!metadata) {
        if (!session.storageUploadId) throw new UploadStateConflictException();
        try {
          await this.validateParts(session, parts);
        } catch (error) {
          // Another identical request may have completed while ListParts ran.
          if (
            !(
              error instanceof StorageError && error.code === 'UPLOAD_NOT_FOUND'
            )
          )
            throw error;
          metadata = await this.storage.head(session.objectKey);
          if (!metadata) throw error;
        }
      }
      const claimed = await this.dataSource.transaction(async (manager) => {
        const locked = await this.sessions.lockOwned(
          sessionId,
          ownerId,
          manager,
        );
        if (!locked) throw new UploadSessionNotFoundException();
        this.checkState(locked, checksum);
        if (locked.status === 'uploading')
          await this.sessions.claimCompletion(locked.id, checksum, manager);
        return locked;
      });
      if (claimed.status === 'completed') return this.response(claimed);

      try {
        if (!metadata) {
          try {
            metadata = await this.storage.complete(
              session.objectKey,
              session.storageUploadId!,
              parts,
              checksum,
            );
          } catch (error) {
            // Completion can succeed remotely even if its response is lost.
            if (
              !(
                error instanceof StorageError &&
                (error.code === 'UPLOAD_NOT_FOUND' ||
                  error.code === 'STORAGE_UNAVAILABLE')
              )
            )
              throw error;
            metadata = await this.storage.head(session.objectKey);
            if (!metadata) throw error;
          }
        }
        this.verifyObject(session, metadata, checksum);
      } catch (error) {
        if (
          error instanceof VideoTooLargeException ||
          error instanceof UploadIntegrityMismatchException ||
          (error instanceof StorageError &&
            error.code === 'UPLOAD_INTEGRITY_MISMATCH')
        ) {
          // rejected + objectKey/uploadId is durable cleanup intent for SI-03.7.
          await this.sessions.rejectCompletion(
            session.id,
            checksum,
            this.dataSource.manager,
          );
          if (error instanceof StorageError)
            throw new UploadIntegrityMismatchException();
        }
        throw error;
      }

      return await this.acceptStored(sessionId, ownerId, checksum, metadata);
    } catch (error) {
      if (error instanceof StorageError) {
        if (error.code === 'UPLOAD_PARTS_INVALID')
          throw new UploadPartsInvalidException();
        if (error.code === 'UPLOAD_INTEGRITY_MISMATCH')
          throw new UploadIntegrityMismatchException();
        throw new StorageUnavailableException();
      }
      throw error;
    }
  }

  async recoverStored(sessionId: string): Promise<boolean> {
    const session = await this.sessions.findForRecovery(
      sessionId,
      this.dataSource.manager,
    );
    if (!session || session.status !== 'completing' || !session.checksumValue)
      return false;
    const metadata = await this.storage.head(session.objectKey);
    if (!metadata) {
      // No persisted parts manifest exists. Retain the completion claim for a
      // client retry rather than deleting an object still being completed.
      await this.sessions.touchRecovery(session.id, this.dataSource.manager);
      return false;
    }
    try {
      this.verifyObject(session, metadata, session.checksumValue);
    } catch (error) {
      if (
        !(
          error instanceof VideoTooLargeException ||
          error instanceof UploadIntegrityMismatchException
        )
      )
        throw error;
      await this.sessions.rejectCompletion(
        session.id,
        session.checksumValue,
        this.dataSource.manager,
      );
      return true;
    }
    await this.acceptStored(
      session.id,
      session.ownerId,
      session.checksumValue,
      metadata,
    );
    return true;
  }

  private async acceptStored(
    sessionId: string,
    ownerId: string,
    checksum: string,
    metadata: ObjectMetadata,
  ): Promise<CompleteUploadResponseDto> {
    return this.dataSource.transaction(async (manager) => {
      const locked = await this.sessions.lockOwned(sessionId, ownerId, manager);
      if (!locked) throw new UploadSessionNotFoundException();
      if (locked.status === 'completed') return this.response(locked, manager);
      if (locked.status !== 'completing' || locked.checksumValue !== checksum)
        throw new UploadStateConflictException();
      const video = await this.videos.findById(locked.videoId, manager);
      if (!video) throw new UploadStateConflictException();
      await this.videos.acceptOriginal(
        video.id,
        video.processingVersion,
        locked.objectKey,
        String(metadata.sizeBytes),
        manager,
      );
      await this.outbox.recordRequested(
        video.id,
        video.processingVersion,
        manager,
      );
      await this.sessions.finishCompletion(locked.id, manager);
      return {
        videoId: video.id,
        publicId: video.publicId,
        status: 'processing',
      };
    });
  }

  private checkState(session: UploadSession, checksum: string): void {
    if (session.status === 'expired') throw new UploadSessionExpiredException();
    if (!['uploading', 'completing', 'completed'].includes(session.status))
      throw new UploadStateConflictException();
    if (
      session.status === 'uploading' &&
      session.expiresAt.getTime() <= Date.now()
    )
      throw new UploadSessionExpiredException();
    if (session.status !== 'uploading' && session.checksumValue !== checksum)
      throw new UploadStateConflictException();
  }

  private async response(
    session: UploadSession,
    manager = this.dataSource.manager,
  ): Promise<CompleteUploadResponseDto> {
    const video = await this.videos.findById(session.videoId, manager);
    if (!video || video.technicalStatus === 'uploading')
      throw new UploadStateConflictException();
    return {
      videoId: video.id,
      publicId: video.publicId,
      status: video.technicalStatus,
    };
  }

  private async validateParts(
    session: UploadSession,
    parts: CompleteUploadDto['parts'],
  ): Promise<void> {
    const received: StoredPart[] = [];
    let marker: number | undefined;
    do {
      const page = await this.storage.listParts(
        session.objectKey,
        session.storageUploadId!,
        marker,
      );
      received.push(...page.parts);
      if (
        page.nextPartNumberMarker !== undefined &&
        page.nextPartNumberMarker <= (marker ?? 0)
      )
        throw new StorageError('STORAGE_UNAVAILABLE');
      marker = page.nextPartNumberMarker;
    } while (marker !== undefined && received.length <= 10000);
    if (
      received.length !== parts.length ||
      received.some(
        (part, index) =>
          part.partNumber !== parts[index].partNumber ||
          part.etag !== parts[index].etag ||
          part.checksumSHA256 !== parts[index].checksumSHA256 ||
          !Number.isSafeInteger(part.sizeBytes) ||
          part.sizeBytes < 1 ||
          (index < received.length - 1 && part.sizeBytes < MIN_PART_BYTES),
      )
    )
      throw new UploadPartsInvalidException();
  }

  private verifyObject(
    session: UploadSession,
    metadata: ObjectMetadata,
    checksum: string,
  ): void {
    if (metadata.sizeBytes > VIDEO_MAX_SIZE_BYTES)
      throw new VideoTooLargeException();
    if (
      !Number.isSafeInteger(metadata.sizeBytes) ||
      metadata.sizeBytes !== Number(session.declaredSizeBytes) ||
      metadata.checksumType !== 'COMPOSITE' ||
      metadata.checksumSHA256 !== checksum
    )
      throw new UploadIntegrityMismatchException();
  }
}
