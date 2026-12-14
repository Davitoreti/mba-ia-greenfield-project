import { Injectable } from '@nestjs/common';
import { type EntityManager, In } from 'typeorm';
import { UploadSession } from './entities/upload-session.entity';
import {
  ACTIVE_UPLOAD_STATUSES,
  type ReserveUploadSession,
} from './upload-session.types';

@Injectable()
export class UploadSessionsRepository {
  async findForRecovery(
    id: string,
    manager: EntityManager,
  ): Promise<UploadSession | null> {
    return manager.findOneBy(UploadSession, { id });
  }

  async touchRecovery(id: string, manager: EntityManager): Promise<void> {
    await manager.update(
      UploadSession,
      { id, status: 'completing' },
      { updatedAt: new Date() },
    );
  }

  async claimCompletion(
    id: string,
    checksumValue: string,
    manager: EntityManager,
  ): Promise<void> {
    await manager.update(
      UploadSession,
      { id },
      { status: 'completing', checksumValue },
    );
  }

  async finishCompletion(id: string, manager: EntityManager): Promise<void> {
    await manager.update(
      UploadSession,
      { id },
      { status: 'completed', completedAt: new Date() },
    );
  }

  async rejectCompletion(
    id: string,
    checksumValue: string,
    manager: EntityManager,
  ): Promise<void> {
    await manager.update(
      UploadSession,
      { id, status: 'completing', checksumValue },
      { status: 'rejected' },
    );
  }

  async lockOwned(
    id: string,
    ownerId: string,
    manager: EntityManager,
  ): Promise<UploadSession | null> {
    return manager.findOne(UploadSession, {
      where: { id, ownerId },
      lock: { mode: 'pessimistic_write' },
    });
  }

  async markAborted(id: string, manager: EntityManager): Promise<void> {
    await manager.update(UploadSession, { id }, { status: 'aborted' });
  }

  async clearAbortedMultipart(
    id: string,
    manager: EntityManager,
  ): Promise<void> {
    await manager.update(
      UploadSession,
      { id, status: 'aborted' },
      { storageUploadId: null },
    );
  }

  async findOwned(
    id: string,
    ownerId: string,
    manager: EntityManager,
  ): Promise<UploadSession | null> {
    return manager.findOneBy(UploadSession, { id, ownerId });
  }

  async lockSession(
    id: string,
    manager: EntityManager,
  ): Promise<UploadSession> {
    return manager.findOneOrFail(UploadSession, {
      where: { id },
      lock: { mode: 'pessimistic_write' },
    });
  }

  async activate(
    id: string,
    storageUploadId: string,
    manager: EntityManager,
  ): Promise<void> {
    await manager.update(
      UploadSession,
      { id, status: 'initiating' },
      {
        storageUploadId,
        status: 'uploading',
      },
    );
  }
  async lockOwner(ownerId: string, manager: EntityManager): Promise<void> {
    // Transaction-scoped lock covers owners with zero sessions as well.
    // A hash collision only serializes unrelated owners; it cannot admit extras.
    await manager.query(
      'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
      [`upload-owner:${ownerId}`],
    );
  }

  async findByIdempotencyKey(
    ownerId: string,
    idempotencyKey: string,
    manager: EntityManager,
  ): Promise<UploadSession | null> {
    return manager.findOneBy(UploadSession, { ownerId, idempotencyKey });
  }

  async countActive(ownerId: string, manager: EntityManager): Promise<number> {
    return manager.countBy(UploadSession, {
      ownerId,
      status: In([...ACTIVE_UPLOAD_STATUSES]),
    });
  }

  async insert(
    input: ReserveUploadSession & { expiresAt: Date },
    manager: EntityManager,
  ): Promise<UploadSession> {
    return manager.save(
      UploadSession,
      manager.create(UploadSession, {
        ...input,
        status: 'initiating',
        checksumAlgorithm: 'SHA256',
      }),
    );
  }
}
