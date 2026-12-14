import { randomUUID } from 'node:crypto';
import { Test, type TestingModule } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { getQueueToken } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { DataSource } from 'typeorm';
import queueConfig from '../config/queue.config';
import { ProcessingQueueModule } from '../processing-queue/processing-queue.module';
import { ProcessingQueueService } from '../processing-queue/processing-queue.service';
import { VIDEO_PROCESSING_QUEUE } from '../queues/queues.constants';
import { reconciliationFixture } from '../uploads/upload-reconciliation.fixture';
import { UploadReconcilerService } from '../uploads/upload-reconciler.service';
import { CompleteUploadService } from '../uploads/complete-upload.service';
import { UploadSession } from '../uploads/entities/upload-session.entity';
import { Video } from '../videos/entities/video.entity';
import { ProcessingOutbox } from './entities/processing-outbox.entity';
import { ProcessingOutboxService } from './processing-outbox.service';
import { OutboxRelayRepository } from './outbox-relay.repository';
import { OutboxRelayService } from './outbox-relay.service';

describe('Processing recovery across PostgreSQL, MinIO and Redis', () => {
  let fixture: Awaited<ReturnType<typeof reconciliationFixture>>;
  let current: Awaited<ReturnType<typeof fixture.start>>;
  let module: TestingModule;
  let queue: Queue;
  beforeAll(async () => {
    fixture = await reconciliationFixture();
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
      .useValue({ ...queueConfig(), prefix: `recovery-${randomUUID()}` })
      .compile();
    queue = module.get<Queue>(getQueueToken(VIDEO_PROCESSING_QUEUE));
    await queue.waitUntilReady();
  });
  afterAll(async () => {
    try {
      if (queue) await queue.obliterate({ force: true });
    } finally {
      try {
        if (module) await module.close();
      } finally {
        if (fixture) await fixture.cleanup();
      }
    }
  });
  beforeEach(async () => {
    current = await fixture.start();
  });
  afterEach(() => jest.restoreAllMocks());

  async function interruptCommit(): Promise<void> {
    jest
      .spyOn(fixture.module.get(ProcessingOutboxService), 'recordRequested')
      .mockRejectedValueOnce(new Error('commit interrupted'));
    await expect(
      fixture.module
        .get(CompleteUploadService)
        .complete(current.ownerId, current.session.id, current.input),
    ).rejects.toThrow('commit interrupted');
    expect(
      await fixture.storage.head(current.session.objectKey),
    ).not.toBeNull();
    expect(
      await fixture.dataSource.manager.findOneByOrFail(UploadSession, {
        id: current.session.id,
      }),
    ).toMatchObject({ status: 'completing' });
    expect(
      await fixture.dataSource.manager.countBy(ProcessingOutbox, {
        videoId: current.session.videoId,
      }),
    ).toBe(0);
  }
  it('recovers remote completion after transaction rollback with one identity and one durable intent', async () => {
    await interruptCommit();
    const reconciler = fixture.module.get(UploadReconcilerService);
    await reconciler.runOnce();
    await reconciler.runOnce();
    expect(
      await fixture.dataSource.manager.findOneByOrFail(Video, {
        id: current.session.videoId,
      }),
    ).toMatchObject({
      technicalStatus: 'processing',
      sizeBytes: '5',
      originalObjectKey: current.session.objectKey,
    });
    expect(
      await fixture.dataSource.manager.findOneByOrFail(UploadSession, {
        id: current.session.id,
      }),
    ).toMatchObject({ status: 'completed' });
    expect(
      await fixture.dataSource.manager.countBy(ProcessingOutbox, {
        videoId: current.session.videoId,
      }),
    ).toBe(1);
    expect(
      await fixture.dataSource.manager.countBy(Video, {
        id: current.session.videoId,
      }),
    ).toBe(1);
  });
  it('rejects divergent storage evidence and removes only the unaccepted object on the next pass', async () => {
    await interruptCommit();
    await fixture.dataSource.manager.update(
      UploadSession,
      { id: current.session.id },
      { checksumValue: 'different' },
    );
    const reconciler = fixture.module.get(UploadReconcilerService);
    await reconciler.runOnce();
    await reconciler.runOnce();
    expect(await fixture.storage.head(current.session.objectKey)).toBeNull();
    expect(
      await fixture.dataSource.manager.findOneByOrFail(Video, {
        id: current.session.videoId,
      }),
    ).toMatchObject({ technicalStatus: 'uploading', editorialStatus: 'draft' });
    expect(
      await fixture.dataSource.manager.countBy(ProcessingOutbox, {
        videoId: current.session.videoId,
      }),
    ).toBe(0);
  });
  it('recovers a publication interrupted after Redis accepted the job, fencing a stale acknowledgment', async () => {
    await fixture.module
      .get(CompleteUploadService)
      .complete(current.ownerId, current.session.id, current.input);
    // Publish earlier test intents first so this claim is deterministic.
    const relay = module.get(OutboxRelayService);
    const repository = module.get(OutboxRelayRepository);
    const event = await fixture.dataSource.manager.findOneByOrFail(
      ProcessingOutbox,
      { videoId: current.session.videoId },
    );
    await fixture.dataSource.manager.update(
      ProcessingOutbox,
      { id: event.id },
      { availableAt: new Date(0) },
    );
    const stale = await repository.claim();
    expect(stale?.id).toBe(event.id);
    await module.get(ProcessingQueueService).publish(stale!.payload);
    await fixture.dataSource.manager.update(
      ProcessingOutbox,
      { id: event.id },
      { leaseUntil: new Date(0) },
    );
    await relay.runOnce();
    expect(await repository.acknowledge(stale!)).toBe(false);
    expect(
      await fixture.dataSource.manager.findOneByOrFail(ProcessingOutbox, {
        id: event.id,
      }),
    ).toMatchObject({
      publishAttempts: 2,
      leaseUntil: null,
      publishedAt: expect.any(Date) as Date,
    });
    expect(await queue.getJob(event.id)).toBeDefined();
    await relay.runOnce();
    expect(
      (
        await fixture.dataSource.manager.findOneByOrFail(ProcessingOutbox, {
          id: event.id,
        })
      ).publishAttempts,
    ).toBe(2);
  });
});
