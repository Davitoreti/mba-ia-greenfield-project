import { Test, type TestingModule } from '@nestjs/testing';
import { STORAGE } from '../storage/storage.port';
import videoDeliveryConfig from '../config/video-delivery.config';
import { VideosService } from './videos.service';
import {
  VideoDeliveryService,
  type VideoArtifact,
} from './video-delivery.service';
import {
  VideoNotFoundException,
  VideoNotReadyException,
} from './video.exceptions';

describe('VideoDeliveryService', () => {
  let module: TestingModule;
  let service: VideoDeliveryService;
  const videos = { findOwnedByPublicId: jest.fn() };
  const storage = { head: jest.fn(), authorizeRead: jest.fn() };
  const ready = () => ({
    technicalStatus: 'ready',
    mediaMetadata: { videoCodec: 'h264' },
    durationSeconds: 2,
    sizeBytes: '123',
    originalFilename: 'original.mp4',
    originalObjectKey: 'original/key',
    playbackObjectKey: 'playback/key',
    thumbnailObjectKey: 'thumbnail/key',
  });
  beforeEach(async () => {
    jest.resetAllMocks();
    videos.findOwnedByPublicId.mockResolvedValue(ready());
    storage.head.mockResolvedValue({ sizeBytes: 123 });
    storage.authorizeRead.mockResolvedValue({
      url: 'signed',
      headers: {},
      expiresAt: new Date(),
    });
    module = await Test.createTestingModule({
      providers: [
        VideoDeliveryService,
        { provide: videoDeliveryConfig.KEY, useValue: { ttlSeconds: 900 } },
        { provide: VideosService, useValue: videos },
        { provide: STORAGE, useValue: storage },
      ],
    }).compile();
    service = module.get(VideoDeliveryService);
  });
  afterEach(async () => {
    await module.close();
  });

  it.each(['original', 'playback', 'thumbnail'] as VideoArtifact[])(
    'signs the owned %s with a 15-minute lifetime',
    async (artifact) => {
      await service.authorize('owner', 'publicId', artifact);
      expect(videos.findOwnedByPublicId).toHaveBeenCalledWith(
        'owner',
        'publicId',
      );
      expect(storage.head).toHaveBeenCalledWith(`${artifact}/key`);
      expect(storage.authorizeRead).toHaveBeenCalledWith(
        `${artifact}/key`,
        900,
        artifact === 'original' ? 'original.mp4' : undefined,
      );
    },
  );

  it.each(['uploading', 'processing', 'error'])(
    'refuses %s before touching storage',
    async (technicalStatus) => {
      videos.findOwnedByPublicId.mockResolvedValue({
        ...ready(),
        technicalStatus,
      });
      await expect(
        service.authorize('owner', 'publicId', 'playback'),
      ).rejects.toThrow(VideoNotReadyException);
      expect(storage.head).not.toHaveBeenCalled();
      expect(storage.authorizeRead).not.toHaveBeenCalled();
    },
  );

  it.each([
    'mediaMetadata',
    'originalObjectKey',
    'playbackObjectKey',
    'thumbnailObjectKey',
    'durationSeconds',
    'sizeBytes',
  ])('refuses incomplete ready state missing %s', async (field) => {
    videos.findOwnedByPublicId.mockResolvedValue({ ...ready(), [field]: null });
    await expect(
      service.authorize('owner', 'publicId', 'playback'),
    ).rejects.toThrow(VideoNotReadyException);
    expect(storage.authorizeRead).not.toHaveBeenCalled();
  });

  it('refuses a missing object instead of issuing a broken capability', async () => {
    storage.head.mockResolvedValue(null);
    await expect(
      service.authorize('owner', 'publicId', 'thumbnail'),
    ).rejects.toThrow(VideoNotReadyException);
    expect(storage.authorizeRead).not.toHaveBeenCalled();
  });

  it('checks ownership again on each issuance', async () => {
    await service.authorize('owner', 'publicId', 'original');
    videos.findOwnedByPublicId.mockRejectedValue(new VideoNotFoundException());
    await expect(
      service.authorize('other', 'publicId', 'original'),
    ).rejects.toThrow(VideoNotFoundException);
    expect(videos.findOwnedByPublicId).toHaveBeenCalledTimes(2);
    expect(storage.authorizeRead).toHaveBeenCalledTimes(1);
  });

  it('propagates storage unavailability', async () => {
    storage.head.mockRejectedValue(new Error('storage unavailable'));
    await expect(
      service.authorize('owner', 'publicId', 'original'),
    ).rejects.toThrow('storage unavailable');
    expect(storage.authorizeRead).not.toHaveBeenCalled();
  });
});
