export const VIDEO_MAX_SIZE_BYTES = 10_000_000_000;
export const PUBLIC_ID_ATTEMPTS = 5;
export const PUBLIC_ID_GENERATOR = Symbol('PUBLIC_ID_GENERATOR');

export type TechnicalStatus = 'uploading' | 'processing' | 'ready' | 'error';

export interface MediaMetadata {
  container: string;
  videoCodec: string;
  audioCodec: string | null;
  width: number;
  height: number;
}

export interface ProcessingError {
  error: 'MEDIA_INVALID' | 'PROCESSING_RESOURCE_LIMIT' | 'PROCESSING_FAILED';
  message: string;
  retryable: boolean;
}
