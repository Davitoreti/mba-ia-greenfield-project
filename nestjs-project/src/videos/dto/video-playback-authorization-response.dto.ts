import { ApiProperty } from '@nestjs/swagger';

export class VideoPlaybackAuthorizationResponseDto {
  @ApiProperty({ pattern: '^[A-Za-z0-9_-]{12}$' }) publicId: string;
  @ApiProperty({
    format: 'uri',
    description: 'Private storage capability; never log this URL.',
  })
  url: string;
  @ApiProperty({
    type: String,
    format: 'date-time',
    description: 'Expires within 15 minutes.',
  })
  expiresAt: Date;
  @ApiProperty({ enum: ['video/mp4'] }) contentType: 'video/mp4';
}
