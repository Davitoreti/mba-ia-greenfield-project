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
} from 'typeorm';
import { Video } from '../../videos/entities/video.entity';

export const PROCESSING_REQUESTED = 'video.processing.requested' as const;
export interface ProcessingRequestedPayload {
  eventId: string;
  videoId: string;
  processingVersion: number;
}

@Entity('processing_outbox')
@Unique('UQ_processing_outbox_generation', [
  'videoId',
  'processingVersion',
  'eventType',
])
@Index('IDX_processing_outbox_pending', ['availableAt'], {
  where: '"published_at" IS NULL',
})
@Check('CHK_processing_outbox_version', `"processing_version" >= 1`)
@Check('CHK_processing_outbox_attempts', `"publish_attempts" >= 0`)
@Check(
  'CHK_processing_outbox_event',
  `"event_type" = 'video.processing.requested'`,
)
export class ProcessingOutbox {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ name: 'video_id', type: 'uuid' }) videoId: string;
  @Column({ name: 'processing_version', type: 'integer' })
  processingVersion: number;
  @Column({ name: 'event_type', type: 'varchar' })
  eventType: typeof PROCESSING_REQUESTED;
  @Column({ type: 'jsonb' }) payload: ProcessingRequestedPayload;
  @Column({
    name: 'available_at',
    type: 'timestamptz',
    default: () => 'CURRENT_TIMESTAMP',
  })
  availableAt: Date;
  @Column({ name: 'lease_until', type: 'timestamptz', nullable: true })
  leaseUntil: Date | null;
  @Column({ name: 'published_at', type: 'timestamptz', nullable: true })
  publishedAt: Date | null;
  @Column({ name: 'publish_attempts', type: 'integer', default: 0 })
  publishAttempts: number;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
  @ManyToOne(() => Video, (video) => video.processingEvents, {
    onDelete: 'RESTRICT',
  })
  @JoinColumn({ name: 'video_id' })
  video: Video;
}
