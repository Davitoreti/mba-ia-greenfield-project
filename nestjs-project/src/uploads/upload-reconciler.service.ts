import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type BeforeApplicationShutdown,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { STORAGE, type StoragePort } from '../storage/storage.port';
import { UploadSession } from './entities/upload-session.entity';
import { UploadSessionsRepository } from './upload-sessions.repository';
import { CompleteUploadService } from './complete-upload.service';

export const UPLOAD_RECONCILIATION = { pollMs: 60_000, batchSize: 20 } as const;

@Injectable()
export class UploadReconcilerService
  implements OnApplicationBootstrap, BeforeApplicationShutdown
{
  private readonly logger = new Logger(UploadReconcilerService.name);
  private timer?: NodeJS.Timeout;
  private active?: Promise<number>;
  private stopping = false;

  constructor(
    private readonly dataSource: DataSource,
    private readonly sessions: UploadSessionsRepository,
    private readonly completion: CompleteUploadService,
    @Inject(STORAGE) private readonly storage: StoragePort,
  ) {}

  runOnce(now = new Date()): Promise<number> {
    if (this.stopping) return Promise.resolve(0);
    if (this.active) return this.active;
    this.active = this.reconcile(now).finally(() => {
      this.active = undefined;
    });
    return this.active;
  }

  private async reconcile(now: Date): Promise<number> {
    const candidates = await this.dataSource.manager
      .getRepository(UploadSession)
      .createQueryBuilder('session')
      .where('session.status != :completed', { completed: 'completed' })
      .andWhere('(session.status != :uploading OR session.expiresAt <= :now)', {
        uploading: 'uploading',
        now,
      })
      .orderBy('session.updatedAt', 'ASC')
      .addOrderBy('session.id', 'ASC')
      .take(UPLOAD_RECONCILIATION.batchSize)
      .getMany();
    let reconciled = 0;
    for (const candidate of candidates) {
      if (this.stopping) break;
      if (candidate.status === 'completing') {
        if (await this.completion.recoverStored(candidate.id)) reconciled++;
        continue;
      }
      if (
        ['initiating', 'uploading'].includes(candidate.status) &&
        candidate.expiresAt.getTime() <= now.getTime()
      ) {
        // Release the reservation even when storage is offline. The committed
        // terminal status remains cleanup intent if the next transaction fails.
        await this.dataSource.transaction(async (manager) => {
          const session = await this.sessions.lockSession(
            candidate.id,
            manager,
          );
          if (
            ['initiating', 'uploading'].includes(session.status) &&
            session.expiresAt.getTime() <= now.getTime()
          ) {
            session.status = 'expired';
            await manager.update(
              UploadSession,
              { id: session.id },
              { status: 'expired' },
            );
          }
        });
      }
      await this.dataSource.transaction(async (manager) => {
        const session = await this.sessions.lockSession(candidate.id, manager);
        // Completion claims are authoritative. Never delete a completing key.
        if (session.status === 'completed' || session.status === 'completing')
          return;
        if (session.status === 'initiating') {
          // Adopt only: content type is not persisted, so do not invent a new
          // initiation. An ordinary client retry can create the missing upload.
          const uploadId = await this.storage.findMultipart(session.objectKey);
          if (uploadId)
            await this.sessions.activate(session.id, uploadId, manager);
        } else if (
          ['expired', 'aborted', 'rejected'].includes(session.status)
        ) {
          const uploadId =
            session.storageUploadId ??
            (await this.storage.findMultipart(session.objectKey));
          if (uploadId) await this.storage.abort(session.objectKey, uploadId);
          await this.storage.remove(session.objectKey);
          await manager.update(
            UploadSession,
            { id: session.id },
            {
              storageUploadId: null,
            },
          );
        }
        // Persist last visit for fair batches, including retained terminal rows.
        await manager.update(
          UploadSession,
          { id: session.id },
          { updatedAt: now },
        );
        reconciled++;
      });
    }
    return reconciled;
  }

  onApplicationBootstrap(): void {
    this.schedule();
  }

  private schedule(): void {
    if (this.stopping) return;
    this.timer = setTimeout(
      () => void this.tick(),
      UPLOAD_RECONCILIATION.pollMs,
    );
    this.timer.unref();
  }

  private async tick(): Promise<void> {
    try {
      await this.runOnce();
    } catch {
      this.logger.warn(
        'Upload reconciliation deferred; durable state retained',
      );
    } finally {
      this.schedule();
    }
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.stopping = true;
    clearTimeout(this.timer);
    try {
      await this.active;
    } catch {
      this.logger.warn(
        'Upload reconciliation shutdown retained pending cleanup',
      );
    }
  }
}
