import { Type } from 'class-transformer';
import { ApiProperty } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  ArrayUnique,
  IsArray,
  IsInt,
  IsString,
  Matches,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';

export class PartChecksumDto {
  // The Swagger plugin infers number rather than integer from IsInt.
  @ApiProperty({ type: 'integer', minimum: 1, maximum: 10000 })
  @IsInt()
  @Min(1)
  @Max(10000)
  partNumber: number;

  /** Canonical base64 SHA-256 digest of the part's bytes (32 bytes). */
  @IsString()
  @Matches(/^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/)
  checksumSHA256: string;
}

export class AuthorizePartsDto {
  /** Distinct multipart part numbers, from 1 through 10000. */
  @ApiProperty({
    type: 'array',
    items: { type: 'integer', minimum: 1, maximum: 10000 },
    minItems: 1,
    maxItems: 10000,
    uniqueItems: true,
  })
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(10000)
  @ArrayUnique()
  @IsInt({ each: true })
  @Min(1, { each: true })
  @Max(10000, { each: true })
  partNumbers: number[];

  /** Exactly one canonical SHA-256 checksum for each requested part number. */
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(10000)
  @ValidateNested({ each: true })
  @Type(() => PartChecksumDto)
  checksums: PartChecksumDto[];
}
