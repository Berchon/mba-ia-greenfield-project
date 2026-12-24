import { getQueueToken } from '@nestjs/bullmq';
import { ModulesContainer } from '@nestjs/core';
import { Test, TestingModule } from '@nestjs/testing';
import { Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { AppModule } from '../app.module';
import {
  RECONCILE_VIDEOS_JOB,
  type ReconcileVideosJobData,
  VIDEO_MAINTENANCE_QUEUE,
  VIDEO_PROCESSING_QUEUE,
  VIDEO_RECONCILE_SCHEDULER_ID,
} from '../queue/queue.constants';
import { VideoMaintenanceProcessor } from './video-maintenance.processor';
import { VideoMaintenanceScheduler } from './video-maintenance.scheduler';
import { VideoProcessingProcessor } from './video-processing.processor';
import { WorkerModule } from './worker.module';

async function closeWorkerModule(moduleRef: TestingModule): Promise<void> {
  const processingProcessor = moduleRef.get(VideoProcessingProcessor, {
    strict: false,
  });
  const maintenanceProcessor = moduleRef.get(VideoMaintenanceProcessor, {
    strict: false,
  });

  await processingProcessor?.worker?.close().catch(() => undefined);
  await maintenanceProcessor?.worker?.close().catch(() => undefined);
  await moduleRef.close();
}

function getRedisConnection(): { host: string; port: number } {
  return {
    host: process.env.REDIS_HOST || 'redis',
    port: parseInt(process.env.REDIS_PORT || '6379', 10),
  };
}

async function obliterateQueue(
  queueName: string,
  prefix: string,
): Promise<void> {
  const queue = new Queue(queueName, {
    connection: getRedisConnection(),
    prefix,
  });
  try {
    await queue.obliterate({ force: true }).catch(() => undefined);
  } finally {
    await queue.close().catch(() => undefined);
  }
}

describe('VideoMaintenance scheduling (integration)', () => {
  const envKeys = [
    'BULLMQ_PREFIX',
    'RECONCILE_ENABLED',
    'RECONCILE_INTERVAL_MS',
  ] as const;
  let savedEnv: Partial<Record<(typeof envKeys)[number], string | undefined>>;
  let activePrefix: string;
  let activeModules: TestingModule[];

  beforeEach(() => {
    savedEnv = {};
    for (const key of envKeys) {
      savedEnv[key] = process.env[key];
    }
    activePrefix = `bull-test-maint-${randomUUID().slice(0, 8)}`;
    process.env.BULLMQ_PREFIX = activePrefix;
    process.env.RECONCILE_INTERVAL_MS = '60000';
    activeModules = [];
  });

  afterEach(async () => {
    // Close workers before obliterating queues so active locks cannot interfere.
    for (const moduleRef of activeModules) {
      await closeWorkerModule(moduleRef);
    }

    await obliterateQueue(VIDEO_MAINTENANCE_QUEUE, activePrefix);
    await obliterateQueue(VIDEO_PROCESSING_QUEUE, activePrefix);

    for (const key of envKeys) {
      const value = savedEnv[key];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  const bootWorkerModule = async (): Promise<TestingModule> => {
    const moduleRef = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();
    await moduleRef.init();
    activeModules.push(moduleRef);
    return moduleRef;
  };

  it('should register one isolated video-reconcile job scheduler with concurrency 1 and deduplicate across boots', async () => {
    process.env.RECONCILE_ENABLED = 'true';

    const first = await bootWorkerModule();
    await bootWorkerModule();

    const maintenanceQueue = first.get<Queue<ReconcileVideosJobData>>(
      getQueueToken(VIDEO_MAINTENANCE_QUEUE),
    );
    const maintenanceProcessor = first.get(VideoMaintenanceProcessor);

    expect(maintenanceQueue.opts.prefix).toBe(activePrefix);
    expect(maintenanceProcessor.worker.concurrency).toBe(1);

    const scheduler = await maintenanceQueue.getJobScheduler(
      VIDEO_RECONCILE_SCHEDULER_ID,
    );
    expect(scheduler).toBeDefined();
    expect(scheduler?.key).toBe(VIDEO_RECONCILE_SCHEDULER_ID);
    expect(scheduler?.name).toBe(RECONCILE_VIDEOS_JOB);
    expect(scheduler?.every).toBe(60000);
    expect(scheduler?.template?.opts?.attempts).toBe(1);
    expect(scheduler?.template?.opts?.removeOnComplete).toBe(20);
    expect(scheduler?.template?.opts?.removeOnFail).toBe(50);

    const schedulers = await maintenanceQueue.getJobSchedulers();
    expect(schedulers).toHaveLength(1);

    // Ensure the isolated BULLMQ_PREFIX does not touch a separate namespace.
    const isolatedCheckQueue = new Queue(VIDEO_MAINTENANCE_QUEUE, {
      connection: getRedisConnection(),
      prefix: `${activePrefix}-other`,
    });
    try {
      const otherScheduler = await isolatedCheckQueue.getJobScheduler(
        VIDEO_RECONCILE_SCHEDULER_ID,
      );
      expect(otherScheduler).toBeUndefined();
    } finally {
      await isolatedCheckQueue
        .obliterate({ force: true })
        .catch(() => undefined);
      await isolatedCheckQueue.close();
    }
  }, 30000);

  it('should register no job scheduler when RECONCILE_ENABLED is false', async () => {
    process.env.RECONCILE_ENABLED = 'false';

    const moduleRef = await bootWorkerModule();
    const maintenanceQueue = moduleRef.get<Queue<ReconcileVideosJobData>>(
      getQueueToken(VIDEO_MAINTENANCE_QUEUE),
    );

    const scheduler = await maintenanceQueue.getJobScheduler(
      VIDEO_RECONCILE_SCHEDULER_ID,
    );
    expect(scheduler).toBeUndefined();
    expect(await maintenanceQueue.getJobSchedulers()).toHaveLength(0);
  }, 30000);

  it('should not instantiate maintenance scheduler or processor inside AppModule', async () => {
    process.env.RECONCILE_ENABLED = 'true';

    const appRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    await appRef.init();

    try {
      const modulesContainer = appRef.get(ModulesContainer);
      const registeredProviders = Array.from(modulesContainer.values()).flatMap(
        (mod) => Array.from(mod.providers.values()).map((p) => p.metatype),
      );

      expect(registeredProviders).not.toContain(VideoMaintenanceScheduler);
      expect(registeredProviders).not.toContain(VideoMaintenanceProcessor);
      expect(() =>
        appRef.get(VideoMaintenanceScheduler, { strict: false }),
      ).toThrow();
      expect(() =>
        appRef.get(VideoMaintenanceProcessor, { strict: false }),
      ).toThrow();
    } finally {
      await appRef.close();
    }
  }, 30000);
});
