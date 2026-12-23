import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { type Job, UnrecoverableError } from 'bullmq';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import type { ProcessVideoJobData } from '../queue/queue.constants';
import { StorageService } from '../storage/storage.service';
import { Video } from '../videos/entities/video.entity';
import { VideoStatus } from '../videos/video-status.enum';
import {
  FfmpegService,
  PermanentMediaError,
  TransientMediaError,
} from './ffmpeg.service';
import { VideoProcessingProcessor } from './video-processing.processor';

const SAMPLE_VIDEO_ID = '11111111-1111-4111-8111-111111111111';
const SAMPLE_CHANNEL_ID = '22222222-2222-4222-8222-222222222222';
const SAMPLE_STORAGE_KEY = `${SAMPLE_CHANNEL_ID}/${SAMPLE_VIDEO_ID}/original.mp4`;
const SAMPLE_THUMB_KEY = `${SAMPLE_CHANNEL_ID}/${SAMPLE_VIDEO_ID}/thumbnail.jpg`;
const SAMPLE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

function makeVideo(overrides: Partial<Video> = {}): Video {
  return {
    id: SAMPLE_VIDEO_ID,
    channel_id: SAMPLE_CHANNEL_ID,
    short_code: 'AbCdEfGhIjK',
    title: 'Sample Video',
    original_filename: 'sample.mp4',
    mime_type: 'video/mp4',
    file_size: 2048,
    status: VideoStatus.PROCESSING,
    storage_key: SAMPLE_STORAGE_KEY,
    thumbnail_key: null,
    upload_id: null,
    duration_seconds: null,
    width: null,
    height: null,
    processing_error: null,
    created_at: new Date(),
    updated_at: new Date(),
    ...overrides,
  } as Video;
}

function makeJob(
  overrides: Partial<Job<ProcessVideoJobData>> = {},
): Job<ProcessVideoJobData> {
  return {
    id: SAMPLE_VIDEO_ID,
    name: 'process-video',
    data: {
      videoId: SAMPLE_VIDEO_ID,
      channelId: SAMPLE_CHANNEL_ID,
      storageKey: SAMPLE_STORAGE_KEY,
      mimeType: 'video/mp4',
    },
    attemptsMade: 0,
    opts: { attempts: 3 },
    ...overrides,
  } as Job<ProcessVideoJobData>;
}

