import { Injectable } from '@nestjs/common';
import { VideosService } from './videos.service';
import type { VideoStatusResponseDto } from './dto/video-status-response.dto';
import type { ProcessingError } from './video.types';

const PROCESSING_MESSAGES: Record<ProcessingError['error'], string> = {
  MEDIA_INVALID: 'Media cannot be processed',
  PROCESSING_RESOURCE_LIMIT: 'Processing resource limit reached',
  PROCESSING_FAILED: 'Video processing failed',
};

@Injectable()
export class VideoStatusService {
  constructor(private readonly videos: VideosService) {}

  async get(
    ownerId: string,
    publicId: string,
  ): Promise<VideoStatusResponseDto> {
    const video = await this.videos.findOwnedByPublicId(ownerId, publicId);
    const metadata = video.mediaMetadata;
    const failure = video.processingError;
    const code = failure?.error;
    const safeCode =
      code && Object.hasOwn(PROCESSING_MESSAGES, code)
        ? code
        : 'PROCESSING_FAILED';
    return {
      publicId: video.publicId,
      status: video.technicalStatus,
      metadata: metadata
        ? {
            container: metadata.container,
            videoCodec: metadata.videoCodec,
            audioCodec: metadata.audioCodec,
            width: metadata.width,
            height: metadata.height,
            durationSeconds: video.durationSeconds,
            sizeBytes: video.sizeBytes,
          }
        : null,
      error:
        video.technicalStatus === 'error' && failure
          ? {
              error: safeCode,
              message: PROCESSING_MESSAGES[safeCode],
              retryable:
                code === 'PROCESSING_FAILED' && failure.retryable === true,
            }
          : null,
    };
  }
}
