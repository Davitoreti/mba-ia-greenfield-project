import { Test, type TestingModule } from '@nestjs/testing';
import { DataSource, type EntityManager, QueryFailedError } from 'typeorm';
import { ChannelOwnershipService } from '../channels/channel-ownership.service';
import { VideosRepository } from './videos.repository';
import { VideosService } from './videos.service';
import { PUBLIC_ID_ATTEMPTS, PUBLIC_ID_GENERATOR } from './video.types';
import {
  PublicIdExhaustedException,
  VideoStateConflictException,
} from './video.exceptions';

describe('VideosService', () => {
  let module: TestingModule;
  let service: VideosService;
  const manager = {} as EntityManager;
  const repository = { insertDraft: jest.fn(), transition: jest.fn() };
  const channels = { findByOwnerId: jest.fn() };
  const generator = jest.fn();
  const collision = () =>
    new QueryFailedError(
      'INSERT',
      [],
      Object.assign(new Error('duplicate'), {
        code: '23505',
        constraint: 'UQ_videos_public_id',
      }),
    );

  beforeEach(async () => {
    jest.resetAllMocks();
    channels.findByOwnerId.mockResolvedValue({ id: 'channel' });
    repository.insertDraft.mockImplementation(
      (
        channelId: string,
        originalFilename: string,
        title: string,
        publicId: string,
      ) => Promise.resolve({ channelId, originalFilename, title, publicId }),
    );
    generator.mockReturnValue('abcdefgh1234');
    module = await Test.createTestingModule({
      providers: [
        VideosService,
        {
          provide: DataSource,
          useValue: {
            transaction: jest.fn((work: (m: EntityManager) => unknown) =>
              work(manager),
            ),
          },
        },
        { provide: ChannelOwnershipService, useValue: channels },
        { provide: VideosRepository, useValue: repository },
        { provide: PUBLIC_ID_GENERATOR, useValue: generator },
      ],
    }).compile();
    service = module.get(VideosService);
  });
  afterEach(async () => {
    await module.close();
  });

  it('sanitizes a path and control characters into a nonempty title', async () => {
    const video = await service.createDraft('owner', '../private/clip\r\n.mp4');
    expect(video.title).toBe('clip.mp4');
    expect(video.originalFilename).toBe('clip.mp4');
    expect(channels.findByOwnerId).toHaveBeenCalledWith('owner', manager);
  });
  it('falls back for empty names and limits titles to 255 characters', async () => {
    expect((await service.createDraft('owner', '\u0000 /')).title).toBe(
      'video',
    );
    expect(
      (await service.createDraft('owner', 'x'.repeat(300))).title,
    ).toHaveLength(255);
  });
  it('retries only public identity collisions with a newly generated value', async () => {
    generator
      .mockReturnValueOnce('aaaaaaaaaaaa')
      .mockReturnValueOnce('bbbbbbbbbbbb');
    repository.insertDraft.mockRejectedValueOnce(collision());
    expect((await service.createDraft('owner', 'clip.mp4')).publicId).toBe(
      'bbbbbbbbbbbb',
    );
    expect(repository.insertDraft).toHaveBeenCalledTimes(2);
  });
  it('stops at the bounded collision budget', async () => {
    repository.insertDraft.mockRejectedValue(collision());
    await expect(
      service.createDraft('owner', 'clip.mp4'),
    ).rejects.toBeInstanceOf(PublicIdExhaustedException);
    expect(repository.insertDraft).toHaveBeenCalledTimes(PUBLIC_ID_ATTEMPTS);
  });
  it('propagates other database failures without retry', async () => {
    const failure = new Error('database unavailable');
    repository.insertDraft.mockRejectedValue(failure);
    await expect(service.createDraft('owner', 'clip.mp4')).rejects.toBe(
      failure,
    );
    expect(repository.insertDraft).toHaveBeenCalledTimes(1);
  });
  it('does not create a draft without an owned channel', async () => {
    channels.findByOwnerId.mockResolvedValue(null);
    await expect(
      service.createDraft('owner', 'clip.mp4'),
    ).rejects.toMatchObject({ errorCode: 'VIDEO_NOT_FOUND' });
    expect(repository.insertDraft).not.toHaveBeenCalled();
  });
  it('rejects an invalid state transition before writing', async () => {
    await expect(
      service.transition('video', 1, 'uploading', 'ready'),
    ).rejects.toBeInstanceOf(VideoStateConflictException);
    expect(repository.transition).not.toHaveBeenCalled();
  });
  it('rejects a stale generation or a transition lost to another writer', async () => {
    repository.transition.mockResolvedValue(false);
    await expect(
      service.transition('video', 1, 'uploading', 'processing', manager),
    ).rejects.toBeInstanceOf(VideoStateConflictException);
  });
  it('delegates valid transitions using the caller transaction', async () => {
    repository.transition.mockResolvedValue(true);
    await service.transition('video', 1, 'uploading', 'processing', manager);
    expect(repository.transition).toHaveBeenCalledWith(
      'video',
      1,
      'uploading',
      'processing',
      manager,
    );
  });
});
