import { getQueueToken } from '@nestjs/bullmq';
import { ConfigModule, type ConfigType } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Queue, UnrecoverableError, Worker } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { DataSource, Repository } from 'typeorm';
import { Channel } from '../channels/entities/channel.entity';
import databaseConfig from '../config/database.config';
import { envValidationSchema } from '../config/env.validation';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import {
  PROCESS_VIDEO_JOB,
  type ProcessVideoJobData,
  type ReconcileVideosJobData,
  VIDEO_MAINTENANCE_QUEUE,
  VIDEO_PROCESSING_QUEUE,
} from '../queue/queue.constants';
import { QueueModule } from '../queue/queue.module';
import { buildVideoStorageKey } from '../storage/storage.constants';
import { StorageModule } from '../storage/storage.module';
import { StorageService } from '../storage/storage.service';
import { cleanAllTables } from '../test/create-test-data-source';
import { User } from '../users/entities/user.entity';
import { Video } from '../videos/entities/video.entity';
import { generateShortCode } from '../videos/short-code.util';
import { VideoStatus } from '../videos/video-status.enum';
import {
  VIDEO_RECONCILE_ADVISORY_LOCK_KEY,
  VideoReconcilerService,
} from './video-reconciler.service';

function getRedisConnection(): { host: string; port: number } {
  return {
    host: process.env.REDIS_HOST || 'redis',
    port: parseInt(process.env.REDIS_PORT || '6379', 10),
  };
}

function makeJobData(video: Video): ProcessVideoJobData {
  return {
    videoId: video.id,
    channelId: video.channel_id,
    storageKey: video.storage_key,
    mimeType: video.mime_type,
  };
}

