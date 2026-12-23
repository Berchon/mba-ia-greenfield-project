import { getQueueToken } from '@nestjs/bullmq';
import { ModulesContainer } from '@nestjs/core';
import { Test, TestingModule } from '@nestjs/testing';
import { VIDEO_PROCESSING_QUEUE } from '../queue/queue.constants';
import { VideoQueueService } from '../queue/video-queue.service';
import { StorageService } from '../storage/storage.service';
import { FfmpegService } from './ffmpeg.service';
import { VideoProcessingProcessor } from './video-processing.processor';
import { WorkerModule } from './worker.module';

describe('WorkerModule', () => {
  let moduleRef: TestingModule | undefined;

  afterEach(async () => {
    if (moduleRef) {
      await moduleRef.close();
      moduleRef = undefined;
    }
  });

  it('should compile as a standalone context with worker providers and no HTTP controllers', async () => {
    const mockQueue = {
      add: jest.fn(),
      close: jest.fn().mockResolvedValue(undefined),
    };

    moduleRef = await Test.createTestingModule({
      imports: [WorkerModule],
    })
      .overrideProvider(getQueueToken(VIDEO_PROCESSING_QUEUE))
      .useValue(mockQueue)
      .compile();

    expect(moduleRef.get(FfmpegService)).toBeInstanceOf(FfmpegService);
    expect(moduleRef.get(VideoProcessingProcessor)).toBeInstanceOf(
      VideoProcessingProcessor,
    );
    expect(moduleRef.get(StorageService)).toBeInstanceOf(StorageService);
    expect(moduleRef.get(VideoQueueService)).toBeInstanceOf(VideoQueueService);

    const modulesContainer = moduleRef.get(ModulesContainer);
    const totalControllers = Array.from(modulesContainer.values()).reduce(
      (sum, mod) => sum + mod.controllers.size,
      0,
    );
    expect(totalControllers).toBe(0);
  }, 30000);
});
