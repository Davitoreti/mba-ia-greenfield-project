import { ApiProperty } from '@nestjs/swagger';

export class PartAuthorizationDto {
  @ApiProperty({ type: 'integer', minimum: 1, maximum: 10000 })
  partNumber: number;
  @ApiProperty({
    description:
      'Temporary direct PUT URL. Preserve the signed host; do not log this URL.',
  })
  url: string;
  @ApiProperty({
    type: 'object',
    additionalProperties: { type: 'string' },
    description:
      'Send x-amz-checksum-sha256 exactly as returned. Browser requests omit credentials.',
  })
  headers: Record<string, string>;
  @ApiProperty({
    type: String,
    format: 'date-time',
    description: 'At most 15 minutes and never beyond session expiry.',
  })
  expiresAt: Date;
}

export class AuthorizePartsResponseDto {
  @ApiProperty({ type: [PartAuthorizationDto] }) parts: PartAuthorizationDto[];
}
