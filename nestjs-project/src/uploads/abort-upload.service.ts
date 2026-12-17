import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { STORAGE, type StoragePort } from '../storage/storage.port';
import { StorageError } from '../storage/storage.errors';
import { StorageUnavailableException } from './start-upload.exceptions';
import {
  UploadSessionNotFoundException,
  UploadStateConflictException,
} from './upload-session.exceptions';
import { UploadSessionsRepository } from './upload-sessions.repository';

@Injectable()
export class AbortUploadService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly sessions: UploadSessionsRepository,
    @Inject(STORAGE) private readonly storage: StoragePort,
  ) {}

  async abort(ownerId: string, sessionId: string): Promise<void> {
    const session = await this.dataSource.transaction(async (manager) => {
      const locked = await this.sessions.lockOwned(sessionId, ownerId, manager);
      if (!locked) throw new UploadSessionNotFoundException();
      // Claiming completion wins the race, even before the external completion.
      if (locked.status === 'completing' || locked.status === 'completed')
        throw new UploadStateConflictException();
      if (locked.status !== 'aborted')
        await this.sessions.markAborted(locked.id, manager);
      return locked;
    });

    try {
      // aborted + objectKey is durable intent, including an initiating session
      // whose multipart was created but whose identifier never committed.
      const uploadId =
        session.storageUploadId ??
        (await this.storage.findMultipart(session.objectKey));
      if (uploadId) await this.storage.abort(session.objectKey, uploadId);
    } catch (error) {
      if (error instanceof StorageError)
        throw new StorageUnavailableException();
      throw error;
    }
    // A crash before this write is safe: provider abort is idempotent.
    await this.sessions.clearAbortedMultipart(
      session.id,
      this.dataSource.manager,
    );
  }
}
