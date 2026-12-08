import { DomainException } from '../common/exceptions/domain.exception';

export class VideoNotFoundException extends DomainException {
  constructor() {
    super('VIDEO_NOT_FOUND', 404, 'Video not found');
  }
}

export class VideoStateConflictException extends DomainException {
  constructor() {
    super(
      'UPLOAD_STATE_CONFLICT',
      409,
      'Video state conflicts with this operation',
    );
  }
}

export class PublicIdExhaustedException extends Error {
  constructor() {
    super('Could not allocate a unique video identity');
  }
}

export class VideoNotReadyException extends DomainException {
  constructor() {
    super('VIDEO_NOT_READY', 409, 'Video is not ready');
  }
}
