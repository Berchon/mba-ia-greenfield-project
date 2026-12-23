import { getQueueToken } from '@nestjs/bullmq';
import { Test, TestingModule } from '@nestjs/testing';
import queueConfig from '../config/queue.config';
import {
  RECONCILE_VIDEOS_JOB,
  VIDEO_MAINTENANCE_QUEUE,
  VIDEO_RECONCILE_SCHEDULER_ID,
} from '../queue/queue.constants';
import { VideoMaintenanceScheduler } from './video-maintenance.scheduler';

const createScheduler = async (
  reconcileEnabled: boolean,
  reconcileIntervalMs = 300000,
) => {
  const upsertJobScheduler = jest.fn().mockResolvedValue(undefined);
  const moduleRef: TestingModule = await Test.createTestingModule({
    providers: [
      VideoMaintenanceScheduler,
      {
        provide: getQueueToken(VIDEO_MAINTENANCE_QUEUE),
        useValue: { upsertJobScheduler },
      },
      {
        provide: queueConfig.KEY,
        useValue: {
          host: 'redis',
          port: 6379,
          prefix: 'bull',
          workerConcurrency: 2,
          ffmpegTimeoutMs: 30000,
          reconcileEnabled,
          reconcileIntervalMs,
          reconcileDraftTtlHours: 24,
          reconcileProcessingStaleMinutes: 15,
          reconcileBatchSize: 50,
        },
      },
    ],
  }).compile();

  return {
    moduleRef,
    scheduler: moduleRef.get(VideoMaintenanceScheduler),
    upsertJobScheduler,
  };
};

describe('VideoMaintenanceScheduler', () => {
  it('should register the BullMQ v6 job scheduler with template options when RECONCILE_ENABLED is true', async () => {
    const { moduleRef, scheduler, upsertJobScheduler } = await createScheduler(
      true,
      120000,
    );

    try {
      await scheduler.onModuleInit();

      expect(upsertJobScheduler).toHaveBeenCalledTimes(1);
      expect(upsertJobScheduler).toHaveBeenCalledWith(
        VIDEO_RECONCILE_SCHEDULER_ID,
        { every: 120000 },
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

      const templateArg = (
        upsertJobScheduler.mock.calls[0] as [
          string,
          { every: number },
          { opts: Record<string, unknown> },
        ]
      )[2];
      expect(templateArg.opts).not.toHaveProperty('jobId');
      expect(templateArg.opts).not.toHaveProperty('delay');
      expect(templateArg.opts).not.toHaveProperty('deduplication');
      expect(templateArg.opts).not.toHaveProperty('repeat');
    } finally {
      await moduleRef.close();
    }
  });

  it('should skip job scheduler registration when RECONCILE_ENABLED is false', async () => {
    const { moduleRef, scheduler, upsertJobScheduler } =
      await createScheduler(false);

    try {
      await scheduler.onModuleInit();
      expect(upsertJobScheduler).not.toHaveBeenCalled();
    } finally {
      await moduleRef.close();
    }
  });
});
