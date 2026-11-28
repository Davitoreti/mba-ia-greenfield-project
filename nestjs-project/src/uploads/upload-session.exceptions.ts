import { DomainException } from '../common/exceptions/domain.exception';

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
