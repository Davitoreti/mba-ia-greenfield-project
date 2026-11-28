import { Body, Controller, Headers, Post, Res } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOperation,
  ApiResponse,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { JwtPayload } from '../auth/auth.types';
import { ApiErrorEnvelope } from '../common/openapi/api-error-envelope.dto';
import { StartUploadDto } from './dto/start-upload.dto';
import { UploadSessionResponseDto } from './dto/upload-session-response.dto';
import { StartUploadService } from './start-upload.service';

@ApiTags('videos')
@ApiBearerAuth('access-token')
@Controller('videos/upload-sessions')
export class UploadsController {
  constructor(private readonly startUpload: StartUploadService) {}

  @Post()
  @ApiOperation({
    summary: 'Start a resumable video upload',
    description:
      'Reserves a draft and SHA256 / COMPOSITE multipart upload for 24 hours. Bytes go directly to storage. Same owner/key/payload returns the original identity, including after interruption.',
  })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    schema: { type: 'string', minLength: 1, maxLength: 128 },
    example: 'upload-clip-001',
  })
  @ApiResponse({
    status: 201,
    description: 'Draft and upload session created',
    type: UploadSessionResponseDto,
  })
  @ApiResponse({
    status: 200,
    description: 'Existing upload session, same identity',
    type: UploadSessionResponseDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Invalid body or Idempotency-Key',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 401,
    description: 'Authentication required',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'VIDEO_NOT_FOUND: owner channel unavailable',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'IDEMPOTENCY_CONFLICT or UPLOAD_SESSION_LIMIT',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 410,
    description: 'UPLOAD_SESSION_EXPIRED: incomplete reservation expired',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 413,
    description: 'VIDEO_TOO_LARGE: limit is 10000000000 bytes',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 429,
    description: 'Rate limit exceeded',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 503,
    description: 'STORAGE_UNAVAILABLE: retry with the same key and payload',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async create(
    @CurrentUser() user: JwtPayload,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: StartUploadDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<UploadSessionResponseDto> {
    const result = await this.startUpload.start(user.sub, key, body);
    response.status(result.created ? 201 : 200);
    return result.response;
  }
}
