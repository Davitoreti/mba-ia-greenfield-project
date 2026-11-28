import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  OneToMany,
  PrimaryGeneratedColumn,
  Unique,
  UpdateDateColumn,
} from 'typeorm';
import { Channel } from '../../channels/entities/channel.entity';
import { UploadSession } from '../../uploads/entities/upload-session.entity';
import { ProcessingOutbox } from '../../processing-outbox/entities/processing-outbox.entity';
import type {
  MediaMetadata,
  ProcessingError,
  TechnicalStatus,
} from '../video.types';

@Entity('videos')
@Unique('UQ_videos_public_id', ['publicId'])
@Index('IDX_videos_channel', ['channelId'])
@Index('IDX_videos_reconciliation', ['technicalStatus', 'updatedAt'])
@Check('CHK_videos_public_id', `"public_id" ~ '^[A-Za-z0-9_-]{12}$'`)
@Check('CHK_videos_title', `length(btrim("title")) > 0`)
@Check('CHK_videos_editorial_status', `"editorial_status" = 'draft'`)
@Check(
  'CHK_videos_technical_status',
  `"technical_status" IN ('uploading', 'processing', 'ready', 'error')`,
)
@Check('CHK_videos_size', `"size_bytes" BETWEEN 1 AND 10000000000`)
@Check(
  'CHK_videos_duration',
  `"duration_seconds" > 0 AND "duration_seconds" < 'Infinity'::float8`,
)
@Check('CHK_videos_version', `"processing_version" >= 1`)
export class Video {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'public_id', type: 'varchar', length: 12 }) publicId: string;
  @Column({ name: 'channel_id', type: 'uuid' }) channelId: string;
  @Column({ type: 'varchar', length: 255 }) title: string;
  @Column({ name: 'editorial_status', type: 'varchar', default: 'draft' })
  editorialStatus: 'draft';
  @Column({ name: 'technical_status', type: 'varchar', default: 'uploading' })
  technicalStatus: TechnicalStatus;
  @Column({ name: 'original_filename', type: 'text' }) originalFilename: string;
  @Column({ name: 'original_object_key', type: 'text', nullable: true })
  originalObjectKey: string | null;
  @Column({ name: 'playback_object_key', type: 'text', nullable: true })
  playbackObjectKey: string | null;
  @Column({ name: 'thumbnail_object_key', type: 'text', nullable: true })
  thumbnailObjectKey: string | null;
  // PostgreSQL bigint is represented as a decimal string, never a 32-bit integer.
  @Column({ name: 'size_bytes', type: 'bigint', nullable: true }) sizeBytes:
    | string
    | null;
  @Column({
    name: 'duration_seconds',
    type: 'double precision',
    nullable: true,
  })
  durationSeconds: number | null;
  @Column({ name: 'media_metadata', type: 'jsonb', nullable: true })
  mediaMetadata: MediaMetadata | null;
  @Column({ name: 'processing_error', type: 'jsonb', nullable: true })
  processingError: ProcessingError | null;
  @Column({ name: 'processing_version', type: 'integer', default: 1 })
  processingVersion: number;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
  @ManyToOne(() => Channel, (channel) => channel.videos, {
    onDelete: 'RESTRICT',
  })
  @JoinColumn({ name: 'channel_id' })
  channel: Channel;
  @OneToMany(() => UploadSession, (session) => session.video)
  uploadSessions: UploadSession[];
  @OneToMany(() => ProcessingOutbox, (event) => event.video)
  processingEvents: ProcessingOutbox[];
}