describe('VideoProcessingProcessor', () => {
  let processor: VideoProcessingProcessor;
  let mockQueryBuilder: {
    update: jest.Mock;
    set: jest.Mock;
    where: jest.Mock;
    andWhere: jest.Mock;
    execute: jest.Mock;
  };
  let mockVideoRepository: {
    findOneBy: jest.Mock;
    createQueryBuilder: jest.Mock;
  };
  let mockStorageService: {
    headObject: jest.Mock;
    getInternalPresignedGetUrl: jest.Mock;
    putObject: jest.Mock;
  };
  let mockFfmpegService: {
    probeVideo: jest.Mock;
    generateThumbnail: jest.Mock;
  };

  beforeEach(async () => {
    mockQueryBuilder = {
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue({ affected: 1 }),
    };

    mockVideoRepository = {
      findOneBy: jest.fn(),
      createQueryBuilder: jest.fn().mockReturnValue(mockQueryBuilder),
    };

    mockStorageService = {
      headObject: jest.fn(),
      getInternalPresignedGetUrl: jest.fn(),
      putObject: jest.fn(),
    };

    mockFfmpegService = {
      probeVideo: jest.fn(),
      generateThumbnail: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        VideoProcessingProcessor,
        {
          provide: getRepositoryToken(Video),
          useValue: mockVideoRepository,
        },
        {
          provide: StorageService,
          useValue: mockStorageService,
        },
        {
          provide: FfmpegService,
          useValue: mockFfmpegService,
        },
        {
          provide: storageConfig.KEY,
          useValue: {
            internalEndpoint: 'http://minio:9000',
            publicEndpoint: 'http://minio:9000',
            accessKey: 'key',
            secretKey: 'secret',
            region: 'us-east-1',
            videosBucket: 'videos',
            thumbnailsBucket: 'thumbnails',
            presignTtlSeconds: 900,
            partSizeBytes: 10485760,
            streamChunkBytes: 2097152,
          },
        },
        {
          provide: queueConfig.KEY,
          useValue: {
            host: 'redis',
            port: 6379,
            workerConcurrency: 4,
            ffmpegTimeoutMs: 30000,
          },
        },
      ],
    }).compile();

    processor = module.get(VideoProcessingProcessor);
  });

  it('sets worker concurrency from queueConfig onApplicationBootstrap', () => {
    const fakeWorker = { concurrency: 1 };
    Object.defineProperty(processor, 'worker', {
      get: () => fakeWorker,
      configurable: true,
    });

    processor.onApplicationBootstrap();

    expect(fakeWorker.concurrency).toBe(4);
  });

  it('processes a valid video, uploads thumbnail, and marks READY', async () => {
    const video = makeVideo();
    mockVideoRepository.findOneBy.mockResolvedValue(video);
    mockStorageService.headObject.mockResolvedValue({ contentLength: 2048 });
    mockStorageService.getInternalPresignedGetUrl.mockResolvedValue({
      url: 'http://minio:9000/videos/signed-url',
      expiresIn: 900,
    });
    mockFfmpegService.probeVideo.mockResolvedValue({
      durationSeconds: 18.5,
      width: 1280,
      height: 720,
    });
    mockFfmpegService.generateThumbnail.mockResolvedValue(SAMPLE_JPEG);
    mockStorageService.putObject.mockResolvedValue({ etag: '"thumb-etag"' });

    await processor.process(makeJob());

    expect(mockStorageService.headObject).toHaveBeenCalledWith({
      bucket: 'videos',
      key: SAMPLE_STORAGE_KEY,
    });
    expect(mockStorageService.getInternalPresignedGetUrl).toHaveBeenCalledWith({
      bucket: 'videos',
      key: SAMPLE_STORAGE_KEY,
    });
    expect(mockFfmpegService.probeVideo).toHaveBeenCalledWith(
      'http://minio:9000/videos/signed-url',
    );
    expect(mockFfmpegService.generateThumbnail).toHaveBeenCalledWith(
      'http://minio:9000/videos/signed-url',
      18.5,
    );
    expect(mockStorageService.putObject).toHaveBeenCalledWith({
      bucket: 'thumbnails',
      key: SAMPLE_THUMB_KEY,
      body: SAMPLE_JPEG,
      contentType: 'image/jpeg',
      contentLength: SAMPLE_JPEG.length,
    });
    expect(mockQueryBuilder.set).toHaveBeenCalledWith({
      status: VideoStatus.READY,
      duration_seconds: 18.5,
      width: 1280,
      height: 720,
      thumbnail_key: SAMPLE_THUMB_KEY,
      processing_error: null,
    });
  });

  it('skips processing idempotently when video is missing or already READY', async () => {
    mockVideoRepository.findOneBy.mockResolvedValueOnce(null);
    await processor.process(makeJob());

    mockVideoRepository.findOneBy.mockResolvedValueOnce(
      makeVideo({
        status: VideoStatus.READY,
        duration_seconds: 10,
        width: 640,
        height: 360,
        thumbnail_key: SAMPLE_THUMB_KEY,
      }),
    );
    await processor.process(makeJob());

    expect(mockStorageService.headObject).not.toHaveBeenCalled();
    expect(mockFfmpegService.probeVideo).not.toHaveBeenCalled();
    expect(mockQueryBuilder.execute).not.toHaveBeenCalled();
  });

  it('marks FAILED immediately and throws UnrecoverableError on PermanentMediaError', async () => {
    mockVideoRepository.findOneBy.mockResolvedValue(makeVideo());
    mockStorageService.headObject.mockResolvedValue({ contentLength: 1024 });
    mockStorageService.getInternalPresignedGetUrl.mockResolvedValue({
      url: 'http://minio:9000/videos/corrupt',
      expiresIn: 900,
    });
    mockFfmpegService.probeVideo.mockRejectedValue(
      new PermanentMediaError('No valid video stream found in media file'),
    );

    await expect(processor.process(makeJob())).rejects.toThrow(
      UnrecoverableError,
    );

    expect(mockQueryBuilder.set).toHaveBeenCalledWith({
      status: VideoStatus.FAILED,
      processing_error: 'No valid video stream found in media file',
    });
  });

  it('marks FAILED immediately and throws UnrecoverableError when S3 object is missing (404)', async () => {
    mockVideoRepository.findOneBy.mockResolvedValue(makeVideo());
    mockStorageService.headObject.mockRejectedValue(
      Object.assign(new Error('Not Found'), {
        name: 'NotFound',
        $metadata: { httpStatusCode: 404 },
      }),
    );

    await expect(processor.process(makeJob())).rejects.toThrow(
      UnrecoverableError,
    );

    expect(mockQueryBuilder.set).toHaveBeenCalledWith({
      status: VideoStatus.FAILED,
      processing_error: 'Source video object not found in storage',
    });
    expect(mockFfmpegService.probeVideo).not.toHaveBeenCalled();
  });

  it('rethrows standard Error on transient failure without marking FAILED during process()', async () => {
    mockVideoRepository.findOneBy.mockResolvedValue(makeVideo());
    mockStorageService.headObject.mockResolvedValue({ contentLength: 1024 });
    mockStorageService.getInternalPresignedGetUrl.mockResolvedValue({
      url: 'http://minio:9000/videos/transient',
      expiresIn: 900,
    });
    const transientErr = new TransientMediaError('ffprobe timed out');
    mockFfmpegService.probeVideo.mockRejectedValue(transientErr);

    await expect(processor.process(makeJob())).rejects.toBe(transientErr);
    expect(mockQueryBuilder.execute).not.toHaveBeenCalled();
  });

  describe('onFailed', () => {
    it('does not mark FAILED while retry attempts remain', async () => {
      const job = makeJob({ attemptsMade: 2, opts: { attempts: 3 } });

      await processor.onFailed(job, new TransientMediaError('temporary 503'));

      expect(mockQueryBuilder.execute).not.toHaveBeenCalled();
    });

    it('persists FAILED status and processing_error once retries are exhausted', async () => {
      const job = makeJob({ attemptsMade: 3, opts: { attempts: 3 } });

      await processor.onFailed(
        job,
        new TransientMediaError(
          'http://minio:9000/videos/a.mp4?X-Amz-Signature=secret timed out',
        ),
      );

      expect(mockQueryBuilder.set).toHaveBeenCalledWith({
        status: VideoStatus.FAILED,
        processing_error: 'http://minio:9000/videos/a.mp4?[redacted] timed out',
      });
      expect(mockQueryBuilder.execute).toHaveBeenCalledTimes(1);
    });

    it('does not perform a duplicate DB write for UnrecoverableError', async () => {
      const job = makeJob({ attemptsMade: 1, opts: { attempts: 3 } });

      await processor.onFailed(job, new UnrecoverableError('Corrupt file'));

      expect(mockQueryBuilder.execute).not.toHaveBeenCalled();
    });

    it('handles undefined job gracefully without throwing', async () => {
      await expect(
        processor.onFailed(undefined, new Error('Orphan worker error')),
      ).resolves.toBeUndefined();
      expect(mockQueryBuilder.execute).not.toHaveBeenCalled();
    });
  });
});
