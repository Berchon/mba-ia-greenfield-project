import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Logger,
  Param,
  ParseUUIDPipe,
  Post,
  Res,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiHeader,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import type { JwtPayload } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Public } from '../auth/decorators/public.decorator';
import { ApiErrorEnvelope } from '../common/openapi/api-error-envelope.dto';
import { CompleteUploadDto } from './dto/complete-upload.dto';
import { InitiateUploadDto } from './dto/initiate-upload.dto';
import { PresignPartDto } from './dto/presign-part.dto';
import {
  CompleteUploadResponseDto,
  InitiateUploadResponseDto,
  ListUploadPartsResponseDto,
  PresignPartResponseDto,
  PublicVideoResponseDto,
  VideoStatusResponseDto,
} from './dto/video-responses.dto';
import { pipeStreamToResponse } from './stream-response.util';
import { VideosService } from './videos.service';

const THUMBNAIL_CACHE_CONTROL = 'public, max-age=86400';

@ApiTags('videos')
@Controller('videos')
export class VideosController {
  private readonly logger = new Logger(VideosController.name);

  constructor(private readonly videosService: VideosService) {}

  @Post('uploads/init')
  @HttpCode(HttpStatus.CREATED)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Initiate multipart video upload',
    description:
      'Pre-registers a DRAFT video record with a unique shortCode and initiates an S3/MinIO multipart upload for files up to 10 GiB.',
  })
  @ApiBody({ type: InitiateUploadDto })
  @ApiResponse({
    status: 201,
    description: 'Multipart upload initiated and draft video created',
    type: InitiateUploadResponseDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'Authenticated user has no associated channel',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 503,
    description: 'Unique short code generation failed after max retries',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async initiateUpload(
    @CurrentUser() user: JwtPayload,
    @Body() dto: InitiateUploadDto,
  ): Promise<InitiateUploadResponseDto> {
    return this.videosService.initiateUpload(user.sub, dto);
  }

  @Post(':id/uploads/parts')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { ttl: 60_000, limit: 1200 } })
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Presign multipart upload part URL',
    description:
      'Generates a presigned S3/MinIO PUT URL for uploading a single video chunk directly to object storage.',
  })
  @ApiParam({ name: 'id', format: 'uuid', description: 'Video ID' })
  @ApiBody({ type: PresignPartDto })
  @ApiResponse({
    status: 200,
    description: 'Presigned part URL generated',
    type: PresignPartResponseDto,
  })
  @ApiResponse({
    status: 400,
    description:
      'Validation failed or partNumber exceeds allowed range for declared fileSize',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 403,
    description: 'Authenticated user does not own the video channel',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Video is not in DRAFT status with an active upload',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async presignUploadPart(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: JwtPayload,
    @Body() dto: PresignPartDto,
  ): Promise<PresignPartResponseDto> {
    return this.videosService.presignUploadPart(id, user.sub, dto);
  }

  @Get(':id/uploads/parts')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { ttl: 60_000, limit: 120 } })
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'List uploaded multipart parts',
    description:
      'Lists already-uploaded parts from object storage so clients can resume interrupted uploads.',
  })
  @ApiParam({ name: 'id', format: 'uuid', description: 'Video ID' })
  @ApiResponse({
    status: 200,
    description: 'Uploaded multipart parts retrieved',
    type: ListUploadPartsResponseDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 403,
    description: 'Authenticated user does not own the video channel',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Video is not in DRAFT status with an active upload',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async listUploadParts(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: JwtPayload,
  ): Promise<ListUploadPartsResponseDto> {
    return this.videosService.listUploadParts(id, user.sub);
  }

  @Post(':id/uploads/complete')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Complete multipart video upload',
    description:
      'Assembles multipart parts in object storage, transitions the video to PROCESSING, and enqueues background processing. Idempotent when already PROCESSING or READY.',
  })
  @ApiParam({ name: 'id', format: 'uuid', description: 'Video ID' })
  @ApiBody({ type: CompleteUploadDto })
  @ApiResponse({
    status: 202,
    description: 'Upload completed and video processing accepted',
    type: CompleteUploadResponseDto,
  })
  @ApiResponse({
    status: 400,
    description:
      'Validation failed, object storage rejected completion, or assembled object exceeded 10 GiB',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 403,
    description: 'Authenticated user does not own the video channel',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Video status does not allow upload completion',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async completeUpload(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: JwtPayload,
    @Body() dto: CompleteUploadDto,
  ): Promise<CompleteUploadResponseDto> {
    return this.videosService.completeUpload(id, user.sub, dto);
  }

  @Post(':id/uploads/abort')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Abort multipart video upload',
    description:
      'Aborts the active S3/MinIO multipart upload and deletes the DRAFT video record.',
  })
  @ApiParam({ name: 'id', format: 'uuid', description: 'Video ID' })
  @ApiResponse({
    status: 204,
    description: 'Multipart upload aborted and draft video removed',
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 403,
    description: 'Authenticated user does not own the video channel',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Only DRAFT videos can be aborted',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async abortUpload(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: JwtPayload,
  ): Promise<void> {
    return this.videosService.abortUpload(id, user.sub);
  }

  @Get(':id/status')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { ttl: 60_000, limit: 120 } })
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Get owner video processing status',
    description:
      'Returns the current upload/processing lifecycle status, extracted metadata, and delivery URLs for a video owned by the authenticated user.',
  })
  @ApiParam({ name: 'id', format: 'uuid', description: 'Video ID' })
  @ApiResponse({
    status: 200,
    description: 'Video status retrieved',
    type: VideoStatusResponseDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 403,
    description: 'Authenticated user does not own the video channel',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async getVideoStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: JwtPayload,
  ): Promise<VideoStatusResponseDto> {
    return this.videosService.getVideoStatus(id, user.sub);
  }

  @Public()
  @Get(':shortCode/stream')
  @Throttle({ default: { ttl: 60_000, limit: 600 } })
  @ApiOperation({
    summary: 'Stream a READY video via HTTP Byte-Range',
    description:
      'Streams a READY video publicly. Returns 206 Partial Content when a valid RFC 9110 Range header is supplied, or 200 OK with the full stream when omitted.',
  })
  @ApiParam({
    name: 'shortCode',
    description: 'Unique 11-character video short code',
    example: 'dQw4w9WgXcQ',
  })
  @ApiHeader({
    name: 'Range',
    required: false,
    description:
      'Optional RFC 9110 single byte range (bytes=<start>-<end>, open-ended bytes=<start>-, or suffix bytes=-<suffix>)',
    example: 'bytes=0-1023',
  })
  @ApiResponse({
    status: 206,
    description: 'Partial video byte stream matching requested Range',
    headers: {
      'Accept-Ranges': {
        description: 'Advertised byte-range unit',
        schema: { type: 'string', example: 'bytes' },
      },
      'Content-Range': {
        description: 'Byte range returned and total video size',
        schema: { type: 'string', example: 'bytes 0-1023/1048576' },
      },
      'Content-Length': {
        description: 'Length of returned byte chunk',
        schema: { type: 'integer', example: 1024 },
      },
    },
    content: {
      'video/mp4': {
        schema: { type: 'string', format: 'binary' },
      },
    },
  })
  @ApiResponse({
    status: 200,
    description: 'Full video byte stream when Range header is omitted',
    headers: {
      'Accept-Ranges': {
        description: 'Advertised byte-range unit',
        schema: { type: 'string', example: 'bytes' },
      },
      'Content-Length': {
        description: 'Total video size in bytes',
        schema: { type: 'integer', example: 1048576 },
      },
    },
    content: {
      'video/mp4': {
        schema: { type: 'string', format: 'binary' },
      },
    },
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Video is not in READY status',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 416,
    description: 'Requested byte range is malformed or out of bounds',
    headers: {
      'Content-Range': {
        description: 'Total size of the video resource',
        schema: { type: 'string', example: 'bytes */1048576' },
      },
    },
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async streamVideo(
    @Param('shortCode') shortCode: string,
    @Headers('range') rangeHeader: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const stream = await this.videosService.getVideoStream(
      shortCode,
      rangeHeader,
    );

    res.status(stream.statusCode);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', stream.contentType);
    res.setHeader('Content-Length', String(stream.contentLength));
    if (stream.contentRange) {
      res.setHeader('Content-Range', stream.contentRange);
    }

    pipeStreamToResponse(stream.body, res, this.logger);
  }

  @Public()
  @Get(':shortCode/download')
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  @ApiOperation({
    summary: 'Download a READY video file',
    description:
      'Streams the complete video file as a file attachment with a sanitized Content-Disposition filename.',
  })
  @ApiParam({
    name: 'shortCode',
    description: 'Unique 11-character video short code',
    example: 'dQw4w9WgXcQ',
  })
  @ApiResponse({
    status: 200,
    description: 'Complete video file stream as attachment',
    headers: {
      'Content-Disposition': {
        description: 'Attachment filename header',
        schema: {
          type: 'string',
          example: 'attachment; filename="demo.mp4"',
        },
      },
      'Content-Length': {
        description: 'Total video size in bytes',
        schema: { type: 'integer', example: 1048576 },
      },
    },
    content: {
      'application/octet-stream': {
        schema: { type: 'string', format: 'binary' },
      },
    },
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Video is not in READY status',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async downloadVideo(
    @Param('shortCode') shortCode: string,
    @Res() res: Response,
  ): Promise<void> {
    const download = await this.videosService.getVideoDownload(shortCode);

    res.status(HttpStatus.OK);
    res.setHeader('Content-Type', download.contentType);
    res.setHeader('Content-Length', String(download.contentLength));
    res.setHeader('Content-Disposition', download.contentDisposition);

    pipeStreamToResponse(download.body, res, this.logger);
  }

  @Public()
  @Get(':shortCode/thumbnail')
  @Throttle({ default: { ttl: 60_000, limit: 300 } })
  @ApiOperation({
    summary: 'Get a READY video JPEG thumbnail',
    description:
      'Streams the auto-generated JPEG thumbnail for a READY video with public cache headers.',
  })
  @ApiParam({
    name: 'shortCode',
    description: 'Unique 11-character video short code',
    example: 'dQw4w9WgXcQ',
  })
  @ApiResponse({
    status: 200,
    description: 'JPEG thumbnail image stream',
    headers: {
      'Cache-Control': {
        description: 'Public caching directive',
        schema: { type: 'string', example: THUMBNAIL_CACHE_CONTROL },
      },
      'Content-Length': {
        description: 'Thumbnail image size in bytes',
        schema: { type: 'integer', example: 24576 },
      },
    },
    content: {
      'image/jpeg': {
        schema: { type: 'string', format: 'binary' },
      },
    },
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found or thumbnail missing',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Video is not in READY status',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async getVideoThumbnail(
    @Param('shortCode') shortCode: string,
    @Res() res: Response,
  ): Promise<void> {
    const thumbnail = await this.videosService.getVideoThumbnail(shortCode);

    res.status(HttpStatus.OK);
    res.setHeader('Content-Type', thumbnail.contentType);
    if (thumbnail.contentLength !== undefined) {
      res.setHeader('Content-Length', String(thumbnail.contentLength));
    }
    res.setHeader('Cache-Control', THUMBNAIL_CACHE_CONTROL);

    pipeStreamToResponse(thumbnail.body, res, this.logger);
  }

  @Public()
  @Get(':shortCode')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { ttl: 60_000, limit: 120 } })
  @ApiOperation({
    summary: 'Get public metadata for a READY video',
    description:
      'Returns public metadata and playback/delivery URLs for a READY video identified by its unique short code.',
  })
  @ApiParam({
    name: 'shortCode',
    description: 'Unique 11-character video short code',
    example: 'dQw4w9WgXcQ',
  })
  @ApiResponse({
    status: 200,
    description: 'Public video metadata retrieved',
    type: PublicVideoResponseDto,
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Video is not in READY status',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async getPublicVideo(
    @Param('shortCode') shortCode: string,
  ): Promise<PublicVideoResponseDto> {
    return this.videosService.getPublicVideoByShortCode(shortCode);
  }
}
