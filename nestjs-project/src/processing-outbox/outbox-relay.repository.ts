import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ProcessingOutbox } from './entities/processing-outbox.entity';
import { OUTBOX_RELAY } from './outbox-relay.constants';

@Injectable()
export class OutboxRelayRepository {
  constructor(private readonly dataSource: DataSource) {}

  async claim(): Promise<ProcessingOutbox | null> {
    return this.dataSource.transaction(async (manager) => {
      const event = await manager
        .getRepository(ProcessingOutbox)
        .createQueryBuilder('event')
        .where('event.publishedAt IS NULL')
        .andWhere('event.availableAt <= CURRENT_TIMESTAMP')
        .andWhere(
          '(event.leaseUntil IS NULL OR event.leaseUntil <= CURRENT_TIMESTAMP)',
        )
        .orderBy('event.availableAt', 'ASC')
        .addOrderBy('event.id', 'ASC')
        .take(1)
        .setLock('pessimistic_write')
        .setOnLocked('skip_locked')
        .getOne();
      if (!event) return null;
      const [{ now }] = await manager.query<{ now: Date }[]>(
        'SELECT clock_timestamp() AS now',
      );
      event.leaseUntil = new Date(now.getTime() + OUTBOX_RELAY.leaseMs);
      event.publishAttempts += 1;
      return manager.save(ProcessingOutbox, event);
    });
  }

  async acknowledge(event: ProcessingOutbox): Promise<boolean> {
    const result = await this.ownedClaim(event)
      .set({ publishedAt: () => 'CURRENT_TIMESTAMP', leaseUntil: null })
      .execute();
    return result.affected === 1;
  }

  async release(event: ProcessingOutbox): Promise<void> {
    await this.ownedClaim(event)
      .set({
        leaseUntil: null,
        availableAt: () =>
          `CURRENT_TIMESTAMP + INTERVAL '${OUTBOX_RELAY.retryMs} milliseconds'`,
      })
      .execute();
  }

  private ownedClaim(event: ProcessingOutbox) {
    return this.dataSource
      .createQueryBuilder()
      .update(ProcessingOutbox)
      .where('id = :id', { id: event.id })
      .andWhere('published_at IS NULL')
      .andWhere('publish_attempts = :attempt', {
        attempt: event.publishAttempts,
      })
      .andWhere('lease_until = :lease', { lease: event.leaseUntil });
  }
}
