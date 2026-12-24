import { Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import type { Job, Queue } from 'bullmq';
import type { DataSource, QueryRunner, Repository } from 'typeorm';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import type { ProcessVideoJobData } from '../queue/queue.constants';
import { VideoQueueService } from '../queue/video-queue.service';
import { StorageService } from '../storage/storage.service';
import { Video } from '../videos/entities/video.entity';
import { VideoStatus } from '../videos/video-status.enum';
import {
  VIDEO_RECONCILE_ADVISORY_LOCK_KEY,
  VideoReconcilerService,
} from './video-reconciler.service';

interface MockSelectQb {
  where: jest.Mock;
  andWhere: jest.Mock;
  orderBy: jest.Mock;
  limit: jest.Mock;
  getMany: jest.Mock;
}

interface MockDeleteQb {
  delete: jest.Mock;
  from: jest.Mock;
  where: jest.Mock;
  andWhere: jest.Mock;
  execute: jest.Mock;
}

interface MockUpdateQb {
  update: jest.Mock;
  set: jest.Mock;
  where: jest.Mock;
  andWhere: jest.Mock;
  execute: jest.Mock;
}

function makeVideo(overrides: Partial<Video> = {}): Video {
  return {
    id: 'video-1',
    channel_id: 'channel-1',
    short_code: 'abc12345678',
    title: 'Sample Video',
    original_filename: 'sample.mp4',
    mime_type: 'video/mp4',
    file_size: 1024,
    status: VideoStatus.DRAFT,
    storage_key: 'channel-1/video-1/original.mp4',
    thumbnail_key: null,
    upload_id: 'upload-1',
    duration_seconds: null,
    width: null,
    height: null,
    processing_error: null,
    created_at: new Date('2026-12-20T00:00:00Z'),
    updated_at: new Date('2026-12-20T00:00:00Z'),
    ...overrides,
  } as Video;
}

function makeSelectQb(rows: Video[]): MockSelectQb {
  const qb: MockSelectQb = {
    where: jest.fn(),
    andWhere: jest.fn(),
    orderBy: jest.fn(),
    limit: jest.fn(),
    getMany: jest.fn().mockResolvedValue(rows),
  };
  qb.where.mockReturnValue(qb);
  qb.andWhere.mockReturnValue(qb);
  qb.orderBy.mockReturnValue(qb);
  qb.limit.mockReturnValue(qb);
  return qb;
}

function makeDeleteQb(affected = 1): MockDeleteQb {
  const qb: MockDeleteQb = {
    delete: jest.fn(),
    from: jest.fn(),
    where: jest.fn(),
    andWhere: jest.fn(),
    execute: jest.fn().mockResolvedValue({ affected }),
  };
  qb.delete.mockReturnValue(qb);
  qb.from.mockReturnValue(qb);
  qb.where.mockReturnValue(qb);
  qb.andWhere.mockReturnValue(qb);
  return qb;
}

function makeUpdateQb(affected = 1): MockUpdateQb {
  const qb: MockUpdateQb = {
    update: jest.fn(),
    set: jest.fn(),
    where: jest.fn(),
    andWhere: jest.fn(),
    execute: jest.fn().mockResolvedValue({ affected }),
  };
  qb.update.mockReturnValue(qb);
  qb.set.mockReturnValue(qb);
  qb.where.mockReturnValue(qb);
  qb.andWhere.mockReturnValue(qb);
  return qb;
}

function makeBullJob(
  state: string,
  failedReason?: string,
): jest.Mocked<Pick<Job<ProcessVideoJobData>, 'getState' | 'remove'>> & {
  failedReason?: string;
} {
  return {
    getState: jest.fn().mockResolvedValue(state),
    remove: jest.fn().mockResolvedValue(undefined),
    failedReason,
  };
}

describe('VideoReconcilerService', () => {
  let service: VideoReconcilerService;
  let queryRunner: jest.Mocked<
    Pick<QueryRunner, 'connect' | 'query' | 'release'>
  >;
  let dataSource: jest.Mocked<Pick<DataSource, 'createQueryRunner'>>;
  let videoRepository: jest.Mocked<
    Pick<Repository<Video>, 'createQueryBuilder'>
  >;
  let storageService: jest.Mocked<Pick<StorageService, 'abortMultipartUpload'>>;
  let videoQueueService: jest.Mocked<
    Pick<VideoQueueService, 'enqueueVideoProcessing'>
  >;
  let videoProcessingQueue: jest.Mocked<
    Pick<Queue<ProcessVideoJobData>, 'getJob'>
  >;
  let storageCfg: ConfigType<typeof storageConfig>;
  let queueCfg: ConfigType<typeof queueConfig>;
  let warnSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    queryRunner = {
      connect: jest.fn().mockResolvedValue(undefined),
      query: jest.fn().mockResolvedValue([{ acquired: true }]),
      release: jest.fn().mockResolvedValue(undefined),
    };
    dataSource = {
      createQueryRunner: jest
        .fn()
        .mockReturnValue(queryRunner as unknown as QueryRunner),
    };
    videoRepository = {
      createQueryBuilder: jest.fn(),
    };
    storageService = {
      abortMultipartUpload: jest.fn().mockResolvedValue(undefined),
    };
    videoQueueService = {
      enqueueVideoProcessing: jest.fn().mockResolvedValue({}),
    };
    videoProcessingQueue = {
      getJob: jest.fn().mockResolvedValue(undefined),
    };
    storageCfg = {
      internalEndpoint: 'http://minio:9000',
      publicEndpoint: 'http://minio.localhost:9000',
      region: 'us-east-1',
      accessKey: 'minioadmin',
      secretKey: 'minioadmin',
      videosBucket: 'videos',
      thumbnailsBucket: 'thumbnails',
      presignTtlSeconds: 900,
      partSizeBytes: 5 * 1024 * 1024,
      streamChunkBytes: 1024 * 1024,
    };
    queueCfg = {
      host: 'redis',
      port: 6379,
      prefix: 'bull',
      workerConcurrency: 2,
      ffmpegTimeoutMs: 30000,
      reconcileEnabled: true,
      reconcileIntervalMs: 300000,
      reconcileDraftTtlHours: 24,
      reconcileProcessingStaleMinutes: 15,
      reconcileBatchSize: 50,
    };

    service = new VideoReconcilerService(
      dataSource as unknown as DataSource,
      videoRepository as unknown as Repository<Video>,
      storageService as unknown as StorageService,
      videoQueueService as unknown as VideoQueueService,
      videoProcessingQueue as unknown as Queue<ProcessVideoJobData>,
      storageCfg,
      queueCfg,
    );

    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    jest.spyOn(Logger.prototype, 'debug').mockImplementation();
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('advisory lock coordination', () => {
    it('should skip immediately and release QueryRunner when advisory lock is already held', async () => {
      queryRunner.query.mockResolvedValueOnce([{ acquired: false }]);

      const result = await service.reconcile();

      expect(result).toEqual({
        skipped: true,
        expiredDraftsCleaned: 0,
        expiredDraftsSkippedConcurrent: 0,
        processingReenqueued: 0,
        processingMarkedFailed: 0,
        processingSkippedActive: 0,
      });
      expect(queryRunner.connect).toHaveBeenCalledTimes(1);
      expect(queryRunner.query).toHaveBeenCalledTimes(1);
      expect(queryRunner.query).toHaveBeenCalledWith(
        'SELECT pg_try_advisory_lock($1) AS acquired',
        [VIDEO_RECONCILE_ADVISORY_LOCK_KEY],
      );
      expect(queryRunner.release).toHaveBeenCalledTimes(1);
      expect(videoRepository.createQueryBuilder).not.toHaveBeenCalled();
      expect(storageService.abortMultipartUpload).not.toHaveBeenCalled();
      expect(videoProcessingQueue.getJob).not.toHaveBeenCalled();
    });

    it('should unlock the advisory lock and release QueryRunner when a sweep throws an unhandled error', async () => {
      const failingSelect = makeSelectQb([]);
      failingSelect.getMany.mockRejectedValueOnce(
        new Error('PG connection lost'),
      );
      videoRepository.createQueryBuilder.mockReturnValueOnce(
        failingSelect as never,
      );

      await expect(service.reconcile()).rejects.toThrow('PG connection lost');

      expect(queryRunner.query).toHaveBeenNthCalledWith(
        1,
        'SELECT pg_try_advisory_lock($1) AS acquired',
        [VIDEO_RECONCILE_ADVISORY_LOCK_KEY],
      );
      expect(queryRunner.query).toHaveBeenNthCalledWith(
        2,
        'SELECT pg_advisory_unlock($1)',
        [VIDEO_RECONCILE_ADVISORY_LOCK_KEY],
      );
      expect(queryRunner.release).toHaveBeenCalledTimes(1);
    });

    it('should still release QueryRunner if pg_advisory_unlock throws in finally', async () => {
      const emptyDrafts = makeSelectQb([]);
      const emptyProcessing = makeSelectQb([]);
      videoRepository.createQueryBuilder
        .mockReturnValueOnce(emptyDrafts as never)
        .mockReturnValueOnce(emptyProcessing as never);
      queryRunner.query
        .mockResolvedValueOnce([{ acquired: true }])
        .mockRejectedValueOnce(new Error('Unlock failed'));

      await service.reconcile();

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Unlock failed'),
      );
      expect(queryRunner.release).toHaveBeenCalledTimes(1);
    });
  });

  describe('expired DRAFT sweep', () => {
    it('should query with configured TTL and batch size, abort S3 upload, and conditionally delete DRAFT rows', async () => {
      const draft = makeVideo({ id: 'draft-1', upload_id: 'upload-1' });
      const draftSelect = makeSelectQb([draft]);
      const draftDelete = makeDeleteQb(1);
      const emptyProcessing = makeSelectQb([]);

      videoRepository.createQueryBuilder
        .mockReturnValueOnce(draftSelect as never)
        .mockReturnValueOnce(draftDelete as never)
        .mockReturnValueOnce(emptyProcessing as never);

      const result = await service.reconcile();

      expect(result.expiredDraftsCleaned).toBe(1);
      expect(draftSelect.where).toHaveBeenCalledWith('video.status = :status', {
        status: VideoStatus.DRAFT,
      });
      expect(draftSelect.andWhere).toHaveBeenCalledWith(
        'video.created_at < NOW() - MAKE_INTERVAL(hours => :ttlHours)',
        { ttlHours: 24 },
      );
      expect(draftSelect.limit).toHaveBeenCalledWith(50);
      expect(storageService.abortMultipartUpload).toHaveBeenCalledWith({
        bucket: 'videos',
        key: draft.storage_key,
        uploadId: 'upload-1',
      });
      expect(draftDelete.where).toHaveBeenCalledWith('id = :id', {
        id: 'draft-1',
      });
      expect(draftDelete.andWhere).toHaveBeenCalledWith('status = :status', {
        status: VideoStatus.DRAFT,
      });
    });

    it('should tolerate NoSuchUpload without warning and still delete the DRAFT row', async () => {
      const draft = makeVideo({ id: 'draft-missing-s3', upload_id: 'gone' });
      const draftSelect = makeSelectQb([draft]);
      const draftDelete = makeDeleteQb(1);
      const emptyProcessing = makeSelectQb([]);

      storageService.abortMultipartUpload.mockRejectedValueOnce(
        Object.assign(new Error('NoSuchUpload'), { Code: 'NoSuchUpload' }),
      );
      videoRepository.createQueryBuilder
        .mockReturnValueOnce(draftSelect as never)
        .mockReturnValueOnce(draftDelete as never)
        .mockReturnValueOnce(emptyProcessing as never);

      const result = await service.reconcile();

      expect(result.expiredDraftsCleaned).toBe(1);
      expect(warnSpy).not.toHaveBeenCalled();
      expect(draftDelete.execute).toHaveBeenCalledTimes(1);
    });

    it('should log transient S3 abort errors without halting the rest of the DRAFT batch', async () => {
      const draft1 = makeVideo({ id: 'draft-1', upload_id: 'up-1' });
      const draft2 = makeVideo({ id: 'draft-2', upload_id: 'up-2' });
      const draftSelect = makeSelectQb([draft1, draft2]);
      const delete1 = makeDeleteQb(1);
      const delete2 = makeDeleteQb(1);
      const emptyProcessing = makeSelectQb([]);

      storageService.abortMultipartUpload
        .mockRejectedValueOnce(new Error('S3 503 ServiceUnavailable'))
        .mockResolvedValueOnce(undefined);
      videoRepository.createQueryBuilder
        .mockReturnValueOnce(draftSelect as never)
        .mockReturnValueOnce(delete1 as never)
        .mockReturnValueOnce(delete2 as never)
        .mockReturnValueOnce(emptyProcessing as never);

      const result = await service.reconcile();

      expect(result.expiredDraftsCleaned).toBe(2);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('S3 503 ServiceUnavailable'),
      );
      expect(storageService.abortMultipartUpload).toHaveBeenCalledTimes(2);
      expect(delete1.execute).toHaveBeenCalledTimes(1);
      expect(delete2.execute).toHaveBeenCalledTimes(1);
    });

    it('should skip abortMultipartUpload when upload_id is null and preserve rows transitioned concurrently', async () => {
      const draft = makeVideo({ id: 'draft-raced', upload_id: null });
      const draftSelect = makeSelectQb([draft]);
      const draftDelete = makeDeleteQb(0);
      const emptyProcessing = makeSelectQb([]);

      videoRepository.createQueryBuilder
        .mockReturnValueOnce(draftSelect as never)
        .mockReturnValueOnce(draftDelete as never)
        .mockReturnValueOnce(emptyProcessing as never);

      const result = await service.reconcile();

      expect(storageService.abortMultipartUpload).not.toHaveBeenCalled();
      expect(result.expiredDraftsCleaned).toBe(0);
      expect(result.expiredDraftsSkippedConcurrent).toBe(1);
    });

    it('should isolate per-row DB delete errors and continue cleaning remaining DRAFT rows', async () => {
      const draft1 = makeVideo({ id: 'draft-err', upload_id: null });
      const draft2 = makeVideo({ id: 'draft-ok', upload_id: null });
      const draftSelect = makeSelectQb([draft1, draft2]);
      const failingDelete = makeDeleteQb(0);
      failingDelete.execute.mockRejectedValueOnce(new Error('DB deadlock'));
      const okDelete = makeDeleteQb(1);
      const emptyProcessing = makeSelectQb([]);

      videoRepository.createQueryBuilder
        .mockReturnValueOnce(draftSelect as never)
        .mockReturnValueOnce(failingDelete as never)
        .mockReturnValueOnce(okDelete as never)
        .mockReturnValueOnce(emptyProcessing as never);

      const result = await service.reconcile();

      expect(result.expiredDraftsCleaned).toBe(1);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          'Failed to reconcile expired DRAFT video draft-err: DB deadlock',
        ),
      );
      expect(okDelete.execute).toHaveBeenCalledTimes(1);
    });
  });

  describe('stuck PROCESSING sweep', () => {
    it.each([
      'active',
      'waiting',
      'delayed',
      'prioritized',
      'waiting-children',
      'paused',
    ])(
      'should leave stale PROCESSING video untouched when BullMQ job state is "%s"',
      async (state) => {
        const video = makeVideo({
          id: `vid-${state}`,
          status: VideoStatus.PROCESSING,
          upload_id: null,
        });
        const emptyDrafts = makeSelectQb([]);
        const processingSelect = makeSelectQb([video]);
        const job = makeBullJob(state);

        videoRepository.createQueryBuilder
          .mockReturnValueOnce(emptyDrafts as never)
          .mockReturnValueOnce(processingSelect as never);
        videoProcessingQueue.getJob.mockResolvedValueOnce(
          job as unknown as Job<ProcessVideoJobData>,
        );

        const result = await service.reconcile();

        expect(result.processingSkippedActive).toBe(1);
        expect(result.processingReenqueued).toBe(0);
        expect(result.processingMarkedFailed).toBe(0);
        expect(job.remove).not.toHaveBeenCalled();
        expect(videoQueueService.enqueueVideoProcessing).not.toHaveBeenCalled();
      },
    );

    it('should re-enqueue process-video when no BullMQ job exists for a stale PROCESSING row', async () => {
      const video = makeVideo({
        id: 'vid-missing-job',
        channel_id: 'chan-9',
        storage_key: 'chan-9/vid-missing-job/original.mp4',
        mime_type: 'video/webm',
        status: VideoStatus.PROCESSING,
        upload_id: null,
      });
      const emptyDrafts = makeSelectQb([]);
      const processingSelect = makeSelectQb([video]);

      videoRepository.createQueryBuilder
        .mockReturnValueOnce(emptyDrafts as never)
        .mockReturnValueOnce(processingSelect as never);
      videoProcessingQueue.getJob.mockResolvedValueOnce(undefined);

      const result = await service.reconcile();

      expect(result.processingReenqueued).toBe(1);
      expect(processingSelect.andWhere).toHaveBeenCalledWith(
        'video.updated_at < NOW() - MAKE_INTERVAL(mins => :staleMinutes)',
        { staleMinutes: 15 },
      );
      expect(processingSelect.limit).toHaveBeenCalledWith(50);
      expect(videoQueueService.enqueueVideoProcessing).toHaveBeenCalledWith({
        videoId: 'vid-missing-job',
        channelId: 'chan-9',
        storageKey: 'chan-9/vid-missing-job/original.mp4',
        mimeType: 'video/webm',
      });
    });

    it('should re-enqueue process-video when job state is unknown', async () => {
      const video = makeVideo({
        id: 'vid-unknown',
        status: VideoStatus.PROCESSING,
      });
      const emptyDrafts = makeSelectQb([]);
      const processingSelect = makeSelectQb([video]);
      const job = makeBullJob('unknown');

      videoRepository.createQueryBuilder
        .mockReturnValueOnce(emptyDrafts as never)
        .mockReturnValueOnce(processingSelect as never);
      videoProcessingQueue.getJob.mockResolvedValueOnce(
        job as unknown as Job<ProcessVideoJobData>,
      );

      const result = await service.reconcile();

      expect(result.processingReenqueued).toBe(1);
      expect(job.remove).not.toHaveBeenCalled();
      expect(videoQueueService.enqueueVideoProcessing).toHaveBeenCalledTimes(1);
    });

    it('should remove a stale completed job before re-enqueuing process-video', async () => {
      const video = makeVideo({
        id: 'vid-completed',
        status: VideoStatus.PROCESSING,
      });
      const emptyDrafts = makeSelectQb([]);
      const processingSelect = makeSelectQb([video]);
      const callOrder: string[] = [];
      const job = makeBullJob('completed');
      job.remove.mockImplementation(async () => {
        callOrder.push('remove');
        await Promise.resolve();
      });
      videoQueueService.enqueueVideoProcessing.mockImplementation(async () => {
        callOrder.push('enqueue');
        return Promise.resolve({} as Job<ProcessVideoJobData>);
      });

      videoRepository.createQueryBuilder
        .mockReturnValueOnce(emptyDrafts as never)
        .mockReturnValueOnce(processingSelect as never);
      videoProcessingQueue.getJob.mockResolvedValueOnce(
        job as unknown as Job<ProcessVideoJobData>,
      );

      const result = await service.reconcile();

      expect(result.processingReenqueued).toBe(1);
      expect(callOrder).toEqual(['remove', 'enqueue']);
    });

    it('should conditionally mark PROCESSING video as FAILED with sanitized reason when BullMQ job is failed', async () => {
      const video = makeVideo({
        id: 'vid-failed',
        status: VideoStatus.PROCESSING,
      });
      const emptyDrafts = makeSelectQb([]);
      const processingSelect = makeSelectQb([video]);
      const updateQb = makeUpdateQb(1);
      const job = makeBullJob(
        'failed',
        'ffprobe failed on http://minio:9000/videos/a/b.mp4?X-Amz-Signature=secret',
      );

      videoRepository.createQueryBuilder
        .mockReturnValueOnce(emptyDrafts as never)
        .mockReturnValueOnce(processingSelect as never)
        .mockReturnValueOnce(updateQb as never);
      videoProcessingQueue.getJob.mockResolvedValueOnce(
        job as unknown as Job<ProcessVideoJobData>,
      );

      const result = await service.reconcile();

      expect(result.processingMarkedFailed).toBe(1);
      expect(updateQb.set).toHaveBeenCalledWith({
        status: VideoStatus.FAILED,
        processing_error:
          'ffprobe failed on http://minio:9000/videos/a/b.mp4?[redacted]',
      });
      expect(updateQb.where).toHaveBeenCalledWith('id = :id', {
        id: 'vid-failed',
      });
      expect(updateQb.andWhere).toHaveBeenCalledWith('status = :status', {
        status: VideoStatus.PROCESSING,
      });
      expect(videoQueueService.enqueueVideoProcessing).not.toHaveBeenCalled();
    });

    it('should fall back to a non-empty sanitized reason when failedReason is empty and respect affected=0', async () => {
      const video = makeVideo({
        id: 'vid-failed-raced',
        status: VideoStatus.PROCESSING,
      });
      const emptyDrafts = makeSelectQb([]);
      const processingSelect = makeSelectQb([video]);
      const updateQb = makeUpdateQb(0);
      const job = makeBullJob('failed', '   ');

      videoRepository.createQueryBuilder
        .mockReturnValueOnce(emptyDrafts as never)
        .mockReturnValueOnce(processingSelect as never)
        .mockReturnValueOnce(updateQb as never);
      videoProcessingQueue.getJob.mockResolvedValueOnce(
        job as unknown as Job<ProcessVideoJobData>,
      );

      const result = await service.reconcile();

      expect(result.processingMarkedFailed).toBe(0);
      expect(updateQb.set).toHaveBeenCalledWith({
        status: VideoStatus.FAILED,
        processing_error:
          'Video processing failed before status update could be persisted',
      });
    });

    it('should isolate per-row errors and continue reconciling remaining PROCESSING rows', async () => {
      const video1 = makeVideo({
        id: 'vid-err',
        status: VideoStatus.PROCESSING,
      });
      const video2 = makeVideo({
        id: 'vid-ok',
        status: VideoStatus.PROCESSING,
      });
      const emptyDrafts = makeSelectQb([]);
      const processingSelect = makeSelectQb([video1, video2]);

      videoRepository.createQueryBuilder
        .mockReturnValueOnce(emptyDrafts as never)
        .mockReturnValueOnce(processingSelect as never);
      videoProcessingQueue.getJob
        .mockRejectedValueOnce(
          new Error(
            'Redis error on http://minio:9000/videos/a/b.mp4?X-Amz-Signature=secret',
          ),
        )
        .mockResolvedValueOnce(undefined);

      const result = await service.reconcile();

      expect(result.processingReenqueued).toBe(1);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          'Failed to reconcile stale PROCESSING video vid-err: Redis error on http://minio:9000/videos/a/b.mp4?[redacted]',
        ),
      );
      expect(videoQueueService.enqueueVideoProcessing).toHaveBeenCalledTimes(1);
      expect(videoQueueService.enqueueVideoProcessing).toHaveBeenCalledWith({
        videoId: 'vid-ok',
        channelId: video2.channel_id,
        storageKey: video2.storage_key,
        mimeType: video2.mime_type,
      });
    });
  });
});
