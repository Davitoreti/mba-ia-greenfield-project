import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { ProcessingOutbox } from './entities/processing-outbox.entity';

@Injectable()
export class ProcessingOutboxRepository {
  async insert(
    event: ProcessingOutbox,
    manager: EntityManager,
  ): Promise<ProcessingOutbox> {
    return manager.save(ProcessingOutbox, event);
  }
}
