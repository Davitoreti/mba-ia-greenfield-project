import { ApiProperty } from '@nestjs/swagger';
import type { ProcessingError, TechnicalStatus } from '../video.types';

export class VideoMetadataDto {
  @ApiProperty() container: string;
  @ApiProperty() videoCodec: string;
  @ApiProperty({ type: String, nullable: true }) audioCodec: string | null;
  @ApiProperty() width: number;
  @ApiProperty() height: number;
  @ApiProperty({ type: Number, nullable: true }) durationSeconds: number | null;
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Decimal byte count',
  })
  sizeBytes: string | null;
}

export class VideoProcessingErrorDto {
  @ApiProperty({
    enum: ['MEDIA_INVALID', 'PROCESSING_RESOURCE_LIMIT', 'PROCESSING_FAILED'],
  })
  error: ProcessingError['error'];
  @ApiProperty() message: string;
  @ApiProperty() retryable: boolean;
}

export class VideoStatusResponseDto {
  @ApiProperty({ pattern: '^[A-Za-z0-9_-]{12}$' }) publicId: string;
  @ApiProperty({ enum: ['uploading', 'processing', 'ready', 'error'] })
  status: TechnicalStatus;
  @ApiProperty({ type: VideoMetadataDto, nullable: true })
  metadata: VideoMetadataDto | null;
  @ApiProperty({ type: VideoProcessingErrorDto, nullable: true })
  error: VideoProcessingErrorDto | null;
}
