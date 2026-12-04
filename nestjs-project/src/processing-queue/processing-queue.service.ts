import {
  Injectable,
  Logger,
  type BeforeApplicationShutdown,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import {
  PROCESSING_REQUESTED,
  type ProcessingRequestedPayload,
} from '../processing-outbox/entities/processing-outbox.entity';
import { VIDEO_PROCESSING_QUEUE } from '../queues/queues.constants';

@Injectable()
export class ProcessingQueueService implements BeforeApplicationShutdown {
  private readonly pending = new Set<Promise<unknown>>();
  private stopping = false;
  private readonly logger = new Logger(ProcessingQueueService.name);
  private readonly onError = (): void => {
    this.logger.warn('Processing queue connection unavailable');
  };

  constructor(
    @InjectQueue(VIDEO_PROCESSING_QUEUE)
    private readonly queue: Queue<ProcessingRequestedPayload>,
  ) {
    this.queue.on('error', this.onError);
  }

  async publish(payload: ProcessingRequestedPayload): Promise<void> {
    if (this.stopping) throw new Error('Processing queue is shutting down');
    const operation = this.queue.add(PROCESSING_REQUESTED, payload, {
      jobId: payload.eventId,
      attempts: 3,
      backoff: { type: 'exponential', delay: 1000 },
      removeOnComplete: false,
      removeOnFail: false,
    });
    this.pending.add(operation);
    try {
      await operation;
    } finally {
      this.pending.delete(operation);
    }
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.stopping = true;
    await Promise.allSettled([...this.pending]);
    // Let an in-progress connection attempt finish and stop at its next failure.
    // Disconnecting an already closed socket can leave ioredis reconnecting,
    // causing BullMQ's subsequent QUIT to remain in the offline queue.
    const client = await this.queue.client;
    client.options.retryStrategy = () => null;
    await this.queue.close();
  }
}
