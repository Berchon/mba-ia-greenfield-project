import type { DefaultJobOptions } from 'bullmq';

export const VIDEO_PROCESSING_QUEUE = 'video-processing';
export const PROCESS_VIDEO_JOB = 'process-video';

export const VIDEO_MAINTENANCE_QUEUE = 'video-maintenance';
export const VIDEO_RECONCILE_SCHEDULER_ID = 'video-reconcile';
export const RECONCILE_VIDEOS_JOB = 'reconcile-videos';

export type ReconcileVideosJobData = Record<string, never>;

export interface ProcessVideoJobData {
  videoId: string;
  channelId: string;
  storageKey: string;
  mimeType: string;
}

export const VIDEO_PROCESSING_DEFAULT_JOB_OPTIONS: DefaultJobOptions = {
  attempts: 3,
  backoff: {
    type: 'exponential',
    delay: 5000,
  },
  removeOnComplete: {
    count: 100,
  },
  removeOnFail: {
    count: 500,
  },
};
