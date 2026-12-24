import {
  getQueueOptionsToken,
  getQueueToken,
  getSharedConfigToken,
} from '@nestjs/bullmq';
import { ConfigModule } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import type {
  BullRootModuleOptions,
  RegisterQueueOptions,
} from '@nestjs/bullmq';
import queueConfig from '../config/queue.config';
import {
  VIDEO_MAINTENANCE_QUEUE,
  VIDEO_PROCESSING_DEFAULT_JOB_OPTIONS,
  VIDEO_PROCESSING_QUEUE,
} from './queue.constants';
import { QueueModule } from './queue.module';
import { VideoQueueService } from './video-queue.service';

describe('QueueModule', () => {
  const originalEnv = process.env;
  let moduleRef: TestingModule;

  beforeEach(async () => {
    process.env = {
      ...originalEnv,
      REDIS_HOST: 'test-redis',
      REDIS_PORT: '6380',
      BULLMQ_PREFIX: 'test-bull',
    };

    const mockQueue = {
      add: jest.fn(),
      close: jest.fn().mockResolvedValue(undefined),
    };

    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [queueConfig],
        }),
        QueueModule,
      ],
    })
      .overrideProvider(getQueueToken(VIDEO_PROCESSING_QUEUE))
      .useValue(mockQueue)
      .overrideProvider(getQueueToken(VIDEO_MAINTENANCE_QUEUE))
      .useValue(mockQueue)
      .compile();
  });

  afterEach(async () => {
    if (moduleRef) {
      await moduleRef.close();
    }
    process.env = originalEnv;
  });

  it('should compile, export VideoQueueService, and configure Redis connection and default job options', () => {
    const videoQueueService = moduleRef.get(VideoQueueService);
    const sharedConfig = moduleRef.get<BullRootModuleOptions>(
      getSharedConfigToken(),
    );
    const queueOptions = moduleRef.get<RegisterQueueOptions>(
      getQueueOptionsToken(VIDEO_PROCESSING_QUEUE),
    );
    const maintenanceQueueOptions = moduleRef.get<RegisterQueueOptions>(
      getQueueOptionsToken(VIDEO_MAINTENANCE_QUEUE),
    );

    expect(videoQueueService).toBeInstanceOf(VideoQueueService);
    expect(sharedConfig.connection).toEqual({
      host: 'test-redis',
      port: 6380,
    });
    expect(sharedConfig.prefix).toBe('test-bull');
    expect(queueOptions.name).toBe(VIDEO_PROCESSING_QUEUE);
    expect(queueOptions.defaultJobOptions).toEqual(
      VIDEO_PROCESSING_DEFAULT_JOB_OPTIONS,
    );
    expect(maintenanceQueueOptions.name).toBe(VIDEO_MAINTENANCE_QUEUE);
  });
});
