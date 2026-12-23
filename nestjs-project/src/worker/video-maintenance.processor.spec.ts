import { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import {
  RECONCILE_VIDEOS_JOB,
  type ReconcileVideosJobData,
} from '../queue/queue.constants';
import { VideoMaintenanceProcessor } from './video-maintenance.processor';
import { VideoReconcilerService } from './video-reconciler.service';

function makeJob(name: string, id = 'job-1'): Job<ReconcileVideosJobData> {
  return {
    id,
    name,
    data: {},
  } as unknown as Job<ReconcileVideosJobData>;
}

describe('VideoMaintenanceProcessor', () => {
  let processor: VideoMaintenanceProcessor;
  let videoReconcilerService: jest.Mocked<
    Pick<VideoReconcilerService, 'reconcile'>
  >;
  let warnSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    videoReconcilerService = {
      reconcile: jest.fn().mockResolvedValue({
        skipped: false,
        expiredDraftsCleaned: 0,
        expiredDraftsSkippedConcurrent: 0,
        processingReenqueued: 0,
        processingMarkedFailed: 0,
        processingSkippedActive: 0,
      }),
    };
    processor = new VideoMaintenanceProcessor(
      videoReconcilerService as unknown as VideoReconcilerService,
    );
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('should invoke VideoReconcilerService.reconcile on reconcile-videos jobs', async () => {
    const job = makeJob(RECONCILE_VIDEOS_JOB, 'reconcile-1');
    await processor.process(job);

    expect(videoReconcilerService.reconcile).toHaveBeenCalledTimes(1);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('should ignore unexpected job names without invoking reconciliation', async () => {
    await processor.process(makeJob('unexpected-job', 'job-99'));

    expect(videoReconcilerService.reconcile).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('unexpected-job'),
    );
  });

  it('should propagate errors thrown by VideoReconcilerService.reconcile', async () => {
    videoReconcilerService.reconcile.mockRejectedValueOnce(
      new Error('Database connection lost'),
    );

    await expect(
      processor.process(makeJob(RECONCILE_VIDEOS_JOB, 'reconcile-err')),
    ).rejects.toThrow('Database connection lost');
  });

  it('should log worker errors without throwing', () => {
    processor.onError(new Error('Redis connection reset'));

    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Redis connection reset'),
    );
  });
});
