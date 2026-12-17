import { EventEmitter } from 'node:events';
import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import {
  getQueueToken,
  getSharedConfigToken,
  type BullRootModuleOptions,
} from '@nestjs/bullmq';
import { ProcessingQueueModule } from './processing-queue.module';
import { ProcessingQueueService } from './processing-queue.service';
import queueConfig from '../config/queue.config';
import { VIDEO_PROCESSING_QUEUE } from '../queues/queues.constants';
import { PROCESSING_REQUESTED } from '../processing-outbox/entities/processing-outbox.entity';

describe('ProcessingQueueModule', () => {
  it('drains an in-flight enqueue and rejects new publications before closing', async () => {
    const close = jest.fn();
    const client = {
      options: { retryStrategy: (attempt: number): number | null => attempt },
    };
    let confirm!: () => void;
    const queue = Object.assign(new EventEmitter(), {
      add: jest.fn(
        () =>
          new Promise<void>((resolve) => {
            confirm = resolve;
          }),
      ),
      close,
      client: Promise.resolve(client),
    });
    const module = await Test.createTestingModule({
      providers: [
        ProcessingQueueService,
        { provide: getQueueToken(VIDEO_PROCESSING_QUEUE), useValue: queue },
      ],
    }).compile();
    try {
      const publisher = module.get(ProcessingQueueService);
      const payload = {
        eventId: 'event',
        videoId: 'video',
        processingVersion: 1,
      };
      const publication = publisher.publish(payload);
      const shutdown = publisher.beforeApplicationShutdown();
      expect(queue.close).not.toHaveBeenCalled();
      await expect(publisher.publish(payload)).rejects.toThrow('shutting down');
      confirm();
      await publication;
      await shutdown;
      expect(client.options.retryStrategy(1)).toBeNull();
      expect(queue.close).toHaveBeenCalledTimes(1);
    } finally {
      await module.close();
    }
  });

  it('resolves the publisher with domain config, bounded producer retries and no consumer', async () => {
    const close = jest.fn();
    const queue = Object.assign(new EventEmitter(), {
      add: jest.fn(),
      close,
      client: Promise.resolve({ options: {} }),
    });
    const config = {
      host: 'redis',
      port: 6379,
      db: 7,
      prefix: 'unit-queue',
      password: undefined,
    };
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        ProcessingQueueModule,
      ],
    })
      .overrideProvider(queueConfig.KEY)
      .useValue(config)
      .overrideProvider(getQueueToken(VIDEO_PROCESSING_QUEUE))
      .useValue(queue)
      .compile();
    try {
      const options = module.get<BullRootModuleOptions>(getSharedConfigToken());
      expect(options).toMatchObject({
        prefix: config.prefix,
        connection: {
          host: config.host,
          port: config.port,
          db: config.db,
          maxRetriesPerRequest: 1,
          enableOfflineQueue: true,
          commandTimeout: 5000,
        },
      });
      const connection = options.connection;
      if (!connection || !('retryStrategy' in connection)) {
        throw new Error('Producer retry strategy is missing');
      }
      expect(connection.retryStrategy?.(1)).toBe(100);
      expect(connection.retryStrategy?.(100)).toBe(1000);
      const payload = {
        eventId: '8e6efb14-3479-491a-9244-8add53e2f059',
        videoId: 'video',
        processingVersion: 1,
      };
      await module.get(ProcessingQueueService).publish(payload);
      expect(queue.add).toHaveBeenCalledWith(PROCESSING_REQUESTED, payload, {
        jobId: payload.eventId,
        attempts: 3,
        backoff: { type: 'exponential', delay: 1000 },
        removeOnComplete: false,
        removeOnFail: false,
      });
    } finally {
      await module.close();
    }
  });
});
