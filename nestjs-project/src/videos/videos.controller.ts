import { Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { JwtPayload } from '../auth/auth.types';
import { ApiErrorEnvelope } from '../common/openapi/api-error-envelope.dto';
import { VideoStatusService } from './video-status.service';
import { VideoStatusResponseDto } from './dto/video-status-response.dto';
import { VideoDeliveryService } from './video-delivery.service';
import { VideoPlaybackAuthorizationResponseDto } from './dto/video-playback-authorization-response.dto';
import { VideoDownloadAuthorizationResponseDto } from './dto/video-download-authorization-response.dto';

@ApiTags('videos')
@ApiBearerAuth('access-token')
@Controller('videos')
export class VideosController {
  constructor(
    private readonly status: VideoStatusService,
    private readonly delivery: VideoDeliveryService,
  ) {}

  @Post(':publicId/playback-authorizations')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Authorize private video playback',
    description:
      'Reauthorizes the owner of a ready video and returns a capability valid for up to 15 minutes for its faststart H.264/AAC MP4 derivative. Send Range directly to storage for 206/Content-Range or 416; the API does not proxy media bytes. The URL is a temporary capability and must not be logged; logout does not revoke it.',
  })
  @ApiParam({
    name: 'publicId',
    schema: { type: 'string', pattern: '^[A-Za-z0-9_-]{12}$' },
  })
  @ApiResponse({ status: 200, type: VideoPlaybackAuthorizationResponseDto })
  @ApiResponse({
    status: 401,
    description: 'Authentication required',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'VIDEO_NOT_FOUND',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'VIDEO_NOT_READY',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 503,
    description: 'STORAGE_UNAVAILABLE',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 429,
    description: 'Rate limit exceeded',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async playbackAuthorization(
    @CurrentUser() user: JwtPayload,
    @Param('publicId') publicId: string,
  ): Promise<VideoPlaybackAuthorizationResponseDto> {
    const authorization = await this.delivery.authorize(
      user.sub,
      publicId,
      'playback',
    );
    return {
      publicId,
      url: authorization.url,
      expiresAt: authorization.expiresAt,
      contentType: 'video/mp4',
    };
  }

  @Post(':publicId/download-authorizations')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Authorize private original download',
    description:
      'Reauthorizes the owner of a ready video and returns a capability valid for up to 15 minutes for the validated original, with a sanitized attachment filename. Download directly from storage; the API does not proxy bytes. Original and playback derivative are retained while the video exists. Never log this URL; logout does not revoke an issued capability.',
  })
  @ApiParam({
    name: 'publicId',
    schema: { type: 'string', pattern: '^[A-Za-z0-9_-]{12}$' },
  })
  @ApiResponse({ status: 200, type: VideoDownloadAuthorizationResponseDto })
  @ApiResponse({
    status: 401,
    description: 'Authentication required',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'VIDEO_NOT_FOUND',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'VIDEO_NOT_READY',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 503,
    description: 'STORAGE_UNAVAILABLE',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 429,
    description: 'Rate limit exceeded',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async downloadAuthorization(
    @CurrentUser() user: JwtPayload,
    @Param('publicId') publicId: string,
  ): Promise<VideoDownloadAuthorizationResponseDto> {
    const authorization = await this.delivery.authorize(
      user.sub,
      publicId,
      'original',
    );
    return {
      publicId,
      url: authorization.url,
      expiresAt: authorization.expiresAt,
    };
  }

  @Get(':publicId/processing')
  @ApiOperation({
    summary: 'Get owned video processing status',
    description:
      'Returns persisted technical status and sanitized metadata/errors. Public identity does not grant access; other owners and missing videos are indistinguishable.',
  })
  @ApiParam({
    name: 'publicId',
    schema: { type: 'string', pattern: '^[A-Za-z0-9_-]{12}$' },
  })
  @ApiResponse({ status: 200, type: VideoStatusResponseDto })
  @ApiResponse({
    status: 401,
    description: 'Authentication required',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'VIDEO_NOT_FOUND',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 429,
    description: 'Rate limit exceeded',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async processing(
    @CurrentUser() user: JwtPayload,
    @Param('publicId') publicId: string,
  ): Promise<VideoStatusResponseDto> {
    return this.status.get(user.sub, publicId);
  }
}
