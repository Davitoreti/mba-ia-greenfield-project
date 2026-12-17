import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import {
  PROCESSING_REQUESTED,
  ProcessingOutbox,
} from './entities/processing-outbox.entity';
import { ProcessingOutboxRepository } from './processing-outbox.repository';

@Injectable()
export class ProcessingOutboxService {
  constructor(private readonly events: ProcessingOutboxRepository) {}

  async recordRequested(
    videoId: string,
    processingVersion: number,
    manager: EntityManager,
  ): Promise<ProcessingOutbox> {
    if (!manager.queryRunner?.isTransactionActive)
      throw new Error('Outbox writes require an active transaction');
    if (!Number.isSafeInteger(processingVersion) || processingVersion < 1)
      throw new Error('Invalid processing generation');
    const id = randomUUID();
    const event = manager.create(ProcessingOutbox, {
      id,
      videoId,
      processingVersion,
      eventType: PROCESSING_REQUESTED,
      payload: { eventId: id, videoId, processingVersion },
    });
    return this.events.insert(event, manager);
  }
}
