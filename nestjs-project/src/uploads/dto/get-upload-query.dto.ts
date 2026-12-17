import { Type } from 'class-transformer';
import { IsInt, IsOptional, Max, Min } from 'class-validator';

export class GetUploadQueryDto {
  /** Exclusive part-number cursor returned by the preceding page. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(10000)
  partNumberMarker?: number;
}
