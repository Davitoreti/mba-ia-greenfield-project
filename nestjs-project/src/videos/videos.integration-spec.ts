import { randomBytes, randomUUID } from 'node:crypto';
import { DataSource, QueryFailedError } from 'typeorm';
import { Test } from '@nestjs/testing';
import { PUBLIC_ID_GENERATOR, type TechnicalStatus } from './video.types';
import { Video } from './entities/video.entity';
import { VideosService } from './videos.service';
import { VideosRepository } from './videos.repository';
import { ChannelOwnershipService } from '../channels/channel-ownership.service';
import { ProcessingOutbox } from '../processing-outbox/entities/processing-outbox.entity';
import { ProcessingOutboxService } from '../processing-outbox/processing-outbox.service';
import { UploadSession } from '../uploads/entities/upload-session.entity';
import { UploadSessionsService } from '../uploads/upload-sessions.service';
import {
  createVideoPersistenceTest,
  createVideoOwner,
  type VideoPersistenceTest,
} from '../test/video-persistence-test';

describe('Video persistence (integration)', () => {
  let fixture: VideoPersistenceTest;
  let service: VideosService;
  beforeAll(async () => {
    fixture = await createVideoPersistenceTest();
    service = fixture.module.get(VideosService);
  }, 120000);
  afterAll(async () => {
    if (fixture) await fixture.close();
  });

  it('creates a private draft in the existing owner channel with database defaults', async () => {
    const owner = await createVideoOwner(fixture.dataSource);
    const video = await service.createDraft(
      owner.ownerId,
      '../my\r\nvideo.mp4',
    );
    const stored = await fixture.dataSource
      .getRepository(Video)
      .findOneByOrFail({ id: video.id });
    expect(stored).toMatchObject({
      channelId: owner.channelId,
      title: 'myvideo.mp4',
      editorialStatus: 'draft',
      technicalStatus: 'uploading',
      processingVersion: 1,
      originalObjectKey: null,
    });
    expect(stored.publicId).toMatch(/^[\w-]{12}$/);
    expect(stored.createdAt).toBeInstanceOf(Date);
    expect(stored.updatedAt).toBeInstanceOf(Date);
    const defaults = await fixture.dataSource.getRepository(Video).save({
      channelId: owner.channelId,
      title: 'Defaults',
      originalFilename: 'defaults.mp4',
      publicId: randomBytes(9).toString('base64url'),
    });
    expect(defaults).toMatchObject({
      editorialStatus: 'draft',
      technicalStatus: 'uploading',
      processingVersion: 1,
    });
  });

  it('enforces unique identities and channel foreign keys in PostgreSQL', async () => {
    const owner = await createVideoOwner(fixture.dataSource);
    const video = await service.createDraft(owner.ownerId, 'clip.mp4');
    const values = {
      channelId: owner.channelId,
      title: 'Other clip',
      originalFilename: 'other.mp4',
      publicId: video.publicId,
    };
    await expect(
      fixture.dataSource.getRepository(Video).insert(values),
    ).rejects.toMatchObject({
      driverError: { code: '23505', constraint: 'UQ_videos_public_id' },
    });
    await expect(
      fixture.dataSource.getRepository(Video).insert({
        ...values,
        publicId: randomBytes(9).toString('base64url'),
        channelId: randomUUID(),
      }),
    ).rejects.toMatchObject({ driverError: { code: '23503' } });
  });

  it('rejects empty titles, illegal states, excessive size and non-finite duration', async () => {
    const owner = await createVideoOwner(fixture.dataSource);
    const video = await service.createDraft(owner.ownerId, 'clip.mp4');
    for (const patch of [
      { title: '  ' },
      { technicalStatus: 'published' as TechnicalStatus },
      { sizeBytes: '10000000001' },
      { durationSeconds: Infinity },
      { durationSeconds: NaN },
    ]) {
      await expect(
        fixture.dataSource.getRepository(Video).update(video.id, patch),
      ).rejects.toBeInstanceOf(QueryFailedError);
    }
  });

  it('round-trips a decimal 10GB size without 32-bit truncation and typed JSON metadata', async () => {
    const owner = await createVideoOwner(fixture.dataSource);
    const video = await service.createDraft(owner.ownerId, 'clip.mp4');
    const metadata = {
      container: 'mp4',
      videoCodec: 'h264',
      audioCodec: null,
      width: 1920,
      height: 1080,
    };
    await fixture.dataSource.getRepository(Video).update(video.id, {
      sizeBytes: '10000000000',
      durationSeconds: 1.25,
      mediaMetadata: metadata,
    });
    expect(
      await fixture.dataSource
        .getRepository(Video)
        .findOneByOrFail({ id: video.id }),
    ).toMatchObject({
      sizeBytes: '10000000000',
      durationSeconds: 1.25,
      mediaMetadata: metadata,
    });
  });

  it('keeps a shared transaction usable after a real publicId collision', async () => {
    const owner = await createVideoOwner(fixture.dataSource);
    const existing = await service.createDraft(owner.ownerId, 'first.mp4');
    const generator = jest
      .fn()
      .mockReturnValueOnce(existing.publicId)
      .mockReturnValue(randomBytes(9).toString('base64url'));
    // Compile an alternate provider with a deterministic collision source.
    const module = await Test.createTestingModule({
      providers: [
        VideosService,
        { provide: DataSource, useValue: fixture.dataSource },
        {
          provide: VideosRepository,
          useValue: fixture.module.get<VideosRepository>(VideosRepository),
        },
        {
          provide: ChannelOwnershipService,
          useValue: fixture.module.get<ChannelOwnershipService>(
            ChannelOwnershipService,
          ),
        },
        { provide: PUBLIC_ID_GENERATOR, useValue: generator },
      ],
    }).compile();
    try {
      const id = await fixture.dataSource.transaction(async (manager) => {
        const second = await module
          .get(VideosService)
          .createDraft(owner.ownerId, 'second.mp4', manager);
        await fixture.module
          .get(ProcessingOutboxService)
          .recordRequested(second.id, 1, manager);
        return second.id;
      });
      expect(generator).toHaveBeenCalledTimes(2);
      expect(
        await fixture.dataSource
          .getRepository(ProcessingOutbox)
          .countBy({ videoId: id }),
      ).toBe(1);
    } finally {
      await module.close();
    }
  });

  it('rolls back session, video state and outbox together after a completion-like failure', async () => {
    const owner = await createVideoOwner(fixture.dataSource);
    const video = await service.createDraft(owner.ownerId, 'clip.mp4');
    const session = await fixture.module.get(UploadSessionsService).reserve({
      ownerId: owner.ownerId,
      videoId: video.id,
      idempotencyKey: randomUUID(),
      requestFingerprint: 'fingerprint',
      objectKey: `original/${video.id}`,
      declaredSizeBytes: '10000000000',
    });
    await expect(
      fixture.dataSource.transaction(async (manager) => {
        await service.transition(
          video.id,
          1,
          'uploading',
          'processing',
          manager,
        );
        await manager.update(UploadSession, session.id, {
          status: 'completed',
          completedAt: new Date(),
        });
        await fixture.module
          .get(ProcessingOutboxService)
          .recordRequested(video.id, 1, manager);
        throw new Error('simulated commit failure');
      }),
    ).rejects.toThrow('simulated commit failure');
    expect(
      await fixture.dataSource
        .getRepository(Video)
        .findOneByOrFail({ id: video.id }),
    ).toMatchObject({ technicalStatus: 'uploading', editorialStatus: 'draft' });
    expect(
      await fixture.dataSource
        .getRepository(UploadSession)
        .findOneByOrFail({ id: session.id }),
    ).toMatchObject({
      status: 'initiating',
      completedAt: null,
      declaredSizeBytes: '10000000000',
    });
    expect(
      await fixture.dataSource
        .getRepository(ProcessingOutbox)
        .countBy({ videoId: video.id }),
    ).toBe(0);
  });

  it('guards state transitions by generation without altering editorial status', async () => {
    const owner = await createVideoOwner(fixture.dataSource);
    const video = await service.createDraft(owner.ownerId, 'clip.mp4');
    await expect(
      service.transition(video.id, 2, 'uploading', 'processing'),
    ).rejects.toMatchObject({ errorCode: 'UPLOAD_STATE_CONFLICT' });
    await service.transition(video.id, 1, 'uploading', 'processing');
    await expect(
      service.transition(video.id, 1, 'uploading', 'processing'),
    ).rejects.toMatchObject({ errorCode: 'UPLOAD_STATE_CONFLICT' });
    expect(
      await fixture.dataSource
        .getRepository(Video)
        .findOneByOrFail({ id: video.id }),
    ).toMatchObject({
      technicalStatus: 'processing',
      editorialStatus: 'draft',
    });
  });

  it('enforces one outbox event per video generation and preserves its minimal payload', async () => {
    const owner = await createVideoOwner(fixture.dataSource);
    const video = await service.createDraft(owner.ownerId, 'clip.mp4');
    const outbox = fixture.module.get(ProcessingOutboxService);
    const event = await fixture.dataSource.transaction((manager) =>
      outbox.recordRequested(video.id, 1, manager),
    );
    expect(event.payload).toEqual({
      eventId: event.id,
      videoId: video.id,
      processingVersion: 1,
    });
    expect(event.publishAttempts).toBe(0);
    expect(event.availableAt).toBeInstanceOf(Date);
    await expect(
      fixture.dataSource.transaction((manager) =>
        outbox.recordRequested(video.id, 1, manager),
      ),
    ).rejects.toMatchObject({
      driverError: {
        code: '23505',
        constraint: 'UQ_processing_outbox_generation',
      },
    });
    await expect(
      fixture.dataSource.transaction((manager) =>
        outbox.recordRequested(randomUUID(), 1, manager),
      ),
    ).rejects.toMatchObject({ driverError: { code: '23503' } });
  });
});
