import type { ProcessingError } from '../videos/video.types';

export class MediaProcessingError extends Error implements ProcessingError {
  constructor(
    public readonly error: ProcessingError['error'],
    public readonly retryable = error === 'PROCESSING_FAILED',
  ) {
    super(
      error === 'MEDIA_INVALID'
        ? 'Media could not be validated'
        : error === 'PROCESSING_RESOURCE_LIMIT'
          ? 'Media processing exceeded its resource limit'
          : 'Media processing could not be completed',
    );
    this.name = 'MediaProcessingError';
  }
}
