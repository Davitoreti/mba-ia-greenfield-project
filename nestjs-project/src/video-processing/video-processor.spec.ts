import { randomUUID } from 'node:crypto';
import { Test, type TestingModule } from '@nestjs/testing';
import { DelayedError, type Job, UnrecoverableError } from 'bullmq';
import {
  PROCESSING_REQUESTED,
  type ProcessingRequestedPayload,
} from '../processing-outbox/entities/processing-outbox.entity';
import { VideoProcessingStateService } from '../videos/video-processing-state.service';
import type { ProcessingVideo } from '../videos/video-processing-state.service';
import type { Video } from '../videos/entities/video.entity';
import { MediaArtifactsService } from './media-artifacts.service';
import { MediaProcessingError } from './media-processing.error';
import { VideoProcessor } from './video-processor';

describe('VideoProcessor', () => {
  let module: TestingModule;
  let processor: VideoProcessor;
  let state: ProcessingVideo;
  const videos = { exclusively: jest.fn() };
  const artifacts = { process: jest.fn() };
  const job = (attemptsMade = 0) =>
    ({
      name: PROCESSING_REQUESTED,
      data: {
        eventId: randomUUID(),
        videoId: randomUUID(),
        processingVersion: 1,
      },
      attemptsMade,
      stalledCounter: 0,
      opts: { attempts: 3 },
      moveToDelayed: jest.fn().mockResolvedValue(undefined),
    }) as unknown as Job<ProcessingRequestedPayload>;

  beforeEach(async () => {
    jest.resetAllMocks();
    state = {
      video: {
        id: randomUUID(),
        channelId: randomUUID(),
        processingVersion: 1,
        sizeBytes: '42',
        originalObjectKey: 'videos/accepted-video/original',
      } as Video,
      signal: new AbortController().signal,
      ready: jest.fn().mockResolvedValue(undefined),
      fail: jest.fn().mockResolvedValue(undefined),
    };
    videos.exclusively.mockImplementation(
      async (
        _id,
        _version,
        work: (value: ProcessingVideo) => Promise<void>,
      ) => {
        await work(state);
        return true;
      },
    );
    module = await Test.createTestingModule({
      providers: [
        VideoProcessor,
        { provide: VideoProcessingStateService, useValue: videos },
        { provide: MediaArtifactsService, useValue: artifacts },
      ],
    }).compile();
    processor = module.get(VideoProcessor);
  });

  // No module.init(): unit tests never register a Redis worker.
  afterEach(() => jest.restoreAllMocks());

  it('does not invoke media or finalization for an obsolete or completed generation', async () => {
    videos.exclusively.mockResolvedValue(true);
    await processor.process(job());
    expect(artifacts.process).not.toHaveBeenCalled();
    expect(state.ready).not.toHaveBeenCalled();
  });

  it('finalizes only after the complete artifact result is available', async () => {
    const result = {
      playbackObjectKey: 'private-playback',
      thumbnailObjectKey: 'private-thumbnail',
    };
    artifacts.process.mockResolvedValue(result);
    await processor.process(job());
    expect(artifacts.process).toHaveBeenCalledWith(
      {
        videoId: state.video.id,
        channelId: state.video.channelId,
        processingVersion: 1,
        sizeBytes: 42,
        originalObjectKey: state.video.originalObjectKey,
      },
      state.signal,
    );
    expect(state.ready).toHaveBeenCalledWith(result);
    expect(state.fail).not.toHaveBeenCalled();
  });

  it('defers a competing job without consuming a failed attempt', async () => {
    const current = job();
    const delayed = jest.spyOn(current, 'moveToDelayed');
    videos.exclusively.mockResolvedValue(false);
    await expect(
      processor.process(current, 'lock-token'),
    ).rejects.toBeInstanceOf(DelayedError);
    expect(delayed).toHaveBeenCalledWith(expect.any(Number), 'lock-token');
    expect(artifacts.process).not.toHaveBeenCalled();
  });

  it('rejects a missing accepted original without attempting storage access', async () => {
    state.video.originalObjectKey = null;
    await expect(processor.process(job())).rejects.toBeInstanceOf(
      UnrecoverableError,
    );
    expect(artifacts.process).not.toHaveBeenCalled();
    expect(state.fail).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'MEDIA_INVALID' }),
    );
  });

  it('retries a transient failure without marking the video terminal', async () => {
    artifacts.process.mockRejectedValue(
      new Error('secret/path?signature=private'),
    );
    await expect(processor.process(job())).rejects.toThrow(
      'Media processing could not be completed',
    );
    expect(state.fail).not.toHaveBeenCalled();
  });

  it('persists a sanitized final failure at the third attempt', async () => {
    artifacts.process.mockRejectedValue(
      new Error('secret/path?signature=private'),
    );
    await expect(processor.process(job(2))).rejects.toBeInstanceOf(
      UnrecoverableError,
    );
    expect(state.fail).toHaveBeenCalledWith({
      error: 'PROCESSING_FAILED',
      message: 'Media processing could not be completed',
      retryable: true,
    });
  });

  it.each(['MEDIA_INVALID', 'PROCESSING_RESOURCE_LIMIT'] as const)(
    'does not retry permanent %s errors',
    async (code) => {
      artifacts.process.mockRejectedValue(new MediaProcessingError(code));
      await expect(processor.process(job())).rejects.toBeInstanceOf(
        UnrecoverableError,
      );
      expect(state.fail).toHaveBeenCalledWith(
        expect.objectContaining({ error: code, retryable: false }),
      );
    },
  );

  it('counts stalled executions against the three-attempt media budget', async () => {
    const current = job(1);
    current.stalledCounter = 2;
    await expect(processor.process(current)).rejects.toBeInstanceOf(
      UnrecoverableError,
    );
    expect(artifacts.process).not.toHaveBeenCalled();
    expect(state.fail).toHaveBeenCalled();
  });

  it('sanitizes database failures before BullMQ can persist them', async () => {
    videos.exclusively.mockRejectedValue(new Error('password=private'));
    await expect(processor.process(job())).rejects.toThrow(
      'Media processing could not be completed',
    );
  });

  it('rejects an unknown job before touching persistence', async () => {
    const current = job();
    current.name = 'unexpected';
    await expect(processor.process(current)).rejects.toBeInstanceOf(
      UnrecoverableError,
    );
    expect(videos.exclusively).not.toHaveBeenCalled();
  });
});
