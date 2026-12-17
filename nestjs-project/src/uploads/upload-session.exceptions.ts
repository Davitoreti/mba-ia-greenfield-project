import { DomainException } from '../common/exceptions/domain.exception';

export class UploadSessionNotFoundException extends DomainException {
  constructor() {
    super('UPLOAD_SESSION_NOT_FOUND', 404, 'Upload session not found');
  }
}

export class UploadStateConflictException extends DomainException {
  constructor() {
    super('UPLOAD_STATE_CONFLICT', 409, 'Upload session is not active');
  }
}

export class UploadPartsInvalidException extends DomainException {
  constructor() {
    super('UPLOAD_PARTS_INVALID', 400, 'Invalid upload parts or checksums');
  }
}

export class UploadIntegrityMismatchException extends DomainException {
  constructor() {
    super(
      'UPLOAD_INTEGRITY_MISMATCH',
      422,
      'Upload integrity verification failed',
    );
  }
}

export class UploadSessionLimitException extends DomainException {
  constructor() {
    super('UPLOAD_SESSION_LIMIT', 409, 'Active upload session limit reached');
  }
}
export class IdempotencyConflictException extends DomainException {
  constructor() {
    super(
      'IDEMPOTENCY_CONFLICT',
      409,
      'Idempotency key was used for another request',
    );
  }
}
