import { ApiProperty } from '@nestjs/swagger';

export class VideoDownloadAuthorizationResponseDto {
  @ApiProperty({ pattern: '^[A-Za-z0-9_-]{12}$' }) publicId: string;
  @ApiProperty({
    format: 'uri',
    description: 'Private original attachment capability; never log this URL.',
  })
  url: string;
  @ApiProperty({ type: String, format: 'date-time' }) expiresAt: Date;
}
