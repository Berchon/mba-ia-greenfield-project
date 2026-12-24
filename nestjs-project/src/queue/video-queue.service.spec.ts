import { getQueueToken } from '@nestjs/bullmq';
import { Test, TestingModule } from '@nestjs/testing';
import type { Job, Queue } from 'bullmq';
import {
  PROCESS_VIDEO_JOB,
  VIDEO_PROCESSING_QUEUE,
  type ProcessVideoJobData,
} from './queue.constants';
import { VideoQueueService } from './video-queue.service';

describe('VideoQueueService', () => {
  let service: VideoQueueService;
  let mockQueue: jest.Mocked<Pick<Queue<ProcessVideoJobData>, 'add'>>;

  beforeEach(async () => {
    mockQueue = {
      add: jest.fn(),
    };

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        VideoQueueService,
        {
          provide: getQueueToken(VIDEO_PROCESSING_QUEUE),
          useValue: mockQueue,
        },
      ],
    }).compile();

    service = moduleRef.get(VideoQueueService);
  });

  it('should enqueue a process-video job with payload and deterministic jobId', async () => {
    const payload: ProcessVideoJobData = {
      videoId: '11111111-1111-4111-8111-111111111111',
      channelId: '22222222-2222-4222-8222-222222222222',
      storageKey:
        '22222222-2222-4222-8222-222222222222/11111111-1111-4111-8111-111111111111/original.mp4',
      mimeType: 'video/mp4',
    };
    const fakeJob = {
      id: payload.videoId,
      name: PROCESS_VIDEO_JOB,
      data: payload,
    } as Job<ProcessVideoJobData>;

    mockQueue.add.mockResolvedValue(fakeJob);

    const result = await service.enqueueVideoProcessing(payload);

    expect(mockQueue.add).toHaveBeenCalledTimes(1);
    expect(mockQueue.add).toHaveBeenCalledWith(PROCESS_VIDEO_JOB, payload, {
      jobId: payload.videoId,
    });
    expect(result).toBe(fakeJob);
  });
});
