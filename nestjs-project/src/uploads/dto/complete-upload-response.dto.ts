import { ApiProperty } from '@nestjs/swagger';

export class CompleteUploadResponseDto {
  @ApiProperty({ format: 'uuid' }) videoId: string;
  @ApiProperty() publicId: string;
  @ApiProperty({ enum: ['processing', 'ready', 'error'] })
  status: 'processing' | 'ready' | 'error';
}
