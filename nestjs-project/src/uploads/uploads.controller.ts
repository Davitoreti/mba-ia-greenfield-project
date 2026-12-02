import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOperation,
  ApiParam,
  ApiQuery,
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
import { GetUploadService } from './get-upload.service';
import { GetUploadQueryDto } from './dto/get-upload-query.dto';
import { GetUploadResponseDto } from './dto/get-upload-response.dto';
import { AuthorizePartsDto } from './dto/authorize-parts.dto';
import { AuthorizePartsResponseDto } from './dto/authorize-parts-response.dto';
import { AuthorizePartsService } from './authorize-parts.service';
import { AbortUploadService } from './abort-upload.service';
import { CompleteUploadService } from './complete-upload.service';
import { CompleteUploadDto } from './dto/complete-upload.dto';
import { CompleteUploadResponseDto } from './dto/complete-upload-response.dto';

@ApiTags('videos')
@ApiBearerAuth('access-token')
@Controller('videos/upload-sessions')
export class UploadsController {
  constructor(
    private readonly startUpload: StartUploadService,
    private readonly getUpload: GetUploadService,
    private readonly authorizeParts: AuthorizePartsService,
    private readonly abortUpload: AbortUploadService,
    private readonly completeUpload: CompleteUploadService,
  ) {}

  @Post(':uploadSessionId/completion')
  @HttpCode(202)
  @ApiOperation({
    summary: 'Complete an owned multipart upload',
    description:
      'Verifies provider parts, SHA256 COMPOSITE and actual size before atomically accepting the original and recording a durable processing intention. Redis is not required. Repeating completion preserves identity; ready results return 200.',
  })
  @ApiParam({ name: 'uploadSessionId', format: 'uuid' })
  @ApiResponse({ status: 202, type: CompleteUploadResponseDto })
  @ApiResponse({ status: 200, type: CompleteUploadResponseDto })
  @ApiResponse({
    status: 400,
    description: 'Validation or UPLOAD_PARTS_INVALID',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 401,
    description: 'Authentication required',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'UPLOAD_SESSION_NOT_FOUND',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'UPLOAD_STATE_CONFLICT',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 410,
    description: 'UPLOAD_SESSION_EXPIRED',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 413,
    description: 'VIDEO_TOO_LARGE',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 422,
    description: 'UPLOAD_INTEGRITY_MISMATCH',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 429,
    description: 'Rate limit exceeded',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 503,
    description: 'STORAGE_UNAVAILABLE',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async complete(
    @CurrentUser() user: JwtPayload,
    @Param('uploadSessionId', new ParseUUIDPipe()) uploadSessionId: string,
    @Body() body: CompleteUploadDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<CompleteUploadResponseDto> {
    const result = await this.completeUpload.complete(
      user.sub,
      uploadSessionId,
      body,
    );
    response.status(result.status === 'ready' ? 200 : 202);
    return result;
  }

  @Delete(':uploadSessionId')
  @HttpCode(204)
  @ApiOperation({
    summary: 'Abort an owned upload session',
    description:
      'Persists cancellation before removing pending multipart data. Repeated aborts are safe and preserve the draft. A completion already claimed cannot be cancelled. Storage failures retain durable cleanup intent for retry.',
  })
  @ApiParam({ name: 'uploadSessionId', format: 'uuid' })
  @ApiResponse({
    status: 204,
    description: 'Multipart removed; draft preserved',
  })
  @ApiResponse({
    status: 400,
    description: 'Invalid UUID',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 401,
    description: 'Authentication required',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'UPLOAD_SESSION_NOT_FOUND',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'UPLOAD_STATE_CONFLICT',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 429,
    description: 'Rate limit exceeded',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 503,
    description: 'STORAGE_UNAVAILABLE',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async abort(
    @CurrentUser() user: JwtPayload,
    @Param('uploadSessionId', new ParseUUIDPipe()) uploadSessionId: string,
  ): Promise<void> {
    await this.abortUpload.abort(user.sub, uploadSessionId);
  }

  @Post(':uploadSessionId/part-authorizations')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Authorize or renew direct part uploads',
    description:
      'Signs distinct parts of an owned active session for at most 15 minutes, bounded by session expiry. Send bytes directly to storage with the returned checksum headers and unchanged host; browser requests omit credentials. Renewal preserves received parts and session identity.',
  })
  @ApiParam({ name: 'uploadSessionId', format: 'uuid' })
  @ApiResponse({ status: 200, type: AuthorizePartsResponseDto })
  @ApiResponse({
    status: 400,
    description:
      'Invalid UUID, distinct part numbers or canonical SHA-256 checksums',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 401,
    description: 'Authentication required',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'UPLOAD_SESSION_NOT_FOUND',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'UPLOAD_STATE_CONFLICT',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 410,
    description: 'UPLOAD_SESSION_EXPIRED',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 429,
    description: 'Rate limit exceeded',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 503,
    description: 'STORAGE_UNAVAILABLE',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async authorize(
    @CurrentUser() user: JwtPayload,
    @Param('uploadSessionId', new ParseUUIDPipe()) uploadSessionId: string,
    @Body() body: AuthorizePartsDto,
  ): Promise<AuthorizePartsResponseDto> {
    return this.authorizeParts.authorize(user.sub, uploadSessionId, body);
  }

  @Get(':uploadSessionId')
  @ApiOperation({
    summary: 'Resume an owned upload session',
    description:
      'Reads persistent session identity and a page of parts received by storage, including base64 SHA-256 checksums. Follow nextPartNumberMarker until null. Other owners receive the same 404 as missing sessions.',
  })
  @ApiParam({ name: 'uploadSessionId', format: 'uuid' })
  @ApiQuery({
    name: 'partNumberMarker',
    required: false,
    schema: { type: 'integer', minimum: 0, maximum: 10000 },
    description: 'Exclusive part-number cursor from the preceding page.',
  })
  @ApiResponse({ status: 200, type: GetUploadResponseDto })
  @ApiResponse({
    status: 400,
    description: 'Invalid session UUID or part-number cursor',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 401,
    description: 'Authentication required',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'UPLOAD_SESSION_NOT_FOUND: missing session or another owner',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 410,
    description: 'UPLOAD_SESSION_EXPIRED: owned session has expired',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 429,
    description: 'Rate limit exceeded',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 503,
    description: 'STORAGE_UNAVAILABLE: parts cannot be read reliably',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async get(
    @CurrentUser() user: JwtPayload,
    @Param('uploadSessionId', new ParseUUIDPipe()) uploadSessionId: string,
    @Query() query: GetUploadQueryDto,
  ): Promise<GetUploadResponseDto> {
    return this.getUpload.get(
      user.sub,
      uploadSessionId,
      query.partNumberMarker,
    );
  }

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
