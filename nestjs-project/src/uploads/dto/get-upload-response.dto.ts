import { ApiProperty } from '@nestjs/swagger';
import { UploadSessionResponseDto } from './upload-session-response.dto';

export class UploadPartResponseDto {
  @ApiProperty({ type: 'integer', minimum: 1, maximum: 10000 })
  partNumber: number;
  @ApiProperty({ type: 'integer', minimum: 0 }) sizeBytes: number;
  @ApiProperty() etag: string;
  @ApiProperty({ description: 'Base64 SHA-256 checksum of this part.' })
  checksumSHA256: string;
}

export class GetUploadResponseDto extends UploadSessionResponseDto {
  @ApiProperty({ type: [UploadPartResponseDto] })
  parts: UploadPartResponseDto[];
  @ApiProperty({
    type: 'integer',
    nullable: true,
    description: 'Exclusive cursor for the next page; null when exhausted.',
  })
  nextPartNumberMarker: number | null;
}
