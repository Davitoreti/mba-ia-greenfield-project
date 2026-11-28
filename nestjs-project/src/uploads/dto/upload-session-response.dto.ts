import { ApiProperty } from '@nestjs/swagger';

export class UploadSessionResponseDto {
  @ApiProperty({ format: 'uuid' }) videoId: string;
  @ApiProperty({ example: 'Abcd1234_-xy', minLength: 12, maxLength: 12 })
  publicId: string;
  @ApiProperty({ format: 'uuid' }) uploadSessionId: string;
  @ApiProperty({ example: 'uploading' }) status: string;
  @ApiProperty({ type: String, format: 'date-time' }) expiresAt: Date;
}
