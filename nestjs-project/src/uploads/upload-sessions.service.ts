import { Injectable } from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';
import type { UploadSession } from './entities/upload-session.entity';
import {
  IdempotencyConflictException,
  UploadSessionLimitException,
} from './upload-session.exceptions';
import {
  MAX_ACTIVE_UPLOAD_SESSIONS,
  UPLOAD_SESSION_LIFETIME_MS,
  type ReserveUploadSession,
} from './upload-session.types';
import { UploadSessionsRepository } from './upload-sessions.repository';

@Injectable()
export class UploadSessionsService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly sessions: UploadSessionsRepository,
  ) {}

  async findReserved(
    ownerId: string,
    key: string,
    fingerprint: string,
    manager: EntityManager,
  ): Promise<UploadSession | null> {
    await this.sessions.lockOwner(ownerId, manager);
    const existing = await this.sessions.findByIdempotencyKey(
      ownerId,
      key,
      manager,
    );
    if (existing && existing.requestFingerprint !== fingerprint)
      throw new IdempotencyConflictException();
    return existing;
  }

  async reserve(
    input: ReserveUploadSession,
    manager?: EntityManager,
  ): Promise<UploadSession> {
    if (!manager)
      return this.dataSource.transaction((transaction) =>
        this.reserve(input, transaction),
      );
    if (!manager.queryRunner?.isTransactionActive)
      throw new Error('Upload reservation requires an active transaction');
    await this.sessions.lockOwner(input.ownerId, manager);
    const existing = await this.sessions.findByIdempotencyKey(
      input.ownerId,
      input.idempotencyKey,
      manager,
    );
    if (existing) {
      if (existing.requestFingerprint !== input.requestFingerprint)
        throw new IdempotencyConflictException();
      return existing;
    }
    if (
      (await this.sessions.countActive(input.ownerId, manager)) >=
      MAX_ACTIVE_UPLOAD_SESSIONS
    )
      throw new UploadSessionLimitException();
    return this.sessions.insert(
      {
        ...input,
        expiresAt:
          input.expiresAt ?? new Date(Date.now() + UPLOAD_SESSION_LIFETIME_MS),
      },
      manager,
    );
  }
}
