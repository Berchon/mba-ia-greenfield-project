import { InjectQueue } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import type { Job, Queue } from 'bullmq';
import {
  PROCESS_VIDEO_JOB,
  VIDEO_PROCESSING_QUEUE,
  type ProcessVideoJobData,
} from './queue.constants';

@Injectable()
export class VideoQueueService {
  constructor(
    @InjectQueue(VIDEO_PROCESSING_QUEUE)
    private readonly videoProcessingQueue: Queue<ProcessVideoJobData>,
  ) {}

  async enqueueVideoProcessing(
    data: ProcessVideoJobData,
  ): Promise<Job<ProcessVideoJobData>> {
    return this.videoProcessingQueue.add(PROCESS_VIDEO_JOB, data, {
      jobId: data.videoId,
    });
  }
}
