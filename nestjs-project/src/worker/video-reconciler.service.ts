import { InjectQueue } from '@nestjs/bullmq';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import type { Queue } from 'bullmq';
import { DataSource, Repository } from 'typeorm';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import {
  type ProcessVideoJobData,
  VIDEO_PROCESSING_QUEUE,
} from '../queue/queue.constants';
import { VideoQueueService } from '../queue/video-queue.service';
import { StorageService } from '../storage/storage.service';
import { Video } from '../videos/entities/video.entity';
import { VideoStatus } from '../videos/video-status.enum';
import { sanitizeMediaErrorMessage } from './ffmpeg.service';

export const VIDEO_RECONCILE_ADVISORY_LOCK_KEY = 3_040_001;

const ACTIVE_OR_QUEUED_JOB_STATES = new Set<string>([
  'active',
  'waiting',
  'delayed',
  'prioritized',
  'waiting-children',
  'paused',
]);

const DEFAULT_ORPHANED_FAILED_REASON =
  'Video processing failed before status update could be persisted';

export interface ReconcileSummary {
  skipped: boolean;
  expiredDraftsCleaned: number;
  expiredDraftsSkippedConcurrent: number;
  processingReenqueued: number;
  processingMarkedFailed: number;
  processingSkippedActive: number;
}

interface S3ErrorShape {
  name?: string;
  Code?: string;
  $metadata?: {
    httpStatusCode?: number;
  };
}

function formatSanitizedError(err: unknown): string {
  return sanitizeMediaErrorMessage(
    err instanceof Error ? err.message : String(err),
  );
}

function isNoSuchUploadError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const s3Err = err as S3ErrorShape;
  return (s3Err.Code ?? s3Err.name) === 'NoSuchUpload';
}

function buildOrphanedFailureReason(failedReason?: string): string {
  if (failedReason) {
    const sanitized = sanitizeMediaErrorMessage(failedReason);
    if (sanitized.length > 0) {
      return sanitized;
    }
  }
  return DEFAULT_ORPHANED_FAILED_REASON;
}

