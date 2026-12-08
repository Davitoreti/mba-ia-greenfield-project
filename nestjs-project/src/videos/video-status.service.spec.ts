import { Test, type TestingModule } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { ChannelOwnershipService } from '../channels/channel-ownership.service';
import { VideosRepository } from './videos.repository';
import { VideosService } from './videos.service';
import { VideoStatusService } from './video-status.service';
import { PUBLIC_ID_GENERATOR } from './video.types';
import { VideoNotFoundException } from './video.exceptions';

describe('VideoStatusService', () => {
  let module: TestingModule;
  let service: VideoStatusService;
  const repository = { findByPublicIdAndChannel: jest.fn() };
  const channels = { findByOwnerId: jest.fn() };
  const publicId = 'abcdefgh1234';
  beforeEach(async () => {
    jest.resetAllMocks();
    channels.findByOwnerId.mockResolvedValue({ id: 'owned-channel' });
    module = await Test.createTestingModule({
      providers: [
        VideosService,
        VideoStatusService,
        { provide: DataSource, useValue: {} },
        { provide: VideosRepository, useValue: repository },
        { provide: ChannelOwnershipService, useValue: channels },
        { provide: PUBLIC_ID_GENERATOR, useValue: jest.fn() },
      ],
    }).compile();
    service = module.get(VideoStatusService);
  });
  afterEach(async () => {
    await module.close();
  });

  it('projects only public metadata from the persisted ready result', async () => {
    repository.findByPublicIdAndChannel.mockResolvedValue({
      publicId,
      technicalStatus: 'ready',
      sizeBytes: '6000000000',
      durationSeconds: 4.5,
      originalObjectKey: 'private/key',
      mediaMetadata: {
        container: 'mp4',
        videoCodec: 'h264',
        audioCodec: 'aac',
        width: 1920,
        height: 1080,
        secret: 'hidden',
      },
    });
    const result = await service.get('owner', publicId);
    expect(result).toEqual({
      publicId,
      status: 'ready',
      metadata: {
        container: 'mp4',
        videoCodec: 'h264',
        audioCodec: 'aac',
        width: 1920,
        height: 1080,
        sizeBytes: '6000000000',
        durationSeconds: 4.5,
      },
      error: null,
    });
    expect(channels.findByOwnerId).toHaveBeenCalledWith('owner');
    expect(repository.findByPublicIdAndChannel).toHaveBeenCalledWith(
      publicId,
      'owned-channel',
    );
  });

  it.each(['uploading', 'processing'])(
    'returns nullable fields while %s',
    async (technicalStatus) => {
      repository.findByPublicIdAndChannel.mockResolvedValue({
        publicId,
        technicalStatus,
        mediaMetadata: null,
        processingError: null,
      });
      expect(await service.get('owner', publicId)).toEqual({
        publicId,
        status: technicalStatus,
        metadata: null,
        error: null,
      });
    },
  );

  it.each([
    ['MEDIA_INVALID', false],
    ['PROCESSING_RESOURCE_LIMIT', false],
    ['PROCESSING_FAILED', true],
    ['unknown-secret', false],
  ])('sanitizes historical error %s', async (error, retryable) => {
    repository.findByPublicIdAndChannel.mockResolvedValue({
      publicId,
      technicalStatus: 'error',
      processingError: {
        error,
        retryable: true,
        message: '/tmp/secret ffmpeg --password',
        stack: 'secret',
      },
    });
    const result = await service.get('owner', publicId);
    expect(result.error).toMatchObject({
      error: error === 'unknown-secret' ? 'PROCESSING_FAILED' : error,
      retryable,
    });
    expect(JSON.stringify(result)).not.toMatch(/secret|ffmpeg|stack/);
  });

  it('returns the same domain error for absent and foreign videos', async () => {
    repository.findByPublicIdAndChannel.mockResolvedValue(null);
    await expect(service.get('owner', publicId)).rejects.toThrow(
      VideoNotFoundException,
    );
  });

  it('does not query videos for a user with no channel', async () => {
    channels.findByOwnerId.mockResolvedValue(null);
    await expect(service.get('owner', publicId)).rejects.toThrow(
      VideoNotFoundException,
    );
    expect(repository.findByPublicIdAndChannel).not.toHaveBeenCalled();
  });

  it('propagates database failures', async () => {
    repository.findByPublicIdAndChannel.mockRejectedValue(
      new Error('database unavailable'),
    );
    await expect(service.get('owner', publicId)).rejects.toThrow(
      'database unavailable',
    );
  });
});
