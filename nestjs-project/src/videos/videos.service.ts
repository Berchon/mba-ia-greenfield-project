import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { QueryFailedError, Repository } from 'typeorm';
import { ChannelsService } from '../channels/channels.service';
import storageConfig from '../config/storage.config';
import { VideoQueueService } from '../queue/video-queue.service';
import { buildVideoStorageKey } from '../storage/storage.constants';
import { StorageService } from '../storage/storage.service';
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
import { Video } from './entities/video.entity';
import {
  ChannelNotFoundException,
  InvalidUploadPartNumberException,
  InvalidVideoStatusException,
  RangeNotSatisfiableException,
  ShortCodeGenerationFailedException,
  ThumbnailNotFoundException,
  UploadCompletionFailedException,
  VideoAccessDeniedException,
  VideoNotFoundException,
  VideoNotReadyException,
} from './exceptions/video.exceptions';
import { parseByteRange } from './range-parser.util';
import { generateShortCode } from './short-code.util';
import {
  buildContentDispositionAttachment,
  deriveTitleFromFileName,
  deriveVideoExtension,
} from './video-filename.util';
import { VideoStatus } from './video-status.enum';
import {
  MAX_MULTIPART_PARTS,
  MAX_VIDEO_FILE_SIZE_BYTES,
  MIN_S3_MULTIPART_PART_SIZE_BYTES,
  SHORT_CODE_MAX_RETRIES,
} from './videos.constants';

export interface VideoStreamResult {
  statusCode: 200 | 206;
  body: Readable;
  contentType: string;
  contentLength: number;
  contentRange?: string;
}

export interface VideoDownloadResult {
  body: Readable;
  contentType: string;
  contentLength: number;
  contentDisposition: string;
}

export interface VideoThumbnailResult {
  body: Readable;
  contentType: string;
  contentLength?: number;
}

const PG_UNIQUE_VIOLATION = '23505';
const CLIENT_S3_COMPLETION_ERROR_CODES = new Set([
  'InvalidPart',
  'InvalidPartOrder',
  'EntityTooSmall',
  'EntityTooLarge',
  'MalformedXML',
  'InvalidDigest',
  'MissingContentLength',
]);
const NON_CLIENT_S3_COMPLETION_ERROR_CODES = new Set([
  'NoSuchBucket',
  'RequestTimeout',
]);
const NON_CLIENT_S3_COMPLETION_STATUS_CODES = new Set([401, 403, 408, 429]);

interface PgDriverError {
  code?: string;
  detail?: string;
  constraint?: string;
}

interface S3ErrorShape {
  name?: string;
  Code?: string;
  $metadata?: {
    httpStatusCode?: number;
  };
}

function isPgUniqueViolationOnShortCode(err: unknown): boolean {
  if (!(err instanceof QueryFailedError)) {
    return false;
  }
  const pgErr = err as QueryFailedError & PgDriverError;
  const driverErr = (err.driverError ?? {}) as PgDriverError;
  const code = driverErr.code ?? pgErr.code;
  if (code !== PG_UNIQUE_VIOLATION) {
    return false;
  }
  const detail = driverErr.detail ?? pgErr.detail ?? '';
  const constraint = driverErr.constraint ?? pgErr.constraint ?? '';
  return detail.includes('short_code') || constraint.includes('short_code');
}

function formatErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function getS3ErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') {
    return undefined;
  }
  const s3Err = err as S3ErrorShape;
  return s3Err.Code ?? s3Err.name;
}

function getS3HttpStatusCode(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') {
    return undefined;
  }
  const s3Err = err as S3ErrorShape;
  return s3Err.$metadata?.httpStatusCode;
}

function isNoSuchUploadError(err: unknown): boolean {
  return getS3ErrorCode(err) === 'NoSuchUpload';
}

function isObjectNotFoundError(err: unknown): boolean {
  const code = getS3ErrorCode(err);
  const status = getS3HttpStatusCode(err);
  return code === 'NotFound' || code === 'NoSuchKey' || status === 404;
}

function isInvalidRangeError(err: unknown): boolean {
  const code = getS3ErrorCode(err);
  const status = getS3HttpStatusCode(err);
  return code === 'InvalidRange' || status === 416;
}

