import { Logger, type OnModuleDestroy } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { DelayedError, Job, UnrecoverableError } from 'bullmq';
import {
  PROCESSING_REQUESTED,
  type ProcessingRequestedPayload,
} from '../processing-outbox/entities/processing-outbox.entity';
import { VIDEO_PROCESSING_QUEUE } from '../queues/queues.constants';
import { VideoProcessingStateService } from '../videos/video-processing-state.service';
import { MediaArtifactsService } from './media-artifacts.service';
import { MediaProcessingError } from './media-processing.error';

export const PROCESSING_ATTEMPTS = 3;

@Processor(VIDEO_PROCESSING_QUEUE, {
  concurrency: 1,
  maxStalledCount: PROCESSING_ATTEMPTS - 1,
})
export class VideoProcessor extends WorkerHost implements OnModuleDestroy {
  private readonly logger = new Logger(VideoProcessor.name);

  constructor(
    private readonly videos: VideoProcessingStateService,
    private readonly artifacts: MediaArtifactsService,
  ) {
    super();
  }

  async process(
    job: Job<ProcessingRequestedPayload>,
    token?: string,
  ): Promise<void> {
    if (
      job.name !== PROCESSING_REQUESTED ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        job.data?.videoId ?? '',
      ) ||
      !Number.isInteger(job.data?.processingVersion) ||
      job.data.processingVersion < 1
    )
      throw new UnrecoverableError('Invalid processing job');
    try {
      const acquired = await this.videos.exclusively(
        job.data.videoId,
        job.data.processingVersion,
        async ({ video, signal, ready, fail }) => {
          try {
            if (job.attemptsMade + job.stalledCounter >= PROCESSING_ATTEMPTS)
              throw new MediaProcessingError('PROCESSING_FAILED');
            if (!video.originalObjectKey)
              throw new MediaProcessingError('MEDIA_INVALID');
            const result = await this.artifacts.process(
              {
                videoId: video.id,
                channelId: video.channelId,
                processingVersion: video.processingVersion,
                originalObjectKey: video.originalObjectKey,
                sizeBytes: Number(video.sizeBytes),
              },
              signal,
            );
            await ready(result);
          } catch (error) {
            const failure =
              error instanceof MediaProcessingError
                ? error
                : new MediaProcessingError('PROCESSING_FAILED');
            const terminal =
              !failure.retryable ||
              job.attemptsMade + job.stalledCounter + 1 >=
                Math.min(job.opts.attempts ?? 1, PROCESSING_ATTEMPTS);
            if (terminal) {
              await fail({
                error: failure.error,
                message: failure.message,
                retryable: failure.retryable,
              });
              throw new UnrecoverableError(failure.message);
            }
            throw failure;
          }
        },
      );
      if (!acquired) {
        await job.moveToDelayed(Date.now() + 1000, token);
        throw new DelayedError();
      }
    } catch (error) {
      if (
        error instanceof DelayedError ||
        error instanceof UnrecoverableError ||
        error instanceof MediaProcessingError
      )
        throw error;
      // BullMQ persists failedReason and stacktrace, so sanitize DB errors too.
      throw new MediaProcessingError('PROCESSING_FAILED');
    }
  }

  @OnWorkerEvent('error')
  onError(): void {
    this.logger.warn('Video worker connection unavailable');
  }

  @OnWorkerEvent('failed')
  async onFailed(
    job: Job<ProcessingRequestedPayload> | undefined,
  ): Promise<void> {
    // Stalled-job exhaustion is raised by BullMQ outside process().
    if (!job || job.failedReason !== 'job stalled more than allowable limit')
      return;
    try {
      await this.videos.exclusively(
        job.data.videoId,
        job.data.processingVersion,
        async ({ fail }) => {
          const error = new MediaProcessingError('PROCESSING_FAILED');
          await fail({
            error: error.error,
            message: error.message,
            retryable: error.retryable,
          });
        },
      );
    } catch {
      this.logger.error('Could not persist terminal worker failure');
    }
  }

  async onModuleDestroy(): Promise<void> {
    // Drain media work before Nest destroys the database connection.
    await this.worker.close();
  }
}
