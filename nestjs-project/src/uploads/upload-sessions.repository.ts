import { Injectable } from '@nestjs/common';
import { type EntityManager, In } from 'typeorm';
import { UploadSession } from './entities/upload-session.entity';
import {
  ACTIVE_UPLOAD_STATUSES,
  type ReserveUploadSession,
} from './upload-session.types';

@Injectable()
export class UploadSessionsRepository {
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
