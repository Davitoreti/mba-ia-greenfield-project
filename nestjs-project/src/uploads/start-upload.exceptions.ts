import { DomainException } from '../common/exceptions/domain.exception';

export class InvalidUploadRequestException extends DomainException {
  constructor() {
    super(
      'VALIDATION_ERROR',
      400,
      'Idempotency-Key must contain 1 to 128 characters',
    );
  }
}
export class VideoTooLargeException extends DomainException {
  constructor() {
    super('VIDEO_TOO_LARGE', 413, 'Video exceeds 10000000000 bytes');
  }
}
export class StorageUnavailableException extends DomainException {
  constructor() {
    super('STORAGE_UNAVAILABLE', 503, 'Storage is temporarily unavailable');
  }
}
export class UploadSessionExpiredException extends DomainException {
  constructor() {
    super('UPLOAD_SESSION_EXPIRED', 410, 'Upload session has expired');
  }
}
