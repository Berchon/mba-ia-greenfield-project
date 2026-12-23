import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import {
  Inject,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { type Job, UnrecoverableError } from 'bullmq';
import { Repository } from 'typeorm';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import {
  type ProcessVideoJobData,
  VIDEO_PROCESSING_QUEUE,
} from '../queue/queue.constants';
import { buildThumbnailStorageKey } from '../storage/storage.constants';
import { StorageService } from '../storage/storage.service';
import { Video } from '../videos/entities/video.entity';
import { VideoStatus } from '../videos/video-status.enum';
import {
  FfmpegService,
  PermanentMediaError,
  sanitizeMediaErrorMessage,
} from './ffmpeg.service';

interface S3ErrorShape {
  name?: string;
  Code?: string;
  $metadata?: {
    httpStatusCode?: number;
  };
}

function isStorageObjectNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const s3Err = err as S3ErrorShape;
  const code = s3Err.Code ?? s3Err.name;
  const status = s3Err.$metadata?.httpStatusCode;
  return code === 'NotFound' || code === 'NoSuchKey' || status === 404;
}

function isUnrecoverableError(err: unknown): boolean {
  return (
    err instanceof UnrecoverableError ||
    (err instanceof Error && err.name === 'UnrecoverableError')
  );
}

@Processor(VIDEO_PROCESSING_QUEUE)
export class VideoProcessingProcessor
  extends WorkerHost
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(VideoProcessingProcessor.name);

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly storageService: StorageService,
    private readonly ffmpegService: FfmpegService,
    @Inject(storageConfig.KEY)
    private readonly storageCfg: ConfigType<typeof storageConfig>,
    @Inject(queueConfig.KEY)
    private readonly queueCfg: ConfigType<typeof queueConfig>,
  ) {
    super();
  }

  onApplicationBootstrap(): void {
    this.worker.concurrency = this.queueCfg.workerConcurrency;
    this.logger.log(
      `Video processing worker bound to "${VIDEO_PROCESSING_QUEUE}" with concurrency ${this.queueCfg.workerConcurrency}`,
    );
  }

  onApplicationShutdown(signal?: string): void {
    this.logger.log(
      `Video processing worker shutting down (signal: ${signal ?? 'none'})`,
    );
  }

  async process(job: Job<ProcessVideoJobData>): Promise<void> {
    const { videoId } = job.data;
    const video = await this.videoRepository.findOneBy({ id: videoId });

    if (!video) {
      this.logger.warn(
        `Skipping job ${job.id ?? 'unknown'}: video ${videoId} no longer exists`,
      );
      return;
    }

    if (video.status === VideoStatus.READY) {
      this.logger.log(
        `Skipping job ${job.id ?? 'unknown'}: video ${video.id} is already READY`,
      );
      return;
    }

    try {
      const head = await this.storageService.headObject({
        bucket: this.storageCfg.videosBucket,
        key: video.storage_key,
      });

      if (head.contentLength <= 0) {
        throw new PermanentMediaError('Source video object is empty');
      }

      const { url } = await this.storageService.getInternalPresignedGetUrl({
        bucket: this.storageCfg.videosBucket,
        key: video.storage_key,
      });

      const probe = await this.ffmpegService.probeVideo(url);
      const thumbnailBuffer = await this.ffmpegService.generateThumbnail(
        url,
        probe.durationSeconds,
      );

      const thumbnailKey = buildThumbnailStorageKey(video.channel_id, video.id);
      await this.storageService.putObject({
        bucket: this.storageCfg.thumbnailsBucket,
        key: thumbnailKey,
        body: thumbnailBuffer,
        contentType: 'image/jpeg',
        contentLength: thumbnailBuffer.length,
      });

      await this.videoRepository
        .createQueryBuilder()
        .update(Video)
        .set({
          status: VideoStatus.READY,
          duration_seconds: probe.durationSeconds,
          width: probe.width,
          height: probe.height,
          thumbnail_key: thumbnailKey,
          processing_error: null,
        })
        .where('id = :id', { id: video.id })
        .andWhere('status != :readyStatus', { readyStatus: VideoStatus.READY })
        .execute();

      this.logger.log(
        `Video ${video.id} processed successfully (${probe.width}x${probe.height}, ${probe.durationSeconds.toFixed(2)}s)`,
      );
    } catch (err) {
      if (
        err instanceof PermanentMediaError ||
        isStorageObjectNotFoundError(err)
      ) {
        const reason = isStorageObjectNotFoundError(err)
          ? 'Source video object not found in storage'
          : sanitizeMediaErrorMessage(
              err instanceof Error ? err.message : String(err),
            );

        await this.markVideoFailed(video.id, reason);
        this.logger.warn(
          `Permanent processing failure for video ${video.id}: ${reason}`,
        );
        throw new UnrecoverableError(reason);
      }

      const message = sanitizeMediaErrorMessage(
        err instanceof Error ? err.message : String(err),
      );
      const maxAttempts = job.opts.attempts ?? 1;
      this.logger.warn(
        `Transient processing failure for video ${video.id} (attempt ${job.attemptsMade + 1}/${maxAttempts}): ${message}`,
      );
      throw err instanceof Error ? err : new Error(message);
    }
  }

  @OnWorkerEvent('failed')
  async onFailed(
    job: Job<ProcessVideoJobData> | undefined,
    err: Error,
  ): Promise<void> {
    const videoId = job?.data?.videoId;
    if (!job || !videoId) {
      this.logger.error(
        `Worker failed event without job context: ${sanitizeMediaErrorMessage(err.message)}`,
      );
      return;
    }

    if (isUnrecoverableError(err)) {
      return;
    }

    const maxAttempts = job.opts.attempts ?? 1;
    if (job.attemptsMade < maxAttempts) {
      return;
    }

    const reason = sanitizeMediaErrorMessage(
      err.message || 'Video processing failed after maximum retries',
    );

    try {
      await this.markVideoFailed(videoId, reason);
      this.logger.error(
        `Video ${videoId} marked FAILED after ${job.attemptsMade}/${maxAttempts} attempts: ${reason}`,
      );
    } catch (dbErr) {
      this.logger.error(
        `Failed to persist FAILED status for video ${videoId}: ${sanitizeMediaErrorMessage(dbErr instanceof Error ? dbErr.message : String(dbErr))}`,
      );
    }
  }

  @OnWorkerEvent('error')
  onError(err: Error): void {
    this.logger.error(
      `BullMQ worker error: ${sanitizeMediaErrorMessage(err.message)}`,
    );
  }

  private async markVideoFailed(
    videoId: string,
    reason: string,
  ): Promise<void> {
    await this.videoRepository
      .createQueryBuilder()
      .update(Video)
      .set({
        status: VideoStatus.FAILED,
        processing_error: sanitizeMediaErrorMessage(reason),
      })
      .where('id = :id', { id: videoId })
      .andWhere('status != :readyStatus', { readyStatus: VideoStatus.READY })
      .execute();
  }
}
