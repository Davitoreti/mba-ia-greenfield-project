import { IsInt, IsNotEmpty, IsString, Min, Matches } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class StartUploadDto {
  /** Original filename. @example clip.mp4 */
  @IsString()
  @IsNotEmpty()
  @Matches(/\S/u)
  originalFilename: string;

  /** Declared bytes, maximum 10000000000 (10 GB decimal). @example 1048576 */
  // The plugin infers Number, not integer; the upper bound is checked by the
  // service so oversized requests retain the domain's HTTP 413 response.
  @ApiProperty({
    type: 'integer',
    minimum: 1,
    maximum: 10_000_000_000,
    example: 1048576,
  })
  @IsInt()
  @Min(1)
  sizeBytes: number;

  /** Informational media type; actual media is checked during processing. @example video/mp4 */
  @IsString()
  @IsNotEmpty()
  @Matches(/^[^\r\n]+$/)
  contentType: string;
}
