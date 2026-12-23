import { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import {
  RECONCILE_VIDEOS_JOB,
  type ReconcileVideosJobData,
} from '../queue/queue.constants';
import { VideoMaintenanceProcessor } from './video-maintenance.processor';

function makeJob(name: string, id = 'job-1'): Job<ReconcileVideosJobData> {
  return {
    id,
    name,
    data: {},
  } as unknown as Job<ReconcileVideosJobData>;
}

describe('VideoMaintenanceProcessor', () => {
  let processor: VideoMaintenanceProcessor;
  let warnSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    processor = new VideoMaintenanceProcessor();
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('should dispatch reconcile-videos jobs to the reconciliation handler', async () => {
    const handlerSpy = jest
      .spyOn(
        processor as unknown as {
          handleReconcileVideos: (
            job: Job<ReconcileVideosJobData>,
          ) => Promise<void>;
        },
        'handleReconcileVideos',
      )
      .mockResolvedValue(undefined);

    const job = makeJob(RECONCILE_VIDEOS_JOB, 'reconcile-1');
    await processor.process(job);

    expect(handlerSpy).toHaveBeenCalledTimes(1);
    expect(handlerSpy).toHaveBeenCalledWith(job);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('should ignore unexpected job names without dispatching reconciliation', async () => {
    const handlerSpy = jest.spyOn(
      processor as unknown as {
        handleReconcileVideos: (
          job: Job<ReconcileVideosJobData>,
        ) => Promise<void>;
      },
      'handleReconcileVideos',
    );

    await processor.process(makeJob('unexpected-job', 'job-99'));

    expect(handlerSpy).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('unexpected-job'),
    );
  });

  it('should log worker errors without throwing', () => {
    processor.onError(new Error('Redis connection reset'));

    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Redis connection reset'),
    );
  });
});