function isClientS3CompletionError(err: unknown): boolean {
  const code = getS3ErrorCode(err);
  if (code && NON_CLIENT_S3_COMPLETION_ERROR_CODES.has(code)) {
    return false;
  }
  if (code && CLIENT_S3_COMPLETION_ERROR_CODES.has(code)) {
    return true;
  }
  const status = getS3HttpStatusCode(err);
  return (
    typeof status === 'number' &&
    status >= 400 &&
    status < 500 &&
    !NON_CLIENT_S3_COMPLETION_STATUS_CODES.has(status)
  );
}

@Injectable()
export class VideosService {
  private readonly logger = new Logger(VideosService.name);

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly channelsService: ChannelsService,
    private readonly storageService: StorageService,
    private readonly videoQueueService: VideoQueueService,
    @Inject(storageConfig.KEY)
    private readonly storageCfg: ConfigType<typeof storageConfig>,
  ) {}

  async initiateUpload(
    userId: string,
    dto: InitiateUploadDto,
  ): Promise<InitiateUploadResponseDto> {
    const channel = await this.channelsService.findByUserId(userId);
    if (!channel) {
      throw new ChannelNotFoundException();
    }

    const videoId = randomUUID();
    const extension = deriveVideoExtension(dto.fileName, dto.mimeType);
    const storageKey = buildVideoStorageKey(channel.id, videoId, extension);
    const title = dto.title || deriveTitleFromFileName(dto.fileName);

    const { uploadId } = await this.storageService.createMultipartUpload({
      bucket: this.storageCfg.videosBucket,
      key: storageKey,
      contentType: dto.mimeType,
    });

    try {
      for (let attempt = 1; attempt <= SHORT_CODE_MAX_RETRIES; attempt++) {
        const shortCode = generateShortCode();
        try {
          const entity = this.videoRepository.create({
            id: videoId,
            channel_id: channel.id,
            short_code: shortCode,
            title,
            original_filename: dto.fileName,
            mime_type: dto.mimeType,
            file_size: dto.fileSize,
            status: VideoStatus.DRAFT,
            storage_key: storageKey,
            upload_id: uploadId,
          });
          const savedVideo = await this.videoRepository.save(entity);
          return {
            videoId: savedVideo.id,
            shortCode: savedVideo.short_code,
            status: savedVideo.status,
            uploadId,
            storageKey: savedVideo.storage_key,
            partSizeBytes: this.storageCfg.partSizeBytes,
            maxParts: MAX_MULTIPART_PARTS,
          };
        } catch (err) {
          if (isPgUniqueViolationOnShortCode(err)) {
            continue;
          }
          throw err;
        }
      }
      throw new ShortCodeGenerationFailedException();
    } catch (err) {
      try {
        await this.storageService.abortMultipartUpload({
          bucket: this.storageCfg.videosBucket,
          key: storageKey,
          uploadId,
        });
      } catch (abortErr) {
        this.logger.warn(
          `Failed to abort orphan multipart upload ${uploadId} for video ${videoId}: ${formatErrorMessage(abortErr)}`,
        );
      }
      throw err;
    }
  }

  async presignUploadPart(
    videoId: string,
    userId: string,
    dto: PresignPartDto,
  ): Promise<PresignPartResponseDto> {
    const video = await this.findOwnedVideoOrFail(videoId, userId);
    const uploadId = this.assertActiveDraftUpload(video, 'sign parts');
    const maxAllowedPartNumber = Math.min(
      MAX_MULTIPART_PARTS,
      Math.max(
        1,
        Math.ceil(video.file_size / MIN_S3_MULTIPART_PART_SIZE_BYTES),
      ),
    );

    if (dto.partNumber > maxAllowedPartNumber) {
      throw new InvalidUploadPartNumberException(
        `Part number ${dto.partNumber} exceeds the maximum of ${maxAllowedPartNumber} part(s) allowed for declared fileSize (${video.file_size} bytes)`,
      );
    }

    try {
      const { url, expiresIn } =
        await this.storageService.getPresignedUploadPartUrl({
          bucket: this.storageCfg.videosBucket,
          key: video.storage_key,
          uploadId,
          partNumber: dto.partNumber,
        });

      return {
        partNumber: dto.partNumber,
        url,
        expiresIn,
      };
    } catch (err) {
      if (isNoSuchUploadError(err)) {
        throw new InvalidVideoStatusException(
          'Multipart upload is no longer active in storage',
        );
      }
      throw err;
    }
  }

  async listUploadParts(
    videoId: string,
    userId: string,
  ): Promise<ListUploadPartsResponseDto> {
    const video = await this.findOwnedVideoOrFail(videoId, userId);
    const uploadId = this.assertActiveDraftUpload(video, 'list parts');

    try {
      const parts = await this.storageService.listParts({
        bucket: this.storageCfg.videosBucket,
        key: video.storage_key,
        uploadId,
      });

      return {
        videoId: video.id,
        uploadId,
        parts,
      };
    } catch (err) {
      if (isNoSuchUploadError(err)) {
        throw new InvalidVideoStatusException(
          'Multipart upload is no longer active in storage',
        );
      }
      throw err;
    }
  }

  async completeUpload(
    videoId: string,
    userId: string,
    dto: CompleteUploadDto,
  ): Promise<CompleteUploadResponseDto> {
    const video = await this.findOwnedVideoOrFail(videoId, userId);

    const alreadySettled = await this.resolveSettledResponse(video);
    if (alreadySettled) {
      return alreadySettled;
    }

    const uploadId = this.assertActiveDraftUpload(video, 'complete');

    let assembledSize: number | undefined;
    try {
      await this.storageService.completeMultipartUpload({
        bucket: this.storageCfg.videosBucket,
        key: video.storage_key,
        uploadId,
        parts: dto.parts,
      });
    } catch (err) {
      const settled = await this.findSettledResponse(video.id);
      if (settled) {
        return settled;
      }
      if (isNoSuchUploadError(err)) {
        try {
          const head = await this.storageService.headObject({
            bucket: this.storageCfg.videosBucket,
            key: video.storage_key,
          });
          assembledSize = head.contentLength;
        } catch (headErr) {
          if (isObjectNotFoundError(headErr)) {
            this.logger.warn(
              `Multipart upload ${uploadId} no longer exists for video ${video.id} and no assembled object was found`,
            );
            throw new UploadCompletionFailedException(
              'Multipart upload no longer exists in storage',
            );
          }
          this.logger.error(
            `Failed to inspect storage object after NoSuchUpload for video ${video.id}: ${formatErrorMessage(headErr)}`,
          );
          throw headErr;
        }
      } else if (isClientS3CompletionError(err)) {
        this.logger.warn(
          `Multipart upload completion rejected by storage for video ${video.id}: ${formatErrorMessage(err)}`,
        );
        throw new UploadCompletionFailedException(
          'Object storage rejected multipart upload completion',
        );
      } else {
        this.logger.error(
          `Unexpected storage error during multipart completion for video ${video.id}: ${formatErrorMessage(err)}`,
        );
        throw err;
      }
    }

    let verifiedSize: number;
    if (assembledSize !== undefined) {
      verifiedSize = assembledSize;
    } else {
      try {
        const head = await this.storageService.headObject({
          bucket: this.storageCfg.videosBucket,
          key: video.storage_key,
        });
        verifiedSize = head.contentLength;
      } catch (err) {
        this.logger.error(
          `Failed to verify assembled object for video ${video.id}: ${formatErrorMessage(err)}`,
        );
        throw err;
      }
    }

    if (verifiedSize < 1 || verifiedSize > MAX_VIDEO_FILE_SIZE_BYTES) {
      const reason = `Assembled video size (${verifiedSize} bytes) is outside allowed bounds (1..${MAX_VIDEO_FILE_SIZE_BYTES} bytes)`;
      try {
        await this.storageService.deleteObject({
          bucket: this.storageCfg.videosBucket,
          key: video.storage_key,
        });
      } catch (deleteErr) {
        this.logger.warn(
          `Failed to delete out-of-bounds assembled object ${video.storage_key} for video ${video.id}: ${formatErrorMessage(deleteErr)}`,
        );
      }
      try {
        await this.videoRepository
          .createQueryBuilder()
          .update(Video)
          .set({
            status: VideoStatus.FAILED,
            upload_id: null,
            processing_error: reason,
          })
          .where('id = :id', { id: video.id })
          .andWhere('status = :expectedStatus', {
            expectedStatus: VideoStatus.DRAFT,
          })
          .execute();
      } catch (dbErr) {
        this.logger.warn(
          `Failed to mark out-of-bounds video ${video.id} as FAILED: ${formatErrorMessage(dbErr)}`,
        );
      }
      throw new UploadCompletionFailedException(reason);
    }

    const updateResult = await this.videoRepository
      .createQueryBuilder()
      .update(Video)
      .set({
        status: VideoStatus.PROCESSING,
        upload_id: null,
        file_size: verifiedSize,
      })
      .where('id = :id', { id: video.id })
      .andWhere('status = :expectedStatus', {
        expectedStatus: VideoStatus.DRAFT,
      })
      .execute();

    if ((updateResult.affected ?? 0) === 0) {
      const settled = await this.findSettledResponse(video.id);
      if (settled) {
        return settled;
      }
      throw new InvalidVideoStatusException(
        'Video status changed concurrently during upload completion',
      );
    }

    await this.enqueueProcessing(video);

    return {
      id: video.id,
      shortCode: video.short_code,
      status: VideoStatus.PROCESSING,
    };
  }

  async abortUpload(videoId: string, userId: string): Promise<void> {
    const video = await this.findOwnedVideoOrFail(videoId, userId);

    if (video.status !== VideoStatus.DRAFT) {
      throw new InvalidVideoStatusException(
        'Only DRAFT uploads can be aborted',
      );
    }

    let hadNoSuchUpload = false;
    if (video.upload_id) {
      try {
        await this.storageService.abortMultipartUpload({
          bucket: this.storageCfg.videosBucket,
          key: video.storage_key,
          uploadId: video.upload_id,
        });
      } catch (err) {
        if (!isNoSuchUploadError(err)) {
          throw err;
        }
        hadNoSuchUpload = true;
      }
    }

    const deleteResult = await this.videoRepository.delete({
      id: video.id,
      status: VideoStatus.DRAFT,
    });
    if ((deleteResult.affected ?? 0) === 0) {
      throw new InvalidVideoStatusException(
        'Video status changed concurrently during upload abort',
      );
    }

    if (hadNoSuchUpload) {
      try {
        await this.storageService.deleteObject({
          bucket: this.storageCfg.videosBucket,
          key: video.storage_key,
        });
      } catch (deleteErr) {
        this.logger.warn(
          `Failed to delete potential orphan object ${video.storage_key} while aborting video ${video.id}: ${formatErrorMessage(deleteErr)}`,
        );
      }
    }
  }

  async getVideoStatus(
    videoId: string,
    userId: string,
  ): Promise<VideoStatusResponseDto> {
    const video = await this.findOwnedVideoOrFail(videoId, userId);
    const isReady = video.status === VideoStatus.READY;

    return {
      id: video.id,
      shortCode: video.short_code,
      title: video.title,
      status: video.status,
      mimeType: video.mime_type,
      fileSize: video.file_size,
      durationSeconds: video.duration_seconds,
      width: video.width,
      height: video.height,
      thumbnailUrl: video.thumbnail_key
        ? `/videos/${video.short_code}/thumbnail`
        : null,
      streamUrl: isReady ? `/videos/${video.short_code}/stream` : null,
      downloadUrl: isReady ? `/videos/${video.short_code}/download` : null,
      processingError: video.processing_error,
      createdAt: video.created_at.toISOString(),
      updatedAt: video.updated_at.toISOString(),
    };
  }

  async getPublicVideoByShortCode(
    shortCode: string,
  ): Promise<PublicVideoResponseDto> {
    const video = await this.findReadyVideoByShortCode(shortCode);

    return {
      id: video.id,
      shortCode: video.short_code,
      title: video.title,
      status: VideoStatus.READY,
      mimeType: video.mime_type,
      fileSize: video.file_size,
      durationSeconds: video.duration_seconds,
      width: video.width,
      height: video.height,
      thumbnailUrl: `/videos/${video.short_code}/thumbnail`,
      streamUrl: `/videos/${video.short_code}/stream`,
      downloadUrl: `/videos/${video.short_code}/download`,
      createdAt: video.created_at.toISOString(),
    };
  }

  async getVideoStream(
    shortCode: string,
    rangeHeader?: string,
  ): Promise<VideoStreamResult> {
    const video = await this.findReadyVideoByShortCode(shortCode);
    const totalSize = video.file_size;
    const parsed =
      rangeHeader !== undefined
        ? parseByteRange(
            rangeHeader,
            totalSize,
            this.storageCfg.streamChunkBytes,
          )
        : undefined;

    try {
      const objectStream = await this.storageService.getObjectStream({
        bucket: this.storageCfg.videosBucket,
        key: video.storage_key,
        ...(parsed ? { range: parsed.s3Range } : {}),
      });

      return parsed
        ? {
            statusCode: 206,
            body: objectStream.body,
            contentType: video.mime_type,
            contentLength: objectStream.contentLength ?? parsed.chunkLength,
            contentRange: parsed.contentRange,
          }
        : {
            statusCode: 200,
            body: objectStream.body,
            contentType: video.mime_type,
            contentLength: objectStream.contentLength ?? totalSize,
          };
    } catch (err) {
      if (parsed && isInvalidRangeError(err)) {
        throw new RangeNotSatisfiableException(totalSize);
      }
      if (isObjectNotFoundError(err)) {
        throw new VideoNotFoundException();
      }
      throw err;
    }
  }

  async getVideoDownload(shortCode: string): Promise<VideoDownloadResult> {
    const video = await this.findReadyVideoByShortCode(shortCode);

    try {
      const objectStream = await this.storageService.getObjectStream({
        bucket: this.storageCfg.videosBucket,
        key: video.storage_key,
      });

      return {
        body: objectStream.body,
        contentType: video.mime_type,
        contentLength: objectStream.contentLength ?? video.file_size,
        contentDisposition: buildContentDispositionAttachment(
          video.original_filename,
          video.mime_type,
        ),
      };
    } catch (err) {
      if (isObjectNotFoundError(err)) {
        throw new VideoNotFoundException();
      }
      throw err;
    }
  }

  async getVideoThumbnail(shortCode: string): Promise<VideoThumbnailResult> {
    const video = await this.findReadyVideoByShortCode(shortCode);

    if (!video.thumbnail_key) {
      throw new ThumbnailNotFoundException();
    }

    try {
      const objectStream = await this.storageService.getObjectStream({
        bucket: this.storageCfg.thumbnailsBucket,
        key: video.thumbnail_key,
      });

      return {
        body: objectStream.body,
        contentType: 'image/jpeg',
        contentLength: objectStream.contentLength,
      };
    } catch (err) {
      if (isObjectNotFoundError(err)) {
        throw new ThumbnailNotFoundException();
      }
      throw err;
    }
  }

  private async findReadyVideoByShortCode(shortCode: string): Promise<Video> {
    const video = await this.videoRepository.findOneBy({
      short_code: shortCode,
    });
    if (!video) {
      throw new VideoNotFoundException();
    }
    if (video.status !== VideoStatus.READY) {
      throw new VideoNotReadyException();
    }
    return video;
  }

  private assertActiveDraftUpload(video: Video, action: string): string {
    if (video.status !== VideoStatus.DRAFT || !video.upload_id) {
      throw new InvalidVideoStatusException(
        `Video must be in DRAFT status with an active upload to ${action}`,
      );
    }
    return video.upload_id;
  }

  private async enqueueProcessing(video: Video): Promise<void> {
    await this.videoQueueService.enqueueVideoProcessing({
      videoId: video.id,
      channelId: video.channel_id,
      storageKey: video.storage_key,
      mimeType: video.mime_type,
    });
  }

  private async resolveSettledResponse(
    video: Video,
  ): Promise<CompleteUploadResponseDto | null> {
    if (video.status === VideoStatus.PROCESSING) {
      await this.enqueueProcessing(video);
    } else if (video.status !== VideoStatus.READY) {
      return null;
    }
    return {
      id: video.id,
      shortCode: video.short_code,
      status: video.status,
    };
  }

  private async findSettledResponse(
    videoId: string,
  ): Promise<CompleteUploadResponseDto | null> {
    const refreshed = await this.videoRepository.findOneBy({ id: videoId });
    return refreshed ? this.resolveSettledResponse(refreshed) : null;
  }

  private async findOwnedVideoOrFail(
    videoId: string,
    userId: string,
  ): Promise<Video> {
    const video = await this.videoRepository.findOneBy({ id: videoId });
    if (!video) {
      throw new VideoNotFoundException();
    }

    const channel = await this.channelsService.findByUserId(userId);
    if (!channel || video.channel_id !== channel.id) {
      throw new VideoAccessDeniedException();
    }

    return video;
  }
}
