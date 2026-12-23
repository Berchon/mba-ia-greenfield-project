import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger, OnApplicationShutdown } from '@nestjs/common';
import type { Job } from 'bullmq';
import {
  RECONCILE_VIDEOS_JOB,
  type ReconcileVideosJobData,
  VIDEO_MAINTENANCE_QUEUE,
} from '../queue/queue.constants';
import { sanitizeMediaErrorMessage } from './ffmpeg.service';

@Processor(VIDEO_MAINTENANCE_QUEUE, { concurrency: 1 })
export class VideoMaintenanceProcessor
  extends WorkerHost
  implements OnApplicationShutdown
{
  private readonly logger = new Logger(VideoMaintenanceProcessor.name);

  onApplicationShutdown(signal?: string): void {
    this.logger.log(
      `Video maintenance worker shutting down (signal: ${signal ?? 'none'})`,
    );
  }

  async process(job: Job<ReconcileVideosJobData>): Promise<void> {
    if (job.name !== RECONCILE_VIDEOS_JOB) {
      this.logger.warn(
        `Ignoring unexpected maintenance job "${job.name}" (id: ${job.id ?? 'unknown'})`,
      );
      return;
    }

    await this.handleReconcileVideos(job);
  }

  protected async handleReconcileVideos(
    job: Job<ReconcileVideosJobData>,
  ): Promise<void> {
    this.logger.debug(
      `Received "${RECONCILE_VIDEOS_JOB}" job (id: ${job.id ?? 'unknown'})`,
    );
    await Promise.resolve();
  }

  @OnWorkerEvent('error')
  onError(err: Error): void {
    this.logger.error(
      `BullMQ maintenance worker error: ${sanitizeMediaErrorMessage(err.message)}`,
    );
  }
}
