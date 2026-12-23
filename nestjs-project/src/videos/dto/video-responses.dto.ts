import { ApiProperty } from '@nestjs/swagger';
import { VideoStatus } from '../video-status.enum';

export class InitiateUploadResponseDto {
  @ApiProperty({
    format: 'uuid',
    example: '550e8400-e29b-41d4-a716-446655440000',
  })
  videoId: string;

  @ApiProperty({ example: 'dQw4w9WgXcQ' })
  shortCode: string;

  @ApiProperty({ enum: VideoStatus, example: VideoStatus.DRAFT })
  status: VideoStatus;

  @ApiProperty({ example: '2~exampleUploadId' })
  uploadId: string;

  @ApiProperty({
    example:
      '11111111-1111-4111-8111-111111111111/550e8400-e29b-41d4-a716-446655440000/original.mp4',
  })
  storageKey: string;

  @ApiProperty({ example: 10485760 })
  partSizeBytes: number;

  @ApiProperty({ example: 10000 })
  maxParts: number;
}

export class PresignPartResponseDto {
  @ApiProperty({ example: 1 })
  partNumber: number;

  @ApiProperty({
    example:
      'http://minio:9000/videos/channel/video/original.mp4?partNumber=1&uploadId=abc&X-Amz-Signature=...',
  })
  url: string;

  @ApiProperty({ example: 900 })
  expiresIn: number;
}

export class UploadedPartItemDto {
  @ApiProperty({ example: 1 })
  partNumber: number;

  @ApiProperty({ example: '"d41d8cd98f00b204e9800998ecf8427e"' })
  etag: string;

  @ApiProperty({ example: 10485760 })
  size: number;
}

export class ListUploadPartsResponseDto {
  @ApiProperty({
    format: 'uuid',
    example: '550e8400-e29b-41d4-a716-446655440000',
  })
  videoId: string;

  @ApiProperty({ example: '2~exampleUploadId' })
  uploadId: string;

  @ApiProperty({ type: [UploadedPartItemDto] })
  parts: UploadedPartItemDto[];
}

export class CompleteUploadResponseDto {
  @ApiProperty({
    format: 'uuid',
    example: '550e8400-e29b-41d4-a716-446655440000',
  })
  id: string;

  @ApiProperty({ example: 'dQw4w9WgXcQ' })
  shortCode: string;

  @ApiProperty({ enum: VideoStatus, example: VideoStatus.PROCESSING })
  status: VideoStatus;
}

export class VideoStatusResponseDto {
  @ApiProperty({
    format: 'uuid',
    example: '550e8400-e29b-41d4-a716-446655440000',
  })
  id: string;

  @ApiProperty({ example: 'dQw4w9WgXcQ' })
  shortCode: string;

  @ApiProperty({ example: 'Demo Video' })
  title: string;

  @ApiProperty({ enum: VideoStatus, example: VideoStatus.DRAFT })
  status: VideoStatus;

  @ApiProperty({ example: 'video/mp4' })
  mimeType: string;

  @ApiProperty({ example: 1048576 })
  fileSize: number;

  @ApiProperty({ type: Number, nullable: true, example: 120.5 })
  durationSeconds: number | null;

  @ApiProperty({ type: Number, nullable: true, example: 1920 })
  width: number | null;

  @ApiProperty({ type: Number, nullable: true, example: 1080 })
  height: number | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: '/videos/dQw4w9WgXcQ/thumbnail',
  })
  thumbnailUrl: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: '/videos/dQw4w9WgXcQ/stream',
  })
  streamUrl: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: '/videos/dQw4w9WgXcQ/download',
  })
  downloadUrl: string | null;

  @ApiProperty({ type: String, nullable: true, example: null })
  processingError: string | null;

  @ApiProperty({ format: 'date-time', example: '2026-12-21T12:00:00.000Z' })
  createdAt: string;

  @ApiProperty({ format: 'date-time', example: '2026-12-21T12:00:00.000Z' })
  updatedAt: string;
}

export class PublicVideoResponseDto {
  @ApiProperty({
    format: 'uuid',
    example: '550e8400-e29b-41d4-a716-446655440000',
  })
  id: string;

  @ApiProperty({ example: 'dQw4w9WgXcQ' })
  shortCode: string;

  @ApiProperty({ example: 'Demo Video' })
  title: string;

  @ApiProperty({ enum: [VideoStatus.READY], example: VideoStatus.READY })
  status: VideoStatus.READY;

  @ApiProperty({ example: 'video/mp4' })
  mimeType: string;

  @ApiProperty({ example: 1048576 })
  fileSize: number;

  @ApiProperty({ type: Number, nullable: true, example: 120.5 })
  durationSeconds: number | null;

  @ApiProperty({ type: Number, nullable: true, example: 1920 })
  width: number | null;

  @ApiProperty({ type: Number, nullable: true, example: 1080 })
  height: number | null;

  @ApiProperty({ example: '/videos/dQw4w9WgXcQ/thumbnail' })
  thumbnailUrl: string;

  @ApiProperty({ example: '/videos/dQw4w9WgXcQ/stream' })
  streamUrl: string;

  @ApiProperty({ example: '/videos/dQw4w9WgXcQ/download' })
  downloadUrl: string;

  @ApiProperty({ format: 'date-time', example: '2026-12-21T12:00:00.000Z' })
  createdAt: string;
}
