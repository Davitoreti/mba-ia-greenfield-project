export const ACTIVE_UPLOAD_STATUSES = [
  'initiating',
  'uploading',
  'completing',
] as const;
export const MAX_ACTIVE_UPLOAD_SESSIONS = 2;
export const UPLOAD_SESSION_LIFETIME_MS = 24 * 60 * 60 * 1000;
export type UploadSessionStatus =
  | (typeof ACTIVE_UPLOAD_STATUSES)[number]
  | 'completed'
  | 'aborted'
  | 'expired'
  | 'rejected';

export interface ReserveUploadSession {
  videoId: string;
  ownerId: string;
  idempotencyKey: string;
  requestFingerprint: string;
  objectKey: string;
  declaredSizeBytes: string;
  expiresAt?: Date;
}
