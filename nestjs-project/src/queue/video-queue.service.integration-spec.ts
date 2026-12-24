import { getQueueToken } from '@nestjs/bullmq';
import { ConfigModule } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import type { Queue } from 'bullmq';
import { randomUUID } from 'crypto';
import queueConfig from '../config/queue.config';
import {
  PROCESS_VIDEO_JOB,
  VIDEO_MAINTENANCE_QUEUE,
  VIDEO_PROCESSING_QUEUE,
  type ProcessVideoJobData,
  type ReconcileVideosJobData,
} from './queue.constants';
import { QueueModule } from './queue.module';
import { VideoQueueService } from './video-queue.service';

describe('VideoQueueService (integration — Redis)', () => {
  let moduleRef: TestingModule;
  let videoQueueService: VideoQueueService;
  let queue: Queue<ProcessVideoJobData>;
  let maintenanceQueue: Queue<ReconcileVideosJobData>;
  let originalBullmqPrefix: string | undefined;
  const createdJobIds: string[] = [];

  beforeAll(async () => {
    originalBullmqPrefix = process.env.BULLMQ_PREFIX;
    process.env.BULLMQ_PREFIX = `bull-test-queue-${randomUUID().slice(0, 8)}`;

    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [queueConfig],
        }),
        QueueModule,
      ],
    }).compile();

    videoQueueService = moduleRef.get(VideoQueueService);
    queue = moduleRef.get<Queue<ProcessVideoJobData>>(
      getQueueToken(VIDEO_PROCESSING_QUEUE),
    );
    maintenanceQueue = moduleRef.get<Queue<ReconcileVideosJobData>>(
      getQueueToken(VIDEO_MAINTENANCE_QUEUE),
    );
  });

  afterAll(async () => {
    for (const jobId of createdJobIds) {
      const job = await queue.getJob(jobId).catch(() => undefined);
      await job?.remove().catch(() => undefined);
    }
    if (queue) {
      await queue.obliterate({ force: true }).catch(() => undefined);
    }
    if (maintenanceQueue) {
      await maintenanceQueue.obliterate({ force: true }).catch(() => undefined);
    }
    if (moduleRef) {
      await moduleRef.close();
    }
    if (originalBullmqPrefix === undefined) {
      delete process.env.BULLMQ_PREFIX;
    } else {
      process.env.BULLMQ_PREFIX = originalBullmqPrefix;
    }
  });

  it('enqueues process-video job with default retry options and deduplicates duplicate jobId', async () => {
    const videoId = randomUUID();
    const channelId = randomUUID();
    createdJobIds.push(videoId);

    const payload: ProcessVideoJobData = {
      videoId,
      channelId,
      storageKey: `${channelId}/${videoId}/original.mp4`,
      mimeType: 'video/mp4',
    };

    const firstJob = await videoQueueService.enqueueVideoProcessing(payload);
    expect(firstJob.id).toBe(videoId);
    expect(firstJob.name).toBe(PROCESS_VIDEO_JOB);
    expect(firstJob.data).toEqual(payload);
    expect(firstJob.opts.attempts).toBe(3);
    expect(firstJob.opts.backoff).toEqual({
      type: 'exponential',
      delay: 5000,
    });
    expect(firstJob.opts.removeOnComplete).toEqual({ count: 100 });
    expect(firstJob.opts.removeOnFail).toEqual({ count: 500 });

    const persistedJob = await queue.getJob(videoId);
    expect(persistedJob).toBeDefined();
    expect(persistedJob?.id).toBe(videoId);
    expect(persistedJob?.data).toEqual(payload);

    const countBeforeDuplicate = await queue.getJobCountByTypes(
      'waiting',
      'delayed',
    );

    const duplicatePayload: ProcessVideoJobData = {
      ...payload,
      storageKey: `${channelId}/${videoId}/duplicate.mp4`,
    };
    await videoQueueService.enqueueVideoProcessing(duplicatePayload);

    const countAfterDuplicate = await queue.getJobCountByTypes(
      'waiting',
      'delayed',
    );
    expect(countAfterDuplicate).toBe(countBeforeDuplicate);

    const jobAfterDuplicate = await queue.getJob(videoId);
    expect(jobAfterDuplicate?.id).toBe(videoId);
    expect(jobAfterDuplicate?.data).toEqual(payload);
  }, 15000);
});