describe('VideoReconcilerService (integration — PostgreSQL, MinIO, Redis/BullMQ)', () => {
  const envKeys = [
    'BULLMQ_PREFIX',
    'RECONCILE_DRAFT_TTL_HOURS',
    'RECONCILE_PROCESSING_STALE_MINUTES',
    'RECONCILE_BATCH_SIZE',
  ] as const;

  let savedEnv: Partial<Record<(typeof envKeys)[number], string | undefined>>;
  let activePrefix: string;
  let moduleRef: TestingModule;
  let reconciler: VideoReconcilerService;
  let dataSource: DataSource;
  let userRepository: Repository<User>;
  let channelRepository: Repository<Channel>;
  let videoRepository: Repository<Video>;
  let storageService: StorageService;
  let storageCfg: ConfigType<typeof storageConfig>;
  let videoProcessingQueue: Queue<ProcessVideoJobData>;
  let videoMaintenanceQueue: Queue<ReconcileVideosJobData>;
  let trackedUploads: Array<{ key: string; uploadId: string }>;
  let ephemeralWorkers: Worker[];

  beforeAll(async () => {
    savedEnv = {};
    for (const key of envKeys) {
      savedEnv[key] = process.env[key];
    }

    activePrefix = `bull-test-reconcile-${randomUUID().slice(0, 8)}`;
    process.env.BULLMQ_PREFIX = activePrefix;
    process.env.RECONCILE_DRAFT_TTL_HOURS = '24';
    process.env.RECONCILE_PROCESSING_STALE_MINUTES = '15';
    process.env.RECONCILE_BATCH_SIZE = '50';

    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [databaseConfig, queueConfig, storageConfig],
          validationSchema: envValidationSchema,
          validationOptions: { allowUnknown: true, abortEarly: false },
        }),
        TypeOrmModule.forRootAsync({
          imports: [ConfigModule],
          inject: [databaseConfig.KEY],
          useFactory: (dbConfig: ConfigType<typeof databaseConfig>) => ({
            type: 'postgres',
            host: dbConfig.host,
            port: dbConfig.port,
            username: dbConfig.username,
            password: dbConfig.password,
            database: dbConfig.name,
            entities: [User, Channel, Video],
            autoLoadEntities: true,
            synchronize: false,
          }),
        }),
        TypeOrmModule.forFeature([User, Channel, Video]),
        StorageModule,
        QueueModule,
      ],
      providers: [VideoReconcilerService],
    }).compile();

    await moduleRef.init();

    reconciler = moduleRef.get(VideoReconcilerService);
    dataSource = moduleRef.get(DataSource);
    userRepository = dataSource.getRepository(User);
    channelRepository = dataSource.getRepository(Channel);
    videoRepository = dataSource.getRepository(Video);
    storageService = moduleRef.get(StorageService);
    storageCfg = moduleRef.get<ConfigType<typeof storageConfig>>(
      storageConfig.KEY,
    );
    videoProcessingQueue = moduleRef.get<Queue<ProcessVideoJobData>>(
      getQueueToken(VIDEO_PROCESSING_QUEUE),
    );
    videoMaintenanceQueue = moduleRef.get<Queue<ReconcileVideosJobData>>(
      getQueueToken(VIDEO_MAINTENANCE_QUEUE),
    );
  }, 30000);

  beforeEach(async () => {
    trackedUploads = [];
    ephemeralWorkers = [];
    await cleanAllTables(dataSource);
    await videoProcessingQueue.obliterate({ force: true });
  });

  afterEach(async () => {
    jest.restoreAllMocks();

    for (const worker of ephemeralWorkers) {
      await worker.close(true).catch(() => undefined);
    }

    for (const upload of trackedUploads) {
      await storageService
        .abortMultipartUpload({
          bucket: storageCfg.videosBucket,
          key: upload.key,
          uploadId: upload.uploadId,
        })
        .catch(() => undefined);
    }

    await videoProcessingQueue
      .obliterate({ force: true })
      .catch(() => undefined);
    await cleanAllTables(dataSource);
  });

  afterAll(async () => {
    await videoProcessingQueue
      ?.obliterate({ force: true })
      .catch(() => undefined);
    await videoMaintenanceQueue
      ?.obliterate({ force: true })
      .catch(() => undefined);
    await moduleRef?.close();

    for (const key of envKeys) {
      const value = savedEnv[key];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  async function seedChannel(): Promise<Channel> {
    const suffix = randomUUID().slice(0, 8);
    const user = await userRepository.save(
      userRepository.create({
        email: `reconcile-${suffix}@example.com`,
        password: 'hashed-password-placeholder',
        is_confirmed: true,
      }),
    );

    return channelRepository.save(
      channelRepository.create({
        user_id: user.id,
        name: `Reconcile Channel ${suffix}`,
        nickname: `reconcile_${suffix}`,
      }),
    );
  }

  async function seedVideo(params: {
    channelId: string;
    status: VideoStatus;
    uploadId?: string | null;
    ageSql?: string;
    timestampColumn?: 'created_at' | 'updated_at';
  }): Promise<Video> {
    const videoId = randomUUID();
    const storageKey = buildVideoStorageKey(
      params.channelId,
      videoId,
      'video/mp4',
    );
    const saved = await videoRepository.save(
      videoRepository.create({
        id: videoId,
        channel_id: params.channelId,
        short_code: generateShortCode(),
        title: `Video ${videoId.slice(0, 6)}`,
        original_filename: 'clip.mp4',
        mime_type: 'video/mp4',
        file_size: 1024,
        status: params.status,
        storage_key: storageKey,
        upload_id: params.uploadId ?? null,
      }),
    );

    if (params.ageSql) {
      const col = params.timestampColumn ?? 'created_at';
      await dataSource.query(
        `UPDATE videos SET ${col} = NOW() - ($1)::interval WHERE id = $2`,
        [params.ageSql, saved.id],
      );
    }

    return await videoRepository.findOneByOrFail({ id: saved.id });
  }

  async function createRealMultipartDraft(
    channelId: string,
    ageSql: string,
  ): Promise<Video> {
    const videoId = randomUUID();
    const storageKey = buildVideoStorageKey(channelId, videoId, 'video/mp4');
    const { uploadId } = await storageService.createMultipartUpload({
      bucket: storageCfg.videosBucket,
      key: storageKey,
      contentType: 'video/mp4',
    });
    trackedUploads.push({ key: storageKey, uploadId });

    await videoRepository.save(
      videoRepository.create({
        id: videoId,
        channel_id: channelId,
        short_code: generateShortCode(),
        title: `Draft ${videoId.slice(0, 6)}`,
        original_filename: 'draft.mp4',
        mime_type: 'video/mp4',
        file_size: 1024,
        status: VideoStatus.DRAFT,
        storage_key: storageKey,
        upload_id: uploadId,
      }),
    );

    await dataSource.query(
      'UPDATE videos SET created_at = NOW() - ($1)::interval WHERE id = $2',
      [ageSql, videoId],
    );

    return videoRepository.findOneByOrFail({ id: videoId });
  }

  async function waitForJobState(
    jobId: string,
    expectedState: string,
    timeoutMs = 10000,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const job = await videoProcessingQueue.getJob(jobId);
      if (job && (await job.getState()) === expectedState) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(
      `Timed out waiting for job ${jobId} to reach state "${expectedState}"`,
    );
  }

  async function assertAdvisoryLockAcquirable(): Promise<void> {
    const verifier = dataSource.createQueryRunner();
    await verifier.connect();
    try {
      const [{ acquired }] = (await verifier.query(
        'SELECT pg_try_advisory_lock($1) AS acquired',
        [VIDEO_RECONCILE_ADVISORY_LOCK_KEY],
      )) as Array<{ acquired: boolean }>;
      expect(acquired).toBe(true);
    } finally {
      await verifier.query('SELECT pg_advisory_unlock($1)', [
        VIDEO_RECONCILE_ADVISORY_LOCK_KEY,
      ]);
      await verifier.release();
    }
  }

  it('should skip reconciliation when another PostgreSQL session holds the advisory lock and unlock cleanly after running', async () => {
    const channel = await seedChannel();
    const expiredDraft = await createRealMultipartDraft(channel.id, '25 hours');
    const staleProcessing = await seedVideo({
      channelId: channel.id,
      status: VideoStatus.PROCESSING,
      ageSql: '20 minutes',
      timestampColumn: 'updated_at',
    });

    const holder = dataSource.createQueryRunner();
    await holder.connect();
    try {
      const [{ acquired }] = (await holder.query(
        'SELECT pg_try_advisory_lock($1) AS acquired',
        [VIDEO_RECONCILE_ADVISORY_LOCK_KEY],
      )) as Array<{ acquired: boolean }>;
      expect(acquired).toBe(true);

      const skippedSummary = await reconciler.reconcile();
      expect(skippedSummary.skipped).toBe(true);

      // Nothing modified while lock is held
      expect(
        await videoRepository.findOneBy({ id: expiredDraft.id }),
      ).not.toBeNull();
      await expect(
        storageService.listParts({
          bucket: storageCfg.videosBucket,
          key: expiredDraft.storage_key,
          uploadId: expiredDraft.upload_id!,
        }),
      ).resolves.toEqual([]);
      expect(
        await videoProcessingQueue.getJob(staleProcessing.id),
      ).toBeUndefined();
    } finally {
      await holder.query('SELECT pg_advisory_unlock($1)', [
        VIDEO_RECONCILE_ADVISORY_LOCK_KEY,
      ]);
      await holder.release();
    }

    // Now reconciliation acquires the lock, processes both rows, and releases it
    const ranSummary = await reconciler.reconcile();
    expect(ranSummary.skipped).toBe(false);
    expect(ranSummary.expiredDraftsCleaned).toBe(1);
    expect(ranSummary.processingReenqueued).toBe(1);

    // Verify advisory lock was released after normal completion
    await assertAdvisoryLockAcquirable();

    // Verify advisory lock is also released when an unhandled error occurs
    jest
      .spyOn(videoRepository, 'createQueryBuilder')
      .mockImplementationOnce(() => {
        throw new Error('Simulated unhandled sweep failure');
      });
    await expect(reconciler.reconcile()).rejects.toThrow(
      'Simulated unhandled sweep failure',
    );

    await assertAdvisoryLockAcquirable();
  }, 30000);

  it('should abort real MinIO multipart uploads for expired DRAFTs, tolerate NoSuchUpload, preserve fresh DRAFTs, and guard concurrent transitions', async () => {
    const channel = await seedChannel();
    const expiredWithUpload = await createRealMultipartDraft(
      channel.id,
      '25 hours',
    );
    const expiredMissingS3 = await seedVideo({
      channelId: channel.id,
      status: VideoStatus.DRAFT,
      uploadId: 'non-existent-upload-id',
      ageSql: '30 hours',
      timestampColumn: 'created_at',
    });
    const freshDraft = await createRealMultipartDraft(channel.id, '2 hours');
    const racedDraft = await createRealMultipartDraft(channel.id, '26 hours');

    const originalAbort = storageService.abortMultipartUpload.bind(
      storageService,
    ) as StorageService['abortMultipartUpload'];
    jest
      .spyOn(storageService, 'abortMultipartUpload')
      .mockImplementation(async (params) => {
        if (params.key === racedDraft.storage_key) {
          // Simulate concurrent POST /videos/:id/uploads/complete winning the race
          await dataSource.query(
            `UPDATE videos SET status = $1, upload_id = NULL WHERE id = $2`,
            [VideoStatus.PROCESSING, racedDraft.id],
          );
          throw Object.assign(new Error('NoSuchUpload'), {
            Code: 'NoSuchUpload',
          });
        }
        return originalAbort(params);
      });

    const summary = await reconciler.reconcile();

    expect(summary.skipped).toBe(false);
    expect(summary.expiredDraftsCleaned).toBe(2);
    expect(summary.expiredDraftsSkippedConcurrent).toBe(1);

    // Expired DRAFTs were deleted
    expect(
      await videoRepository.findOneBy({ id: expiredWithUpload.id }),
    ).toBeNull();
    expect(
      await videoRepository.findOneBy({ id: expiredMissingS3.id }),
    ).toBeNull();

    // Real MinIO multipart upload was aborted
    await expect(
      storageService.listParts({
        bucket: storageCfg.videosBucket,
        key: expiredWithUpload.storage_key,
        uploadId: expiredWithUpload.upload_id!,
      }),
    ).rejects.toMatchObject({ name: 'NoSuchUpload' });

    // Fresh DRAFT remained untouched in DB and MinIO
    const keptFresh = await videoRepository.findOneBy({ id: freshDraft.id });
    expect(keptFresh?.status).toBe(VideoStatus.DRAFT);
    await expect(
      storageService.listParts({
        bucket: storageCfg.videosBucket,
        key: freshDraft.storage_key,
        uploadId: freshDraft.upload_id!,
      }),
    ).resolves.toEqual([]);

    // Concurrently transitioned video was preserved as PROCESSING
    const keptRaced = await videoRepository.findOneBy({ id: racedDraft.id });
    expect(keptRaced?.status).toBe(VideoStatus.PROCESSING);
  }, 30000);

  it('should heal stuck PROCESSING rows across missing, completed, active, waiting, delayed, failed, and already-READY states', async () => {
    const channel = await seedChannel();

    const freshProcessing = await seedVideo({
      channelId: channel.id,
      status: VideoStatus.PROCESSING,
      ageSql: '5 minutes',
      timestampColumn: 'updated_at',
    });
    const staleMissingJob = await seedVideo({
      channelId: channel.id,
      status: VideoStatus.PROCESSING,
      ageSql: '20 minutes',
      timestampColumn: 'updated_at',
    });
    const staleWaitingJob = await seedVideo({
      channelId: channel.id,
      status: VideoStatus.PROCESSING,
      ageSql: '20 minutes',
      timestampColumn: 'updated_at',
    });
    const staleDelayedJob = await seedVideo({
      channelId: channel.id,
      status: VideoStatus.PROCESSING,
      ageSql: '20 minutes',
      timestampColumn: 'updated_at',
    });
    const staleActiveJob = await seedVideo({
      channelId: channel.id,
      status: VideoStatus.PROCESSING,
      ageSql: '20 minutes',
      timestampColumn: 'updated_at',
    });
    const staleCompletedJob = await seedVideo({
      channelId: channel.id,
      status: VideoStatus.PROCESSING,
      ageSql: '20 minutes',
      timestampColumn: 'updated_at',
    });
    const staleFailedJob = await seedVideo({
      channelId: channel.id,
      status: VideoStatus.PROCESSING,
      ageSql: '20 minutes',
      timestampColumn: 'updated_at',
    });
    const racedToReadyWithFailedJob = await seedVideo({
      channelId: channel.id,
      status: VideoStatus.PROCESSING,
      ageSql: '20 minutes',
      timestampColumn: 'updated_at',
    });
    const alreadyReadyWithFailedJob = await seedVideo({
      channelId: channel.id,
      status: VideoStatus.READY,
      ageSql: '20 minutes',
      timestampColumn: 'updated_at',
    });

    // Seed completed and failed jobs using a real ephemeral BullMQ worker
    await videoProcessingQueue.add(
      PROCESS_VIDEO_JOB,
      makeJobData(staleCompletedJob),
      { jobId: staleCompletedJob.id },
    );
    await videoProcessingQueue.add(
      PROCESS_VIDEO_JOB,
      makeJobData(staleFailedJob),
      { jobId: staleFailedJob.id, attempts: 1 },
    );
    await videoProcessingQueue.add(
      PROCESS_VIDEO_JOB,
      makeJobData(racedToReadyWithFailedJob),
      { jobId: racedToReadyWithFailedJob.id, attempts: 1 },
    );
    await videoProcessingQueue.add(
      PROCESS_VIDEO_JOB,
      makeJobData(alreadyReadyWithFailedJob),
      { jobId: alreadyReadyWithFailedJob.id, attempts: 1 },
    );

    const setupWorker = new Worker<ProcessVideoJobData>(
      VIDEO_PROCESSING_QUEUE,
      (job) => {
        if (job.id === staleCompletedJob.id) {
          return Promise.resolve();
        }
        return Promise.reject(
          new UnrecoverableError(
            'ffprobe failed for http://minio:9000/videos/c/v.mp4?X-Amz-Signature=supersecret',
          ),
        );
      },
      {
        connection: getRedisConnection(),
        prefix: activePrefix,
        concurrency: 4,
      },
    );
    ephemeralWorkers.push(setupWorker);

    await waitForJobState(staleCompletedJob.id, 'completed');
    await waitForJobState(staleFailedJob.id, 'failed');
    await waitForJobState(racedToReadyWithFailedJob.id, 'failed');
    await waitForJobState(alreadyReadyWithFailedJob.id, 'failed');
    await setupWorker.close();

    // Seed an active job held open while reconcile() runs
    let releaseActiveJob!: () => void;
    const activeJobEntered = new Promise<void>((resolve) => {
      const holdPromise = new Promise<void>((release) => {
        releaseActiveJob = release;
      });
      const activeWorker = new Worker<ProcessVideoJobData>(
        VIDEO_PROCESSING_QUEUE,
        async (job) => {
          if (job.id === staleActiveJob.id) {
            resolve();
            await holdPromise;
          }
        },
        {
          connection: getRedisConnection(),
          prefix: activePrefix,
          concurrency: 1,
        },
      );
      ephemeralWorkers.push(activeWorker);
    });

    await videoProcessingQueue.add(
      PROCESS_VIDEO_JOB,
      makeJobData(staleActiveJob),
      { jobId: staleActiveJob.id },
    );
    await activeJobEntered;
    await waitForJobState(staleActiveJob.id, 'active');

    let summary: Awaited<ReturnType<VideoReconcilerService['reconcile']>>;
    try {
      // Seed waiting and delayed jobs (activeWorker has concurrency 1 so waiting stays waiting)
      await videoProcessingQueue.add(
        PROCESS_VIDEO_JOB,
        makeJobData(staleWaitingJob),
        { jobId: staleWaitingJob.id },
      );
      await videoProcessingQueue.add(
        PROCESS_VIDEO_JOB,
        makeJobData(staleDelayedJob),
        { jobId: staleDelayedJob.id, delay: 60_000 },
      );

      // Simulate concurrent transition to READY right before conditional UPDATE executes
      const originalGetJob = videoProcessingQueue.getJob.bind(
        videoProcessingQueue,
      ) as Queue<ProcessVideoJobData>['getJob'];
      jest
        .spyOn(videoProcessingQueue, 'getJob')
        .mockImplementation(async (jobId) => {
          if (jobId === racedToReadyWithFailedJob.id) {
            await dataSource.query(
              `UPDATE videos SET status = $1, processing_error = NULL WHERE id = $2`,
              [VideoStatus.READY, racedToReadyWithFailedJob.id],
            );
          }
          return originalGetJob(jobId);
        });

      summary = await reconciler.reconcile();

      // Inspect queue states while activeWorker is still pinned on staleActiveJob (concurrency: 1)
      expect(
        await videoProcessingQueue.getJob(freshProcessing.id),
      ).toBeUndefined();

      const reenqueuedMissing = await videoProcessingQueue.getJob(
        staleMissingJob.id,
      );
      expect(reenqueuedMissing).toBeDefined();
      expect(reenqueuedMissing?.name).toBe(PROCESS_VIDEO_JOB);
      expect(reenqueuedMissing?.data).toEqual(makeJobData(staleMissingJob));
      expect(await reenqueuedMissing?.getState()).toBe('waiting');

      const reenqueuedCompleted = await videoProcessingQueue.getJob(
        staleCompletedJob.id,
      );
      expect(reenqueuedCompleted).toBeDefined();
      expect(reenqueuedCompleted?.data).toEqual(makeJobData(staleCompletedJob));
      expect(await reenqueuedCompleted?.getState()).toBe('waiting');
    } finally {
      releaseActiveJob();
    }

    expect(summary.skipped).toBe(false);
    expect(summary.processingSkippedActive).toBe(3); // active, waiting, delayed
    expect(summary.processingReenqueued).toBe(2); // missing, stale completed
    expect(summary.processingMarkedFailed).toBe(1); // orphaned failed

    // Waiting, delayed, and active videos remained PROCESSING
    expect(
      (await videoRepository.findOneByOrFail({ id: staleWaitingJob.id }))
        .status,
    ).toBe(VideoStatus.PROCESSING);
    expect(
      (await videoRepository.findOneByOrFail({ id: staleDelayedJob.id }))
        .status,
    ).toBe(VideoStatus.PROCESSING);
    expect(
      (await videoRepository.findOneByOrFail({ id: staleActiveJob.id })).status,
    ).toBe(VideoStatus.PROCESSING);

    // Orphaned failed job transitioned PROCESSING -> FAILED with sanitized processing_error
    const failedRow = await videoRepository.findOneByOrFail({
      id: staleFailedJob.id,
    });
    expect(failedRow.status).toBe(VideoStatus.FAILED);
    expect(failedRow.processing_error).toBe(
      'ffprobe failed for http://minio:9000/videos/c/v.mp4?[redacted]',
    );
    expect(failedRow.processing_error).not.toContain('supersecret');

    // Already-READY and concurrently transitioned READY rows were never overwritten
    const racedReadyRow = await videoRepository.findOneByOrFail({
      id: racedToReadyWithFailedJob.id,
    });
    expect(racedReadyRow.status).toBe(VideoStatus.READY);
    expect(racedReadyRow.processing_error).toBeNull();

    const readyRow = await videoRepository.findOneByOrFail({
      id: alreadyReadyWithFailedJob.id,
    });
    expect(readyRow.status).toBe(VideoStatus.READY);
    expect(readyRow.processing_error).toBeNull();
  }, 30000);
});
