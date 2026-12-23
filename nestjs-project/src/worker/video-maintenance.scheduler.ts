import { InjectQueue } from '@nestjs/bullmq';
import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import type { Queue } from 'bullmq';
import queueConfig from '../config/queue.config';
import {
  RECONCILE_VIDEOS_JOB,
  type ReconcileVideosJobData,
  VIDEO_MAINTENANCE_QUEUE,
  VIDEO_RECONCILE_SCHEDULER_ID,
} from '../queue/queue.constants';

@Injectable()
export class VideoMaintenanceScheduler implements OnModuleInit {
  private readonly logger = new Logger(VideoMaintenanceScheduler.name);

  constructor(
    @InjectQueue(VIDEO_MAINTENANCE_QUEUE)
    private readonly maintenanceQueue: Queue<ReconcileVideosJobData>,
    @Inject(queueConfig.KEY)
    private readonly queueCfg: ConfigType<typeof queueConfig>,
  ) {}

  async onModuleInit(): Promise<void> {
    if (!this.queueCfg.reconcileEnabled) {
      this.logger.log(
        `Video reconciliation scheduler disabled (RECONCILE_ENABLED=false); skipping "${VIDEO_RECONCILE_SCHEDULER_ID}" registration`,
      );
      return;
    }

    await this.maintenanceQueue.upsertJobScheduler(
      VIDEO_RECONCILE_SCHEDULER_ID,
      { every: this.queueCfg.reconcileIntervalMs },
      {
        name: RECONCILE_VIDEOS_JOB,
        data: {},
        opts: {
          attempts: 1,
          removeOnComplete: 20,
          removeOnFail: 50,
        },
      },
    );

    this.logger.log(
      `Registered job scheduler "${VIDEO_RECONCILE_SCHEDULER_ID}" on "${VIDEO_MAINTENANCE_QUEUE}" every ${this.queueCfg.reconcileIntervalMs}ms`,
    );
  }
}
