import { getQueueToken } from '@nestjs/bullmq';
import { ModulesContainer } from '@nestjs/core';
import { Test, TestingModule } from '@nestjs/testing';
import type { Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import {
  type ProcessVideoJobData,
  type ReconcileVideosJobData,
  VIDEO_MAINTENANCE_QUEUE,
  VIDEO_PROCESSING_QUEUE,
} from '../queue/queue.constants';
import { VideoQueueService } from '../queue/video-queue.service';
import { StorageService } from '../storage/storage.service';
import { FfmpegService } from './ffmpeg.service';
import { VideoMaintenanceProcessor } from './video-maintenance.processor';
import { VideoMaintenanceScheduler } from './video-maintenance.scheduler';
import { VideoProcessingProcessor } from './video-processing.processor';
import { VideoReconcilerService } from './video-reconciler.service';
import { WorkerHeartbeatService } from './worker-heartbeat.service';
import { WorkerModule } from './worker.module';

describe('WorkerModule', () => {
  let moduleRef: TestingModule | undefined;
  let originalBullmqPrefix: string | undefined;

  beforeEach(() => {
    originalBullmqPrefix = process.env.BULLMQ_PREFIX;
    process.env.BULLMQ_PREFIX = `bull-test-worker-mod-${randomUUID().slice(0, 8)}`;
  });

  afterEach(async () => {
    if (moduleRef) {
      const processor = moduleRef.get(VideoProcessingProcessor, {
        strict: false,
      });
      const maintenanceProcessor = moduleRef.get(VideoMaintenanceProcessor, {
        strict: false,
      });
      const queue = moduleRef.get<Queue<ProcessVideoJobData>>(
        getQueueToken(VIDEO_PROCESSING_QUEUE),
        { strict: false },
      );
      const maintenanceQueue = moduleRef.get<Queue<ReconcileVideosJobData>>(
        getQueueToken(VIDEO_MAINTENANCE_QUEUE),
        { strict: false },
      );

      await processor?.worker?.close().catch(() => undefined);
      await maintenanceProcessor?.worker?.close().catch(() => undefined);
      await queue?.obliterate({ force: true }).catch(() => undefined);
      await maintenanceQueue
        ?.obliterate({ force: true })
        .catch(() => undefined);
      await moduleRef.close();
      moduleRef = undefined;
    }

    if (originalBullmqPrefix === undefined) {
      delete process.env.BULLMQ_PREFIX;
    } else {
      process.env.BULLMQ_PREFIX = originalBullmqPrefix;
    }
  });

  it('should bootstrap against real Compose db and redis with worker providers and no HTTP controllers', async () => {
    moduleRef = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();

    await moduleRef.init();

    expect(moduleRef.get(FfmpegService)).toBeInstanceOf(FfmpegService);
    expect(moduleRef.get(VideoProcessingProcessor)).toBeInstanceOf(
      VideoProcessingProcessor,
    );
    expect(moduleRef.get(VideoMaintenanceProcessor)).toBeInstanceOf(
      VideoMaintenanceProcessor,
    );
    expect(moduleRef.get(VideoMaintenanceScheduler)).toBeInstanceOf(
      VideoMaintenanceScheduler,
    );
    expect(moduleRef.get(VideoReconcilerService)).toBeInstanceOf(
      VideoReconcilerService,
    );
    expect(moduleRef.get(WorkerHeartbeatService)).toBeInstanceOf(
      WorkerHeartbeatService,
    );
    expect(moduleRef.get(StorageService)).toBeInstanceOf(StorageService);
    expect(moduleRef.get(VideoQueueService)).toBeInstanceOf(VideoQueueService);

    const dataSource = moduleRef.get(DataSource);
    expect(dataSource.isInitialized).toBe(true);

    const queue = moduleRef.get<Queue<ProcessVideoJobData>>(
      getQueueToken(VIDEO_PROCESSING_QUEUE),
    );
    expect(queue.opts.prefix).toBe(process.env.BULLMQ_PREFIX);
    const counts = await queue.getJobCounts('waiting', 'active', 'failed');
    expect(counts.waiting).toBe(0);

    const modulesContainer = moduleRef.get(ModulesContainer);
    const totalControllers = Array.from(modulesContainer.values()).reduce(
      (sum, mod) => sum + mod.controllers.size,
      0,
    );
    expect(totalControllers).toBe(0);
  }, 30000);
});
