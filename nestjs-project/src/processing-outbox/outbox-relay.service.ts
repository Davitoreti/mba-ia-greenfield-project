import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type BeforeApplicationShutdown,
} from '@nestjs/common';
import { ProcessingQueueService } from '../processing-queue/processing-queue.service';
import { OutboxRelayRepository } from './outbox-relay.repository';
import { OUTBOX_RELAY } from './outbox-relay.constants';

@Injectable()
export class OutboxRelayService
  implements OnApplicationBootstrap, BeforeApplicationShutdown
{
  private readonly logger = new Logger(OutboxRelayService.name);
  private timer?: NodeJS.Timeout;
  private active?: Promise<number>;
  private stopping = false;

  constructor(
    private readonly events: OutboxRelayRepository,
    private readonly queue: ProcessingQueueService,
  ) {}

  runOnce(): Promise<number> {
    if (this.stopping) return Promise.resolve(0);
    if (this.active) return this.active;
    this.active = this.publishBatch().finally(() => {
      this.active = undefined;
    });
    return this.active;
  }

  private async publishBatch(): Promise<number> {
    let published = 0;
    for (
      let index = 0;
      index < OUTBOX_RELAY.batchSize && !this.stopping;
      index++
    ) {
      const event = await this.events.claim();
      if (!event) break;
      try {
        await this.queue.publish(event.payload);
        if (await this.events.acknowledge(event)) published++;
      } catch (error) {
        await this.events.release(event);
        throw error;
      }
    }
    return published;
  }

  onApplicationBootstrap(): void {
    this.schedule();
  }

  private schedule(): void {
    if (this.stopping) return;
    this.timer = setTimeout(() => void this.tick(), OUTBOX_RELAY.pollMs);
    this.timer.unref();
  }

  private async tick(): Promise<void> {
    try {
      await this.runOnce();
    } catch {
      // Background boundary: retain the durable intent and retry next tick.
      this.logger.warn('Outbox publication deferred; pending intent retained');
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
      this.logger.warn('Outbox shutdown retained pending intent for recovery');
    }
  }
}