@Injectable()
export class VideoReconcilerService {
  private readonly logger = new Logger(VideoReconcilerService.name);

  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly storageService: StorageService,
    private readonly videoQueueService: VideoQueueService,
    @InjectQueue(VIDEO_PROCESSING_QUEUE)
    private readonly videoProcessingQueue: Queue<ProcessVideoJobData>,
    @Inject(storageConfig.KEY)
    private readonly storageCfg: ConfigType<typeof storageConfig>,
    @Inject(queueConfig.KEY)
    private readonly queueCfg: ConfigType<typeof queueConfig>,
  ) {}

  async reconcile(): Promise<ReconcileSummary> {
    const summary: ReconcileSummary = {
      skipped: false,
      expiredDraftsCleaned: 0,
      expiredDraftsSkippedConcurrent: 0,
      processingReenqueued: 0,
      processingMarkedFailed: 0,
      processingSkippedActive: 0,
    };

    const queryRunner = this.dataSource.createQueryRunner();
    let lockAcquired = false;

    try {
      await queryRunner.connect();

      const lockRows = (await queryRunner.query(
        'SELECT pg_try_advisory_lock($1) AS acquired',
        [VIDEO_RECONCILE_ADVISORY_LOCK_KEY],
      )) as Array<{ acquired?: boolean }>;

      lockAcquired = Boolean(lockRows[0]?.acquired);
      if (!lockAcquired) {
        summary.skipped = true;
        this.logger.debug(
          'Skipping video reconciliation tick: advisory lock already held by another session',
        );
        return summary;
      }

      await this.sweepExpiredDrafts(summary);
      await this.sweepStuckProcessing(summary);

      if (
        summary.expiredDraftsCleaned > 0 ||
        summary.processingReenqueued > 0 ||
        summary.processingMarkedFailed > 0
      ) {
        this.logger.log(
          `Video reconciliation completed: expiredDraftsCleaned=${summary.expiredDraftsCleaned}, processingReenqueued=${summary.processingReenqueued}, processingMarkedFailed=${summary.processingMarkedFailed}, processingSkippedActive=${summary.processingSkippedActive}`,
        );
      }

      return summary;
    } finally {
      try {
        if (lockAcquired) {
          await queryRunner.query('SELECT pg_advisory_unlock($1)', [
            VIDEO_RECONCILE_ADVISORY_LOCK_KEY,
          ]);
        }
      } catch (unlockErr) {
        this.logger.error(
          `Failed to release video reconciliation advisory lock: ${formatSanitizedError(unlockErr)}`,
        );
      } finally {
        await queryRunner.release();
      }
    }
  }

  private async sweepExpiredDrafts(summary: ReconcileSummary): Promise<void> {
    const expiredDrafts = await this.videoRepository
      .createQueryBuilder('video')
      .where('video.status = :status', { status: VideoStatus.DRAFT })
      .andWhere(
        'video.created_at < NOW() - MAKE_INTERVAL(hours => :ttlHours)',
        { ttlHours: this.queueCfg.reconcileDraftTtlHours },
      )
      .orderBy('video.created_at', 'ASC')
      .limit(this.queueCfg.reconcileBatchSize)
      .getMany();

    for (const video of expiredDrafts) {
      try {
        await this.reconcileExpiredDraft(video, summary);
      } catch (err) {
        this.logger.error(
          `Failed to reconcile expired DRAFT video ${video.id}: ${formatSanitizedError(err)}`,
        );
      }
    }
  }

  private async reconcileExpiredDraft(
    video: Video,
    summary: ReconcileSummary,
  ): Promise<void> {
    if (video.upload_id) {
      await this.abortDraftUploadBestEffort(video, video.upload_id);
    }

    const deleteResult = await this.videoRepository
      .createQueryBuilder()
      .delete()
      .from(Video)
      .where('id = :id', { id: video.id })
      .andWhere('status = :status', { status: VideoStatus.DRAFT })
      .execute();

    if ((deleteResult.affected ?? 0) > 0) {
      summary.expiredDraftsCleaned += 1;
    } else {
      summary.expiredDraftsSkippedConcurrent += 1;
      this.logger.debug(
        `Preserved video ${video.id} during DRAFT sweep because status transitioned concurrently`,
      );
    }
  }

  private async abortDraftUploadBestEffort(
    video: Video,
    uploadId: string,
  ): Promise<void> {
    try {
      await this.storageService.abortMultipartUpload({
        bucket: this.storageCfg.videosBucket,
        key: video.storage_key,
        uploadId,
      });
    } catch (err) {
      if (isNoSuchUploadError(err)) {
        this.logger.debug(
          `Multipart upload already absent for expired DRAFT video ${video.id} (NoSuchUpload)`,
        );
        return;
      }
      this.logger.warn(
        `Best-effort abortMultipartUpload failed for expired DRAFT video ${video.id}: ${formatSanitizedError(err)}`,
      );
    }
  }

  private async sweepStuckProcessing(summary: ReconcileSummary): Promise<void> {
    const staleProcessing = await this.videoRepository
      .createQueryBuilder('video')
      .where('video.status = :status', { status: VideoStatus.PROCESSING })
      .andWhere(
        'video.updated_at < NOW() - MAKE_INTERVAL(mins => :staleMinutes)',
        { staleMinutes: this.queueCfg.reconcileProcessingStaleMinutes },
      )
      .orderBy('video.updated_at', 'ASC')
      .limit(this.queueCfg.reconcileBatchSize)
      .getMany();

    for (const video of staleProcessing) {
      try {
        await this.reconcileStuckProcessingVideo(video, summary);
      } catch (err) {
        this.logger.error(
          `Failed to reconcile stale PROCESSING video ${video.id}: ${formatSanitizedError(err)}`,
        );
      }
    }
  }

  private async reconcileStuckProcessingVideo(
    video: Video,
    summary: ReconcileSummary,
  ): Promise<void> {
    const job = await this.videoProcessingQueue.getJob(video.id);
    const state = job ? await job.getState() : 'unknown';

    if (ACTIVE_OR_QUEUED_JOB_STATES.has(state)) {
      summary.processingSkippedActive += 1;
      this.logger.debug(
        `Leaving stale PROCESSING video ${video.id} untouched (BullMQ job state: ${state})`,
      );
      return;
    }

    if (state === 'failed') {
      const sanitizedReason = buildOrphanedFailureReason(job?.failedReason);
      const updateResult = await this.videoRepository
        .createQueryBuilder()
        .update(Video)
        .set({
          status: VideoStatus.FAILED,
          processing_error: sanitizedReason,
        })
        .where('id = :id', { id: video.id })
        .andWhere('status = :status', { status: VideoStatus.PROCESSING })
        .execute();

      if ((updateResult.affected ?? 0) > 0) {
        summary.processingMarkedFailed += 1;
        this.logger.warn(
          `Marked orphaned PROCESSING video ${video.id} as FAILED from BullMQ failed job: ${sanitizedReason}`,
        );
      }
      return;
    }

    if (job && state === 'completed') {
      await job.remove();
    }

    await this.videoQueueService.enqueueVideoProcessing({
      videoId: video.id,
      channelId: video.channel_id,
      storageKey: video.storage_key,
      mimeType: video.mime_type,
    });
    summary.processingReenqueued += 1;
    this.logger.warn(
      `Re-enqueued process-video job for stale PROCESSING video ${video.id} (previous BullMQ state: ${state})`,
    );
  }
}
