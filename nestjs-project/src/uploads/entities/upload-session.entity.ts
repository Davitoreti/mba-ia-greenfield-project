import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  Unique,
  UpdateDateColumn,
} from 'typeorm';
import { Video } from '../../videos/entities/video.entity';
import { User } from '../../users/entities/user.entity';
import type { UploadSessionStatus } from '../upload-session.types';

@Entity('upload_sessions')
@Unique('UQ_upload_sessions_owner_key', ['ownerId', 'idempotencyKey'])
@Index('IDX_upload_sessions_owner_status', ['ownerId', 'status'])
@Index('IDX_upload_sessions_expiry', ['status', 'expiresAt'])
@Check(
  'CHK_upload_sessions_size',
  `"declared_size_bytes" BETWEEN 1 AND 10000000000`,
)
@Check(
  'CHK_upload_sessions_status',
  `"status" IN ('initiating', 'uploading', 'completing', 'completed', 'aborted', 'expired', 'rejected')`,
)
@Check('CHK_upload_sessions_checksum', `"checksum_algorithm" = 'SHA256'`)
@Check('CHK_upload_sessions_key', `length("idempotency_key") > 0`)
export class UploadSession {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'video_id', type: 'uuid' }) videoId: string;
  @Column({ name: 'owner_id', type: 'uuid' }) ownerId: string;
  @Column({ name: 'idempotency_key', type: 'varchar', length: 128 })
  idempotencyKey: string;
  @Column({ name: 'request_fingerprint', type: 'text' })
  requestFingerprint: string;
  @Column({ name: 'storage_upload_id', type: 'text', nullable: true })
  storageUploadId: string | null;
  @Column({ name: 'object_key', type: 'text' }) objectKey: string;
  @Column({ name: 'declared_size_bytes', type: 'bigint' })
  declaredSizeBytes: string;
  @Column({ type: 'varchar', default: 'initiating' })
  status: UploadSessionStatus;
  @Column({ name: 'checksum_algorithm', type: 'text', default: 'SHA256' })
  checksumAlgorithm: 'SHA256';
  @Column({ name: 'checksum_value', type: 'text', nullable: true })
  checksumValue: string | null;
  @Column({ name: 'expires_at', type: 'timestamptz' }) expiresAt: Date;
  @Column({ name: 'completed_at', type: 'timestamptz', nullable: true })
  completedAt: Date | null;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
  @ManyToOne(() => Video, (video) => video.uploadSessions, {
    onDelete: 'RESTRICT',
  })
  @JoinColumn({ name: 'video_id' })
  video: Video;
  @ManyToOne(() => User, (user) => user.uploadSessions, {
    onDelete: 'RESTRICT',
  })
  @JoinColumn({ name: 'owner_id' })
  owner: User;
}
