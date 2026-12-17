import { randomUUID } from 'node:crypto';
import {
  createConnection,
  createServer,
  type Socket,
  type Server,
} from 'node:net';
import { Test, type TestingModule } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { getQueueToken } from '@nestjs/bullmq';
import { DataSource } from 'typeorm';
import { Queue } from 'bullmq';
import queueConfig from '../config/queue.config';
import { ProcessingQueueModule } from '../processing-queue/processing-queue.module';
import { ProcessingQueueService } from '../processing-queue/processing-queue.service';
import { VIDEO_PROCESSING_QUEUE } from '../queues/queues.constants';
import {
  createVideoOwner,
  createVideoPersistenceTest,
  type VideoPersistenceTest,
} from '../test/video-persistence-test';
import { VideosService } from '../videos/videos.service';
import { ProcessingOutboxService } from './processing-outbox.service';
import { ProcessingOutbox } from './entities/processing-outbox.entity';
import { OutboxRelayService } from './outbox-relay.service';
import { OutboxRelayRepository } from './outbox-relay.repository';

describe('Outbox relay with PostgreSQL and Redis', () => {
  let fixture: VideoPersistenceTest;
  let module: TestingModule;
  let second: TestingModule;
  let queue: Queue;
  let repository: OutboxRelayRepository;
  let relay: OutboxRelayService;
  let proxy: Server;
  let online = true;
  const sockets = new Set<Socket>();
  let event: ProcessingOutbox;

  beforeAll(async () => {
    fixture = await createVideoPersistenceTest();
    const config = queueConfig();
    proxy = createServer((client) => {
      if (!online) {
        client.destroy();
        return;
      }
      const upstream = createConnection({
        host: config.host,
        port: config.port,
      });
      for (const socket of [client, upstream]) {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.on('error', () => {
          client.destroy();
          upstream.destroy();
        });
      }
      client.pipe(upstream).pipe(client);
    });
    await new Promise<void>((resolve) => proxy.listen(0, '0.0.0.0', resolve));
    const address = proxy.address();
    if (!address || typeof address === 'string')
      throw new Error('TCP proxy unavailable');
    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true }),
        ProcessingQueueModule,
      ],
      providers: [
        OutboxRelayRepository,
        OutboxRelayService,
        { provide: DataSource, useValue: fixture.dataSource },
      ],
    })
      .overrideProvider(queueConfig.KEY)
      .useValue({
        ...config,
        host: 'nestjs-api',
        port: address.port,
        prefix: `relay-test-${randomUUID()}`,
      })
      .compile();
    queue = module.get<Queue>(getQueueToken(VIDEO_PROCESSING_QUEUE));
    await queue.waitUntilReady();
    repository = module.get(OutboxRelayRepository);
    relay = module.get(OutboxRelayService);
    second = await Test.createTestingModule({
      providers: [
        OutboxRelayService,
        { provide: OutboxRelayRepository, useValue: repository },
        {
          provide: ProcessingQueueService,
          useValue: module.get<ProcessingQueueService>(ProcessingQueueService),
        },
      ],
    }).compile();
  }, 120000);

  afterAll(async () => {
    try {
      if (queue) await queue.obliterate({ force: true });
      if (second) await second.close();
    } finally {
      try {
        if (module) await module.close();
      } finally {
        for (const socket of sockets) socket.destroy();
        if (proxy)
          await new Promise<void>((resolve) => proxy.close(() => resolve()));
        if (fixture) await fixture.close();
      }
    }
  });

  beforeEach(async () => {
    jest.restoreAllMocks();
    await fixture.dataSource.query('DELETE FROM processing_outbox');
    await queue.obliterate({ force: true });
    const { ownerId } = await createVideoOwner(fixture.dataSource);
    const video = await fixture.module
      .get(VideosService)
      .createDraft(ownerId, 'relay.mp4');
    event = await fixture.dataSource.transaction((manager) =>
      fixture.module
        .get(ProcessingOutboxService)
        .recordRequested(video.id, 1, manager),
    );
  });
  afterEach(() => jest.restoreAllMocks());
  const persisted = () =>
    fixture.dataSource.manager.findOneByOrFail(ProcessingOutbox, {
      id: event.id,
    });
  const eligible = async () => {
    await fixture.dataSource
      .getRepository(ProcessingOutbox)
      .update(event.id, { availableAt: new Date(0) });
  };

  it('enqueues the exact payload and records confirmation without spending processing attempts', async () => {
    expect(await relay.runOnce()).toBe(1);
    const job = await queue.getJob(event.id);
    expect(job?.data).toEqual(event.payload);
    expect(job?.name).toBe(event.eventType);
    expect(job?.opts).toMatchObject({
      jobId: event.id,
      attempts: 3,
      removeOnComplete: false,
      removeOnFail: false,
    });
    expect(job?.attemptsMade).toBe(0);
    expect(await persisted()).toMatchObject({
      publishedAt: expect.any(Date) as Date,
      leaseUntil: null,
      publishAttempts: 1,
    });
    expect(await relay.runOnce()).toBe(0);
  });

  it('allows concurrent relays to publish each pending event once', async () => {
    const results = await Promise.all([
      relay.runOnce(),
      second.get(OutboxRelayService).runOnce(),
    ]);
    expect(results.reduce((total, count) => total + count, 0)).toBe(1);
    expect(await queue.getWaitingCount()).toBe(1);
    expect((await persisted()).publishAttempts).toBe(1);
  });

  it('recovers expired leases after restart and fences stale acknowledgement and release', async () => {
    const oldClaim = await repository.claim();
    expect(oldClaim).not.toBeNull();
    expect(await second.get(OutboxRelayService).runOnce()).toBe(0);
    await fixture.dataSource
      .getRepository(ProcessingOutbox)
      .update(event.id, { leaseUntil: new Date(0) });
    const newClaim = await repository.claim();
    expect(newClaim?.publishAttempts).toBe(2);
    expect(await repository.acknowledge(oldClaim!)).toBe(false);
    await repository.release(oldClaim!);
    expect((await persisted()).leaseUntil).toEqual(newClaim!.leaseUntil);
    await module.get(ProcessingQueueService).publish(newClaim!.payload);
    expect(await repository.acknowledge(newClaim!)).toBe(true);
  });

  it('repeats enqueue with the same job identity after lost confirmation', async () => {
    jest
      .spyOn(repository, 'acknowledge')
      .mockRejectedValueOnce(new Error('commit interrupted'));
    await expect(relay.runOnce()).rejects.toThrow('commit interrupted');
    expect((await persisted()).publishedAt).toBeNull();
    expect(await queue.getWaitingCount()).toBe(1);
    await eligible();
    expect(await second.get(OutboxRelayService).runOnce()).toBe(1);
    expect(await queue.getWaitingCount()).toBe(1);
    expect((await queue.getJob(event.id))?.attemptsMade).toBe(0);
    expect((await persisted()).publishAttempts).toBe(2);
  });

  it('retains intent while Redis is unreachable and publishes after reconnection', async () => {
    online = false;
    for (const socket of sockets) socket.destroy();
    try {
      await expect(relay.runOnce()).rejects.toThrow();
      expect(await persisted()).toMatchObject({
        publishedAt: null,
        leaseUntil: null,
        publishAttempts: 1,
      });
    } finally {
      online = true;
    }
    const client = await queue.client;
    for (
      let attempt = 0;
      client.status !== 'ready' && attempt < 100;
      attempt++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(client.status).toBe('ready');
    await eligible();
    expect(await relay.runOnce()).toBe(1);
    expect((await queue.getJob(event.id))?.data).toEqual(event.payload);
    expect((await persisted()).publishAttempts).toBe(2);
  }, 20000);

  it('skips locked rows and honors the retry eligibility timestamp', async () => {
    const runner = fixture.dataSource.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      await runner.manager.findOne(ProcessingOutbox, {
        where: { id: event.id },
        lock: { mode: 'pessimistic_write' },
      });
      expect(await repository.claim()).toBeNull();
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
    const claim = await repository.claim();
    await repository.release(claim!);
    expect(await repository.claim()).toBeNull();
    await eligible();
    expect(await relay.runOnce()).toBe(1);
  });

  it('closes a producer gracefully while Redis remains unavailable', async () => {
    const producer = new Queue(VIDEO_PROCESSING_QUEUE, {
      ...queue.opts,
      prefix: `shutdown-test-${randomUUID()}`,
      skipMetasUpdate: true,
    });
    producer.on('error', jest.fn());
    const producerModule = await Test.createTestingModule({
      providers: [
        ProcessingQueueService,
        {
          provide: getQueueToken(VIDEO_PROCESSING_QUEUE),
          useValue: producer,
        },
      ],
    }).compile();
    await producer.waitUntilReady();
    online = false;
    for (const socket of sockets) socket.destroy();
    try {
      await expect(
        producer.add(event.eventType, event.payload),
      ).rejects.toThrow();
      await producerModule
        .get(ProcessingQueueService)
        .beforeApplicationShutdown();
      await expect(producer.close()).resolves.toBeUndefined();
    } finally {
      online = true;
      await producerModule.close();
      await producer.close();
      const client = await queue.client;
      for (
        let attempt = 0;
        client.status !== 'ready' && attempt < 100;
        attempt++
      ) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(client.status).toBe('ready');
    }
  }, 20000);
});
