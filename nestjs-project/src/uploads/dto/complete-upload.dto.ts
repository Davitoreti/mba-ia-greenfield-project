import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  ArrayUnique,
  IsArray,
  IsNotEmpty,
  IsString,
  Matches,
  ValidateNested,
} from 'class-validator';
import { PartChecksumDto } from './authorize-parts.dto';

export class CompletePartDto extends PartChecksumDto {
  /** Opaque ETag returned by storage, including its quotes. */
  @IsString()
  @IsNotEmpty()
  etag: string;
}

export class CompleteUploadDto {
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(10000)
  @ArrayUnique((part: CompletePartDto) => part.partNumber)
  @ValidateNested({ each: true })
  @Type(() => CompletePartDto)
  parts: CompletePartDto[];

  /** SHA256 COMPOSITE: base64 digest of ordered binary part digests, then -N. */
  @IsString()
  @Matches(/^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=-[1-9][0-9]{0,4}$/)
  checksumSHA256: string;
}
