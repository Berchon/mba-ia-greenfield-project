import { Readable } from 'node:stream';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { QueryFailedError, UpdateQueryBuilder } from 'typeorm';
import { ChannelsService } from '../channels/channels.service';
import { Channel } from '../channels/entities/channel.entity';
import storageConfig from '../config/storage.config';
import { VideoQueueService } from '../queue/video-queue.service';
import { StorageService } from '../storage/storage.service';
import { Video } from './entities/video.entity';
import {
  ChannelNotFoundException,
  InvalidUploadPartNumberException,
  InvalidVideoStatusException,
  RangeNotSatisfiableException,
  ShortCodeGenerationFailedException,
  ThumbnailNotFoundException,
  UploadCompletionFailedException,
  VideoAccessDeniedException,
  VideoNotFoundException,
  VideoNotReadyException,
} from './exceptions/video.exceptions';
import { VideoStatus } from './video-status.enum';
import {
  MAX_MULTIPART_PARTS,
  MAX_VIDEO_FILE_SIZE_BYTES,
  MIN_S3_MULTIPART_PART_SIZE_BYTES,
  SHORT_CODE_MAX_RETRIES,
} from './videos.constants';
import { VideosService } from './videos.service';

interface MockVideoRepository {
  create: jest.Mock<Video, [Partial<Video>]>;
  save: jest.Mock<Promise<Video>, [Video]>;
  findOneBy: jest.Mock<Promise<Video | null>, [Partial<Video>]>;
  delete: jest.Mock<Promise<{ affected: number }>, [Partial<Video>]>;
  createQueryBuilder: jest.Mock<UpdateQueryBuilder<Video>, []>;
}

interface MockChannelsService {
  findByUserId: jest.Mock<Promise<Channel | null>, [string]>;
}

interface MockStorageService {
  createMultipartUpload: jest.Mock;
  getPresignedUploadPartUrl: jest.Mock;
  listParts: jest.Mock;
  completeMultipartUpload: jest.Mock;
  abortMultipartUpload: jest.Mock;
  headObject: jest.Mock;
  getObjectStream: jest.Mock;
  deleteObject: jest.Mock;
}

interface MockVideoQueueService {
  enqueueVideoProcessing: jest.Mock;
}

const mockStorageConfig = {
  internalEndpoint: 'http://minio:9000',
  publicEndpoint: 'http://minio:9000',
  accessKey: 'minioadmin',
  secretKey: 'minioadmin',
  region: 'us-east-1',
  videosBucket: 'videos',
  thumbnailsBucket: 'thumbnails',
  presignTtlSeconds: 900,
  partSizeBytes: 10_485_760,
  streamChunkBytes: 2_097_152,
};

function makeChannel(overrides: Partial<Channel> = {}): Channel {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    user_id: '22222222-2222-4222-8222-222222222222',
    name: 'owner',
    nickname: 'owner',
    description: null,
    created_at: new Date('2026-01-01T00:00:00.000Z'),
    updated_at: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  } as Channel;
}

function makeVideo(overrides: Partial<Video> = {}): Video {
  return {
    id: '33333333-3333-4333-8333-333333333333',
    channel_id: '11111111-1111-4111-8111-111111111111',
    short_code: 'AbCdEfGhIjK',
    title: 'Demo Video',
    original_filename: 'demo.mp4',
    mime_type: 'video/mp4',
    file_size: 1048576,
    status: VideoStatus.DRAFT,
    storage_key:
      '11111111-1111-4111-8111-111111111111/33333333-3333-4333-8333-333333333333/original.mp4',
    thumbnail_key: null,
    upload_id: 'upload-123',
    duration_seconds: null,
    width: null,
    height: null,
    processing_error: null,
    created_at: new Date('2026-01-01T10:00:00.000Z'),
    updated_at: new Date('2026-01-01T10:05:00.000Z'),
    ...overrides,
  } as Video;
}

function makeShortCodeUniqueError(): QueryFailedError {
  const driverError = Object.assign(new Error('duplicate key value'), {
    code: '23505',
    detail: 'Key (short_code)=(AbCdEfGhIjK) already exists.',
  });
  return new QueryFailedError('INSERT INTO videos', [], driverError);
}

describe('VideosService', () => {
  let service: VideosService;
  let videoRepository: MockVideoRepository;
  let channelsService: MockChannelsService;
  let storageService: MockStorageService;
  let videoQueueService: MockVideoQueueService;

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      providers: [
        VideosService,
        {
          provide: getRepositoryToken(Video),
          useValue: {
            create: jest.fn((input: Partial<Video>) => input as Video),
            save: jest.fn((entity: Video) => Promise.resolve(entity)),
            findOneBy: jest.fn(),
            delete: jest.fn().mockResolvedValue({ affected: 1 }),
            createQueryBuilder: jest.fn(),
          },
        },
        {
          provide: ChannelsService,
          useValue: {
            findByUserId: jest.fn(),
          },
        },
        {
          provide: StorageService,
          useValue: {
            createMultipartUpload: jest.fn(),
            getPresignedUploadPartUrl: jest.fn(),
            listParts: jest.fn(),
            completeMultipartUpload: jest.fn(),
            abortMultipartUpload: jest.fn().mockResolvedValue(undefined),
            headObject: jest.fn(),
            getObjectStream: jest.fn(),
            deleteObject: jest.fn().mockResolvedValue(undefined),
          },
        },
        {
          provide: VideoQueueService,
          useValue: {
            enqueueVideoProcessing: jest.fn().mockResolvedValue({}),
          },
        },
        {
          provide: storageConfig.KEY,
          useValue: mockStorageConfig,
        },
      ],
    }).compile();

    service = module.get(VideosService);
    videoRepository = module.get(getRepositoryToken(Video));
    channelsService = module.get(ChannelsService);
    storageService = module.get(StorageService);
    videoQueueService = module.get(VideoQueueService);
  });

  describe('initiateUpload', () => {
    it('throws ChannelNotFoundException when user has no channel', async () => {
      channelsService.findByUserId.mockResolvedValue(null);

      await expect(
        service.initiateUpload('user-no-channel', {
          fileName: 'demo.mp4',
          mimeType: 'video/mp4',
          fileSize: 1024,
        }),
      ).rejects.toThrow(ChannelNotFoundException);

      expect(storageService.createMultipartUpload).not.toHaveBeenCalled();
    });

    it('creates multipart upload and persists DRAFT video with explicit title', async () => {
      const channel = makeChannel();
      channelsService.findByUserId.mockResolvedValue(channel);
      storageService.createMultipartUpload.mockResolvedValue({
        uploadId: 's3-upload-id',
      });

      const result = await service.initiateUpload(channel.user_id, {
        fileName: 'demo.mp4',
        mimeType: 'video/mp4',
        fileSize: 1048576,
        title: 'Demo Video',
      });

      expect(result.videoId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );
      expect(result.shortCode).toMatch(/^[A-Za-z0-9_-]{11}$/);
      expect(result.status).toBe(VideoStatus.DRAFT);
      expect(result.uploadId).toBe('s3-upload-id');
      expect(result.storageKey).toBe(
        `${channel.id}/${result.videoId}/original.mp4`,
      );
      expect(result.partSizeBytes).toBe(mockStorageConfig.partSizeBytes);
      expect(result.maxParts).toBe(MAX_MULTIPART_PARTS);

      expect(storageService.createMultipartUpload).toHaveBeenCalledWith({
        bucket: 'videos',
        key: result.storageKey,
        contentType: 'video/mp4',
      });
      expect(videoRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          id: result.videoId,
          channel_id: channel.id,
          title: 'Demo Video',
          original_filename: 'demo.mp4',
          mime_type: 'video/mp4',
          file_size: 1048576,
          status: VideoStatus.DRAFT,
          storage_key: result.storageKey,
          upload_id: 's3-upload-id',
        }),
      );
    });

    it('derives default title and sanitized extension when title is omitted and fileName has path separators', async () => {
      const channel = makeChannel();
      channelsService.findByUserId.mockResolvedValue(channel);
      storageService.createMultipartUpload.mockResolvedValue({
        uploadId: 's3-upload-id',
      });

      const result = await service.initiateUpload(channel.user_id, {
        fileName: '../../folder\\My Vacation.MOV',
        mimeType: 'video/quicktime',
        fileSize: 2048,
      });

      expect(result.storageKey).toMatch(/\/original\.mov$/);
      expect(videoRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'My Vacation',
          original_filename: '../../folder\\My Vacation.MOV',
        }),
      );
    });

    it('falls back to MIME default extension when fileName has unknown extension', async () => {
      const channel = makeChannel();
      channelsService.findByUserId.mockResolvedValue(channel);
      storageService.createMultipartUpload.mockResolvedValue({
        uploadId: 's3-upload-id',
      });

      const result = await service.initiateUpload(channel.user_id, {
        fileName: 'raw-stream.bin',
        mimeType: 'video/webm',
        fileSize: 4096,
      });

      expect(result.storageKey).toMatch(/\/original\.webm$/);
    });

    it('retries short_code generation on PostgreSQL 23505 collision and succeeds', async () => {
      const channel = makeChannel();
      channelsService.findByUserId.mockResolvedValue(channel);
      storageService.createMultipartUpload.mockResolvedValue({
        uploadId: 's3-upload-id',
      });
      videoRepository.save
        .mockRejectedValueOnce(makeShortCodeUniqueError())
        .mockRejectedValueOnce(makeShortCodeUniqueError())
        .mockImplementationOnce((entity: Video) => Promise.resolve(entity));

      const result = await service.initiateUpload(channel.user_id, {
        fileName: 'demo.mp4',
        mimeType: 'video/mp4',
        fileSize: 1024,
      });

      expect(videoRepository.save).toHaveBeenCalledTimes(3);
      expect(storageService.abortMultipartUpload).not.toHaveBeenCalled();
      expect(result.status).toBe(VideoStatus.DRAFT);
    });

    it('throws ShortCodeGenerationFailedException and aborts orphan upload after exhausting retries', async () => {
      const channel = makeChannel();
      channelsService.findByUserId.mockResolvedValue(channel);
      storageService.createMultipartUpload.mockResolvedValue({
        uploadId: 'orphan-upload-id',
      });
      videoRepository.save.mockRejectedValue(makeShortCodeUniqueError());

      await expect(
        service.initiateUpload(channel.user_id, {
          fileName: 'demo.mp4',
          mimeType: 'video/mp4',
          fileSize: 1024,
        }),
      ).rejects.toThrow(ShortCodeGenerationFailedException);

      expect(videoRepository.save).toHaveBeenCalledTimes(
        SHORT_CODE_MAX_RETRIES,
      );
      expect(storageService.abortMultipartUpload).toHaveBeenCalledWith({
        bucket: 'videos',
        key: expect.stringMatching(/\/original\.mp4$/) as unknown as string,
        uploadId: 'orphan-upload-id',
      });
    });

    it('aborts orphan multipart upload and rethrows unexpected database errors immediately', async () => {
      const channel = makeChannel();
      channelsService.findByUserId.mockResolvedValue(channel);
      storageService.createMultipartUpload.mockResolvedValue({
        uploadId: 'orphan-upload-id',
      });
      videoRepository.save.mockRejectedValue(new Error('DB connection lost'));

      await expect(
        service.initiateUpload(channel.user_id, {
          fileName: 'demo.mp4',
          mimeType: 'video/mp4',
          fileSize: 1024,
        }),
      ).rejects.toThrow('DB connection lost');

      expect(videoRepository.save).toHaveBeenCalledTimes(1);
      expect(storageService.abortMultipartUpload).toHaveBeenCalledTimes(1);
    });
  });

  describe('presignUploadPart', () => {
    it('throws VideoNotFoundException when video does not exist', async () => {
      videoRepository.findOneBy.mockResolvedValue(null);

      await expect(
        service.presignUploadPart('missing-id', 'user-1', { partNumber: 1 }),
      ).rejects.toThrow(VideoNotFoundException);
    });

    it('throws VideoAccessDeniedException when user does not own the video channel', async () => {
      videoRepository.findOneBy.mockResolvedValue(makeVideo());
      channelsService.findByUserId.mockResolvedValue(
        makeChannel({ id: '99999999-9999-4999-8999-999999999999' }),
      );

      await expect(
        service.presignUploadPart(makeVideo().id, 'other-user', {
          partNumber: 1,
        }),
      ).rejects.toThrow(VideoAccessDeniedException);
    });

    it('throws InvalidVideoStatusException when video is not DRAFT', async () => {
      const channel = makeChannel();
      videoRepository.findOneBy.mockResolvedValue(
        makeVideo({ status: VideoStatus.PROCESSING, upload_id: null }),
      );
      channelsService.findByUserId.mockResolvedValue(channel);

      await expect(
        service.presignUploadPart(makeVideo().id, channel.user_id, {
          partNumber: 1,
        }),
      ).rejects.toThrow(InvalidVideoStatusException);
    });

    it('maps NoSuchUpload from storage to InvalidVideoStatusException', async () => {
      const channel = makeChannel();
      const video = makeVideo();
      videoRepository.findOneBy.mockResolvedValue(video);
      channelsService.findByUserId.mockResolvedValue(channel);
      const noSuchUpload = Object.assign(new Error('NoSuchUpload'), {
        name: 'NoSuchUpload',
      });
      storageService.getPresignedUploadPartUrl.mockRejectedValue(noSuchUpload);

      await expect(
        service.presignUploadPart(video.id, channel.user_id, {
          partNumber: 1,
        }),
      ).rejects.toThrow(InvalidVideoStatusException);
    });

    it('returns presigned upload part URL for owner DRAFT video', async () => {
      const channel = makeChannel();
      const video = makeVideo();
      videoRepository.findOneBy.mockResolvedValue(video);
      channelsService.findByUserId.mockResolvedValue(channel);
      storageService.getPresignedUploadPartUrl.mockResolvedValue({
        url: 'http://minio:9000/videos/signed-part-1',
        expiresIn: 900,
      });

      const result = await service.presignUploadPart(
        video.id,
        channel.user_id,
        { partNumber: 1 },
      );

      expect(result).toEqual({
        partNumber: 1,
        url: 'http://minio:9000/videos/signed-part-1',
        expiresIn: 900,
      });
      expect(storageService.getPresignedUploadPartUrl).toHaveBeenCalledWith({
        bucket: 'videos',
        key: video.storage_key,
        uploadId: video.upload_id,
        partNumber: 1,
      });
    });

    it('rejects partNumber exceeding ceiling derived from declared fileSize', async () => {
      const channel = makeChannel();
      const smallVideo = makeVideo({ file_size: 1024 });
      videoRepository.findOneBy.mockResolvedValueOnce(smallVideo);
      channelsService.findByUserId.mockResolvedValueOnce(channel);

      await expect(
        service.presignUploadPart(smallVideo.id, channel.user_id, {
          partNumber: 2,
        }),
      ).rejects.toThrow(InvalidUploadPartNumberException);
      expect(storageService.getPresignedUploadPartUrl).not.toHaveBeenCalled();

      const maxFileVideo = makeVideo({ file_size: MAX_VIDEO_FILE_SIZE_BYTES });
      const expectedMaxParts = Math.ceil(
        MAX_VIDEO_FILE_SIZE_BYTES / MIN_S3_MULTIPART_PART_SIZE_BYTES,
      );
      videoRepository.findOneBy
        .mockResolvedValueOnce(maxFileVideo)
        .mockResolvedValueOnce(maxFileVideo);
      channelsService.findByUserId
        .mockResolvedValueOnce(channel)
        .mockResolvedValueOnce(channel);
      storageService.getPresignedUploadPartUrl.mockResolvedValueOnce({
        url: 'http://minio:9000/videos/signed-part-2048',
        expiresIn: 900,
      });

      const boundary = await service.presignUploadPart(
        maxFileVideo.id,
        channel.user_id,
        { partNumber: expectedMaxParts },
      );
      expect(boundary.partNumber).toBe(expectedMaxParts);

      await expect(
        service.presignUploadPart(maxFileVideo.id, channel.user_id, {
          partNumber: expectedMaxParts + 1,
        }),
      ).rejects.toThrow(InvalidUploadPartNumberException);
    });
  });

  describe('listUploadParts', () => {
    it('throws VideoAccessDeniedException for non-owner', async () => {
      videoRepository.findOneBy.mockResolvedValue(makeVideo());
      channelsService.findByUserId.mockResolvedValue(null);

      await expect(
        service.listUploadParts(makeVideo().id, 'other-user'),
      ).rejects.toThrow(VideoAccessDeniedException);
    });

    it('throws InvalidVideoStatusException when video is not DRAFT or lacks upload_id', async () => {
      const channel = makeChannel();
      videoRepository.findOneBy.mockResolvedValue(
        makeVideo({ status: VideoStatus.DRAFT, upload_id: null }),
      );
      channelsService.findByUserId.mockResolvedValue(channel);

      await expect(
        service.listUploadParts(makeVideo().id, channel.user_id),
      ).rejects.toThrow(InvalidVideoStatusException);
    });

    it('maps NoSuchUpload from storage to InvalidVideoStatusException', async () => {
      const channel = makeChannel();
      const video = makeVideo();
      videoRepository.findOneBy.mockResolvedValue(video);
      channelsService.findByUserId.mockResolvedValue(channel);
      const noSuchUpload = Object.assign(new Error('NoSuchUpload'), {
        name: 'NoSuchUpload',
      });
      storageService.listParts.mockRejectedValue(noSuchUpload);

      await expect(
        service.listUploadParts(video.id, channel.user_id),
      ).rejects.toThrow(InvalidVideoStatusException);
    });

    it('delegates to StorageService.listParts and returns resumable part list', async () => {
      const channel = makeChannel();
      const video = makeVideo();
      videoRepository.findOneBy.mockResolvedValue(video);
      channelsService.findByUserId.mockResolvedValue(channel);
      storageService.listParts.mockResolvedValue([
        { partNumber: 1, etag: '"etag1"', size: 5242880 },
      ]);

      const result = await service.listUploadParts(video.id, channel.user_id);

      expect(result).toEqual({
        videoId: video.id,
        uploadId: video.upload_id,
        parts: [{ partNumber: 1, etag: '"etag1"', size: 5242880 }],
      });
      expect(storageService.listParts).toHaveBeenCalledWith({
        bucket: 'videos',
        key: video.storage_key,
        uploadId: video.upload_id,
      });
    });
  });

  describe('completeUpload', () => {
    function makeUpdateQb(affected: number) {
      const qb = {
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue({ affected }),
      };
      videoRepository.createQueryBuilder.mockReturnValue(
        qb as unknown as UpdateQueryBuilder<Video>,
      );
      return qb;
    }

    it('re-enqueues job idempotently without storage calls when already PROCESSING', async () => {
      const channel = makeChannel();
      const video = makeVideo({
        status: VideoStatus.PROCESSING,
        upload_id: null,
      });
      videoRepository.findOneBy.mockResolvedValue(video);
      channelsService.findByUserId.mockResolvedValue(channel);

      const result = await service.completeUpload(video.id, channel.user_id, {
        parts: [{ partNumber: 1, etag: '"etag1"' }],
      });

      expect(result).toEqual({
        id: video.id,
        shortCode: video.short_code,
        status: VideoStatus.PROCESSING,
      });
      expect(storageService.completeMultipartUpload).not.toHaveBeenCalled();
      expect(videoQueueService.enqueueVideoProcessing).toHaveBeenCalledTimes(1);
      expect(videoQueueService.enqueueVideoProcessing).toHaveBeenCalledWith({
        videoId: video.id,
        channelId: video.channel_id,
        storageKey: video.storage_key,
        mimeType: video.mime_type,
      });
    });

    it('recovers from transient enqueue failure on first complete when replayed in PROCESSING', async () => {
      const channel = makeChannel();
      const draftVideo = makeVideo();
      const processingVideo = makeVideo({
        status: VideoStatus.PROCESSING,
        upload_id: null,
      });
      videoRepository.findOneBy
        .mockResolvedValueOnce(draftVideo)
        .mockResolvedValueOnce(processingVideo);
      channelsService.findByUserId.mockResolvedValue(channel);
      storageService.completeMultipartUpload.mockResolvedValue({});
      storageService.headObject.mockResolvedValue({ contentLength: 2048 });
      makeUpdateQb(1);
      videoQueueService.enqueueVideoProcessing
        .mockRejectedValueOnce(new Error('Redis temporarily unavailable'))
        .mockResolvedValueOnce({});

      await expect(
        service.completeUpload(draftVideo.id, channel.user_id, {
          parts: [{ partNumber: 1, etag: '"etag1"' }],
        }),
      ).rejects.toThrow('Redis temporarily unavailable');

      const replay = await service.completeUpload(
        draftVideo.id,
        channel.user_id,
        {
          parts: [{ partNumber: 1, etag: '"etag1"' }],
        },
      );

      expect(replay).toEqual({
        id: processingVideo.id,
        shortCode: processingVideo.short_code,
        status: VideoStatus.PROCESSING,
      });
      expect(storageService.completeMultipartUpload).toHaveBeenCalledTimes(1);
      expect(videoQueueService.enqueueVideoProcessing).toHaveBeenCalledTimes(2);
      expect(videoQueueService.enqueueVideoProcessing).toHaveBeenLastCalledWith(
        {
          videoId: processingVideo.id,
          channelId: processingVideo.channel_id,
          storageKey: processingVideo.storage_key,
          mimeType: processingVideo.mime_type,
        },
      );
    });

    it('returns idempotently without storage or queue calls when already READY', async () => {
      const channel = makeChannel();
      const video = makeVideo({ status: VideoStatus.READY, upload_id: null });
      videoRepository.findOneBy.mockResolvedValue(video);
      channelsService.findByUserId.mockResolvedValue(channel);

      const result = await service.completeUpload(video.id, channel.user_id, {
        parts: [{ partNumber: 1, etag: '"etag1"' }],
      });

      expect(result).toEqual({
        id: video.id,
        shortCode: video.short_code,
        status: VideoStatus.READY,
      });
      expect(storageService.completeMultipartUpload).not.toHaveBeenCalled();
      expect(videoQueueService.enqueueVideoProcessing).not.toHaveBeenCalled();
    });

    it('throws InvalidVideoStatusException when video is FAILED', async () => {
      const channel = makeChannel();
      videoRepository.findOneBy.mockResolvedValue(
        makeVideo({ status: VideoStatus.FAILED, upload_id: null }),
      );
      channelsService.findByUserId.mockResolvedValue(channel);

      await expect(
        service.completeUpload(makeVideo().id, channel.user_id, {
          parts: [{ partNumber: 1, etag: '"etag1"' }],
        }),
      ).rejects.toThrow(InvalidVideoStatusException);
    });

    it('completes multipart upload, verifies size, updates DB atomically, and enqueues job', async () => {
      const channel = makeChannel();
      const video = makeVideo();
      videoRepository.findOneBy.mockResolvedValue(video);
      channelsService.findByUserId.mockResolvedValue(channel);
      storageService.completeMultipartUpload.mockResolvedValue({});
      storageService.headObject.mockResolvedValue({ contentLength: 2048 });
      const qb = makeUpdateQb(1);

      const result = await service.completeUpload(video.id, channel.user_id, {
        parts: [{ partNumber: 1, etag: '"etag1"' }],
      });

      expect(result).toEqual({
        id: video.id,
        shortCode: video.short_code,
        status: VideoStatus.PROCESSING,
      });
      expect(qb.set).toHaveBeenCalledWith({
        status: VideoStatus.PROCESSING,
        upload_id: null,
        file_size: 2048,
      });
      expect(videoQueueService.enqueueVideoProcessing).toHaveBeenCalledWith({
        videoId: video.id,
        channelId: video.channel_id,
        storageKey: video.storage_key,
        mimeType: video.mime_type,
      });
    });

    it('throws UploadCompletionFailedException when storage rejects completion with client error (InvalidPart) and video stays DRAFT', async () => {
      const channel = makeChannel();
      const video = makeVideo();
      videoRepository.findOneBy
        .mockResolvedValueOnce(video)
        .mockResolvedValueOnce(video);
      channelsService.findByUserId.mockResolvedValue(channel);
      const invalidPartError = Object.assign(new Error('InvalidPart'), {
        name: 'InvalidPart',
        $metadata: { httpStatusCode: 400 },
      });
      storageService.completeMultipartUpload.mockRejectedValue(
        invalidPartError,
      );

      await expect(
        service.completeUpload(video.id, channel.user_id, {
          parts: [{ partNumber: 1, etag: '"bad"' }],
        }),
      ).rejects.toThrow(UploadCompletionFailedException);
      expect(videoQueueService.enqueueVideoProcessing).not.toHaveBeenCalled();
    });

    it.each([
      [
        '5xx storage outage',
        Object.assign(new Error('ServiceUnavailable'), {
          name: 'ServiceUnavailable',
          $metadata: { httpStatusCode: 503 },
        }),
      ],
      [
        '403 credentials/policy error',
        Object.assign(new Error('AccessDenied'), {
          name: 'AccessDenied',
          $metadata: { httpStatusCode: 403 },
        }),
      ],
      [
        '408 request timeout',
        Object.assign(new Error('RequestTimeout'), {
          name: 'RequestTimeout',
          $metadata: { httpStatusCode: 408 },
        }),
      ],
      [
        '400 AWS S3 RequestTimeout error code',
        Object.assign(new Error('RequestTimeout'), {
          Code: 'RequestTimeout',
          $metadata: { httpStatusCode: 400 },
        }),
      ],
      [
        '429 rate-limited throttling error',
        Object.assign(new Error('TooManyRequests'), {
          name: 'TooManyRequests',
          $metadata: { httpStatusCode: 429 },
        }),
      ],
      [
        '404 NoSuchBucket misconfiguration',
        Object.assign(new Error('NoSuchBucket'), {
          name: 'NoSuchBucket',
          $metadata: { httpStatusCode: 404 },
        }),
      ],
      ['network error', new Error('connect ECONNREFUSED')],
    ])(
      'rethrows non-client storage errors (%s) without mapping to UploadCompletionFailedException',
      async (_label, storageError) => {
        const channel = makeChannel();
        const video = makeVideo();
        videoRepository.findOneBy
          .mockResolvedValueOnce(video)
          .mockResolvedValueOnce(video);
        channelsService.findByUserId.mockResolvedValue(channel);
        storageService.completeMultipartUpload.mockRejectedValue(storageError);

        await expect(
          service.completeUpload(video.id, channel.user_id, {
            parts: [{ partNumber: 1, etag: '"etag1"' }],
          }),
        ).rejects.toBe(storageError);
        expect(videoQueueService.enqueueVideoProcessing).not.toHaveBeenCalled();
      },
    );

    it('rethrows headObject errors after successful multipart completion', async () => {
      const channel = makeChannel();
      const video = makeVideo();
      const headError = Object.assign(new Error('InternalError'), {
        name: 'InternalError',
        $metadata: { httpStatusCode: 500 },
      });
      videoRepository.findOneBy.mockResolvedValue(video);
      channelsService.findByUserId.mockResolvedValue(channel);
      storageService.completeMultipartUpload.mockResolvedValue({});
      storageService.headObject.mockRejectedValue(headError);

      await expect(
        service.completeUpload(video.id, channel.user_id, {
          parts: [{ partNumber: 1, etag: '"etag1"' }],
        }),
      ).rejects.toBe(headError);
      expect(videoQueueService.enqueueVideoProcessing).not.toHaveBeenCalled();
    });

    it('recovers when completeMultipartUpload hits NoSuchUpload while DB is still DRAFT and assembled object exists', async () => {
      const channel = makeChannel();
      const draftVideo = makeVideo();
      videoRepository.findOneBy
        .mockResolvedValueOnce(draftVideo)
        .mockResolvedValueOnce(draftVideo);
      channelsService.findByUserId.mockResolvedValue(channel);
      const noSuchUpload = Object.assign(new Error('NoSuchUpload'), {
        name: 'NoSuchUpload',
        $metadata: { httpStatusCode: 404 },
      });
      storageService.completeMultipartUpload.mockRejectedValue(noSuchUpload);
      storageService.headObject.mockResolvedValue({ contentLength: 4096 });
      const qb = makeUpdateQb(1);

      const result = await service.completeUpload(
        draftVideo.id,
        channel.user_id,
        {
          parts: [{ partNumber: 1, etag: '"etag1"' }],
        },
      );

      expect(result).toEqual({
        id: draftVideo.id,
        shortCode: draftVideo.short_code,
        status: VideoStatus.PROCESSING,
      });
      expect(storageService.headObject).toHaveBeenCalledTimes(1);
      expect(qb.set).toHaveBeenCalledWith({
        status: VideoStatus.PROCESSING,
        upload_id: null,
        file_size: 4096,
      });
      expect(videoQueueService.enqueueVideoProcessing).toHaveBeenCalledTimes(1);
      expect(videoQueueService.enqueueVideoProcessing).toHaveBeenCalledWith({
        videoId: draftVideo.id,
        channelId: draftVideo.channel_id,
        storageKey: draftVideo.storage_key,
        mimeType: draftVideo.mime_type,
      });
    });

    it('throws UploadCompletionFailedException when NoSuchUpload occurs and assembled object is not found (404)', async () => {
      const channel = makeChannel();
      const draftVideo = makeVideo();
      videoRepository.findOneBy
        .mockResolvedValueOnce(draftVideo)
        .mockResolvedValueOnce(draftVideo);
      channelsService.findByUserId.mockResolvedValue(channel);
      const noSuchUpload = Object.assign(new Error('NoSuchUpload'), {
        name: 'NoSuchUpload',
        $metadata: { httpStatusCode: 404 },
      });
      const notFound = Object.assign(new Error('NotFound'), {
        name: 'NotFound',
        $metadata: { httpStatusCode: 404 },
      });
      storageService.completeMultipartUpload.mockRejectedValue(noSuchUpload);
      storageService.headObject.mockRejectedValue(notFound);

      await expect(
        service.completeUpload(draftVideo.id, channel.user_id, {
          parts: [{ partNumber: 1, etag: '"etag1"' }],
        }),
      ).rejects.toThrow(UploadCompletionFailedException);
      expect(videoQueueService.enqueueVideoProcessing).not.toHaveBeenCalled();
    });

    it('returns idempotently when concurrent request already completed upload before storage call', async () => {
      const channel = makeChannel();
      const draftVideo = makeVideo();
      const processingVideo = makeVideo({
        status: VideoStatus.PROCESSING,
        upload_id: null,
      });
      videoRepository.findOneBy
        .mockResolvedValueOnce(draftVideo)
        .mockResolvedValueOnce(processingVideo);
      channelsService.findByUserId.mockResolvedValue(channel);
      storageService.completeMultipartUpload.mockRejectedValue(
        new Error('NoSuchUpload'),
      );

      const result = await service.completeUpload(
        draftVideo.id,
        channel.user_id,
        {
          parts: [{ partNumber: 1, etag: '"etag1"' }],
        },
      );

      expect(result).toEqual({
        id: processingVideo.id,
        shortCode: processingVideo.short_code,
        status: VideoStatus.PROCESSING,
      });
      expect(videoQueueService.enqueueVideoProcessing).toHaveBeenCalledTimes(1);
      expect(videoQueueService.enqueueVideoProcessing).toHaveBeenCalledWith({
        videoId: processingVideo.id,
        channelId: processingVideo.channel_id,
        storageKey: processingVideo.storage_key,
        mimeType: processingVideo.mime_type,
      });
    });

    it('deletes assembled object, marks video FAILED, and throws UploadCompletionFailedException when size exceeds 10 GiB', async () => {
      const channel = makeChannel();
      const video = makeVideo();
      videoRepository.findOneBy.mockResolvedValue(video);
      channelsService.findByUserId.mockResolvedValue(channel);
      storageService.completeMultipartUpload.mockResolvedValue({});
      storageService.headObject.mockResolvedValue({
        contentLength: MAX_VIDEO_FILE_SIZE_BYTES + 1,
      });
      const qb = makeUpdateQb(1);

      await expect(
        service.completeUpload(video.id, channel.user_id, {
          parts: [{ partNumber: 1, etag: '"etag1"' }],
        }),
      ).rejects.toThrow(UploadCompletionFailedException);

      expect(storageService.deleteObject).toHaveBeenCalledWith({
        bucket: 'videos',
        key: video.storage_key,
      });
      const setPayload = (
        qb.set.mock.calls as Array<
          [
            {
              status?: VideoStatus;
              upload_id?: string | null;
              processing_error?: string;
            },
          ]
        >
      )[0]?.[0];
      expect(setPayload?.status).toBe(VideoStatus.FAILED);
      expect(setPayload?.upload_id).toBeNull();
      expect(setPayload?.processing_error).toContain('outside allowed bounds');
      expect(qb.execute).toHaveBeenCalledTimes(1);
      expect(videoQueueService.enqueueVideoProcessing).not.toHaveBeenCalled();
    });

    it('returns idempotently if atomic DB update affects 0 rows because another request transitioned to PROCESSING', async () => {
      const channel = makeChannel();
      const draftVideo = makeVideo();
      const processingVideo = makeVideo({
        status: VideoStatus.PROCESSING,
        upload_id: null,
      });
      videoRepository.findOneBy
        .mockResolvedValueOnce(draftVideo)
        .mockResolvedValueOnce(processingVideo);
      channelsService.findByUserId.mockResolvedValue(channel);
      storageService.completeMultipartUpload.mockResolvedValue({});
      storageService.headObject.mockResolvedValue({ contentLength: 1024 });
      makeUpdateQb(0);

      const result = await service.completeUpload(
        draftVideo.id,
        channel.user_id,
        {
          parts: [{ partNumber: 1, etag: '"etag1"' }],
        },
      );

      expect(result.status).toBe(VideoStatus.PROCESSING);
      expect(videoQueueService.enqueueVideoProcessing).toHaveBeenCalledTimes(1);
      expect(videoQueueService.enqueueVideoProcessing).toHaveBeenCalledWith({
        videoId: processingVideo.id,
        channelId: processingVideo.channel_id,
        storageKey: processingVideo.storage_key,
        mimeType: processingVideo.mime_type,
      });
    });
  });

  describe('abortUpload', () => {
    it('throws InvalidVideoStatusException when video is not DRAFT', async () => {
      const channel = makeChannel();
      videoRepository.findOneBy.mockResolvedValue(
        makeVideo({ status: VideoStatus.PROCESSING, upload_id: null }),
      );
      channelsService.findByUserId.mockResolvedValue(channel);

      await expect(
        service.abortUpload(makeVideo().id, channel.user_id),
      ).rejects.toThrow(InvalidVideoStatusException);
    });

    it('aborts S3 multipart upload and deletes DRAFT video row', async () => {
      const channel = makeChannel();
      const video = makeVideo();
      videoRepository.findOneBy.mockResolvedValue(video);
      channelsService.findByUserId.mockResolvedValue(channel);

      await service.abortUpload(video.id, channel.user_id);

      expect(storageService.abortMultipartUpload).toHaveBeenCalledWith({
        bucket: 'videos',
        key: video.storage_key,
        uploadId: video.upload_id,
      });
      expect(videoRepository.delete).toHaveBeenCalledWith({
        id: video.id,
        status: VideoStatus.DRAFT,
      });
    });

    it('attempts best-effort deleteObject and deletes DRAFT row when S3 multipart upload returns NoSuchUpload', async () => {
      const channel = makeChannel();
      const video = makeVideo();
      videoRepository.findOneBy.mockResolvedValue(video);
      channelsService.findByUserId.mockResolvedValue(channel);
      const noSuchUpload = Object.assign(new Error('NoSuchUpload'), {
        name: 'NoSuchUpload',
      });
      storageService.abortMultipartUpload.mockRejectedValue(noSuchUpload);

      await service.abortUpload(video.id, channel.user_id);

      expect(videoRepository.delete).toHaveBeenCalledWith({
        id: video.id,
        status: VideoStatus.DRAFT,
      });
      expect(storageService.deleteObject).toHaveBeenCalledWith({
        bucket: 'videos',
        key: video.storage_key,
      });
      expect(videoRepository.delete.mock.invocationCallOrder[0]).toBeLessThan(
        storageService.deleteObject.mock.invocationCallOrder[0],
      );
    });

    it('still deletes DRAFT row when best-effort deleteObject fails after NoSuchUpload', async () => {
      const channel = makeChannel();
      const video = makeVideo();
      videoRepository.findOneBy.mockResolvedValue(video);
      channelsService.findByUserId.mockResolvedValue(channel);
      const noSuchUpload = Object.assign(new Error('NoSuchUpload'), {
        name: 'NoSuchUpload',
      });
      storageService.abortMultipartUpload.mockRejectedValue(noSuchUpload);
      storageService.deleteObject.mockRejectedValue(new Error('Transient S3'));

      await service.abortUpload(video.id, channel.user_id);

      expect(storageService.deleteObject).toHaveBeenCalledWith({
        bucket: 'videos',
        key: video.storage_key,
      });
      expect(videoRepository.delete).toHaveBeenCalledWith({
        id: video.id,
        status: VideoStatus.DRAFT,
      });
    });

    it('throws InvalidVideoStatusException when DRAFT delete affects 0 rows due to concurrent transition', async () => {
      const channel = makeChannel();
      const video = makeVideo();
      videoRepository.findOneBy.mockResolvedValue(video);
      channelsService.findByUserId.mockResolvedValue(channel);
      videoRepository.delete.mockResolvedValue({ affected: 0 });

      await expect(
        service.abortUpload(video.id, channel.user_id),
      ).rejects.toThrow(InvalidVideoStatusException);
    });

    it('does NOT delete storage object when NoSuchUpload occurs and concurrent complete already moved row out of DRAFT', async () => {
      const channel = makeChannel();
      const video = makeVideo();
      videoRepository.findOneBy.mockResolvedValue(video);
      channelsService.findByUserId.mockResolvedValue(channel);
      const noSuchUpload = Object.assign(new Error('NoSuchUpload'), {
        name: 'NoSuchUpload',
      });
      storageService.abortMultipartUpload.mockRejectedValue(noSuchUpload);
      videoRepository.delete.mockResolvedValue({ affected: 0 });

      await expect(
        service.abortUpload(video.id, channel.user_id),
      ).rejects.toThrow(InvalidVideoStatusException);

      expect(storageService.deleteObject).not.toHaveBeenCalled();
    });
  });

  describe('getVideoStatus', () => {
    it('returns null delivery URLs for DRAFT video', async () => {
      const channel = makeChannel();
      const video = makeVideo();
      videoRepository.findOneBy.mockResolvedValue(video);
      channelsService.findByUserId.mockResolvedValue(channel);

      const result = await service.getVideoStatus(video.id, channel.user_id);

      expect(result).toEqual({
        id: video.id,
        shortCode: video.short_code,
        title: video.title,
        status: VideoStatus.DRAFT,
        mimeType: video.mime_type,
        fileSize: video.file_size,
        durationSeconds: null,
        width: null,
        height: null,
        thumbnailUrl: null,
        streamUrl: null,
        downloadUrl: null,
        processingError: null,
        createdAt: '2026-01-01T10:00:00.000Z',
        updatedAt: '2026-01-01T10:05:00.000Z',
      });
    });

    it('returns thumbnail, stream, and download URLs for READY video', async () => {
      const channel = makeChannel();
      const video = makeVideo({
        status: VideoStatus.READY,
        upload_id: null,
        thumbnail_key: `${channel.id}/vid/thumbnail.jpg`,
        duration_seconds: 42.5,
        width: 1920,
        height: 1080,
      });
      videoRepository.findOneBy.mockResolvedValue(video);
      channelsService.findByUserId.mockResolvedValue(channel);

      const result = await service.getVideoStatus(video.id, channel.user_id);

      expect(result.thumbnailUrl).toBe(`/videos/${video.short_code}/thumbnail`);
      expect(result.streamUrl).toBe(`/videos/${video.short_code}/stream`);
      expect(result.downloadUrl).toBe(`/videos/${video.short_code}/download`);
      expect(result.durationSeconds).toBe(42.5);
      expect(result.width).toBe(1920);
      expect(result.height).toBe(1080);
    });

    it('returns processingError and null stream/download URLs for FAILED video', async () => {
      const channel = makeChannel();
      const video = makeVideo({
        status: VideoStatus.FAILED,
        upload_id: null,
        processing_error: 'Corrupt video stream',
      });
      videoRepository.findOneBy.mockResolvedValue(video);
      channelsService.findByUserId.mockResolvedValue(channel);

      const result = await service.getVideoStatus(video.id, channel.user_id);

      expect(result.status).toBe(VideoStatus.FAILED);
      expect(result.processingError).toBe('Corrupt video stream');
      expect(result.thumbnailUrl).toBeNull();
      expect(result.streamUrl).toBeNull();
      expect(result.downloadUrl).toBeNull();
    });
  });

  describe('getPublicVideoByShortCode', () => {
    it('returns public metadata and playback URLs for a READY video', async () => {
      const video = makeVideo({
        status: VideoStatus.READY,
        upload_id: null,
        duration_seconds: 120.5,
        width: 1920,
        height: 1080,
        thumbnail_key: '11111111/33333333/thumbnail.jpg',
      });
      videoRepository.findOneBy.mockResolvedValue(video);

      const result = await service.getPublicVideoByShortCode(video.short_code);

      expect(videoRepository.findOneBy).toHaveBeenCalledWith({
        short_code: video.short_code,
      });
      expect(result).toEqual({
        id: video.id,
        shortCode: video.short_code,
        title: video.title,
        status: VideoStatus.READY,
        mimeType: video.mime_type,
        fileSize: video.file_size,
        durationSeconds: 120.5,
        width: 1920,
        height: 1080,
        thumbnailUrl: `/videos/${video.short_code}/thumbnail`,
        streamUrl: `/videos/${video.short_code}/stream`,
        downloadUrl: `/videos/${video.short_code}/download`,
        createdAt: '2026-01-01T10:00:00.000Z',
      });
    });

    it('throws VideoNotFoundException when shortCode does not exist', async () => {
      videoRepository.findOneBy.mockResolvedValue(null);

      await expect(
        service.getPublicVideoByShortCode('nonexistent'),
      ).rejects.toThrow(VideoNotFoundException);
    });

    it.each([VideoStatus.DRAFT, VideoStatus.PROCESSING, VideoStatus.FAILED])(
      'throws VideoNotReadyException when video status is %s',
      async (status) => {
        videoRepository.findOneBy.mockResolvedValue(makeVideo({ status }));

        await expect(
          service.getPublicVideoByShortCode('AbCdEfGhIjK'),
        ).rejects.toThrow(VideoNotReadyException);
      },
    );
  });

  describe('getVideoStream', () => {
    it('returns 206 partial stream when Range header is provided', async () => {
      const video = makeVideo({
        status: VideoStatus.READY,
        file_size: 4096,
      });
      const fakeBody = Readable.from([Buffer.alloc(1024)]);
      videoRepository.findOneBy.mockResolvedValue(video);
      storageService.getObjectStream.mockResolvedValue({
        body: fakeBody,
        contentLength: 1024,
        contentRange: 'bytes 0-1023/4096',
      });

      const result = await service.getVideoStream(
        video.short_code,
        'bytes=0-1023',
      );

      expect(storageService.getObjectStream).toHaveBeenCalledWith({
        bucket: 'videos',
        key: video.storage_key,
        range: 'bytes=0-1023',
      });
      expect(result).toEqual({
        statusCode: 206,
        body: fakeBody,
        contentType: 'video/mp4',
        contentLength: 1024,
        contentRange: 'bytes 0-1023/4096',
      });
    });

    it('returns 200 full stream when Range header is omitted', async () => {
      const video = makeVideo({
        status: VideoStatus.READY,
        file_size: 4096,
      });
      const fakeBody = Readable.from([Buffer.alloc(4096)]);
      videoRepository.findOneBy.mockResolvedValue(video);
      storageService.getObjectStream.mockResolvedValue({
        body: fakeBody,
        contentLength: 4096,
      });

      const result = await service.getVideoStream(video.short_code);

      expect(storageService.getObjectStream).toHaveBeenCalledWith({
        bucket: 'videos',
        key: video.storage_key,
      });
      expect(result).toEqual({
        statusCode: 200,
        body: fakeBody,
        contentType: 'video/mp4',
        contentLength: 4096,
      });
    });

    it('throws RangeNotSatisfiableException without calling storage on invalid Range', async () => {
      const video = makeVideo({
        status: VideoStatus.READY,
        file_size: 4096,
      });
      videoRepository.findOneBy.mockResolvedValue(video);

      await expect(
        service.getVideoStream(video.short_code, 'bytes=5000-6000'),
      ).rejects.toThrow(RangeNotSatisfiableException);
      expect(storageService.getObjectStream).not.toHaveBeenCalled();
    });

    it('maps S3 InvalidRange error to RangeNotSatisfiableException', async () => {
      const video = makeVideo({
        status: VideoStatus.READY,
        file_size: 4096,
      });
      videoRepository.findOneBy.mockResolvedValue(video);
      storageService.getObjectStream.mockRejectedValue(
        Object.assign(new Error('InvalidRange'), {
          name: 'InvalidRange',
          $metadata: { httpStatusCode: 416 },
        }),
      );

      await expect(
        service.getVideoStream(video.short_code, 'bytes=0-1023'),
      ).rejects.toThrow(RangeNotSatisfiableException);
    });

    it('maps S3 NoSuchKey error to VideoNotFoundException', async () => {
      const video = makeVideo({
        status: VideoStatus.READY,
        file_size: 4096,
      });
      videoRepository.findOneBy.mockResolvedValue(video);
      storageService.getObjectStream.mockRejectedValue(
        Object.assign(new Error('NoSuchKey'), {
          name: 'NoSuchKey',
          $metadata: { httpStatusCode: 404 },
        }),
      );

      await expect(service.getVideoStream(video.short_code)).rejects.toThrow(
        VideoNotFoundException,
      );
    });

    it('throws VideoNotFoundException for unknown shortCode', async () => {
      videoRepository.findOneBy.mockResolvedValue(null);

      await expect(service.getVideoStream('missing')).rejects.toThrow(
        VideoNotFoundException,
      );
    });

    it.each([VideoStatus.DRAFT, VideoStatus.PROCESSING, VideoStatus.FAILED])(
      'throws VideoNotReadyException when video status is %s',
      async (status) => {
        videoRepository.findOneBy.mockResolvedValue(makeVideo({ status }));

        await expect(
          service.getVideoStream('AbCdEfGhIjK', 'bytes=0-10'),
        ).rejects.toThrow(VideoNotReadyException);
      },
    );
  });

  describe('getVideoDownload', () => {
    it('returns stream and sanitized Content-Disposition for clean ASCII filename', async () => {
      const video = makeVideo({
        status: VideoStatus.READY,
        original_filename: 'demo.mp4',
        file_size: 4096,
      });
      const fakeBody = Readable.from([Buffer.alloc(4096)]);
      videoRepository.findOneBy.mockResolvedValue(video);
      storageService.getObjectStream.mockResolvedValue({
        body: fakeBody,
        contentLength: 4096,
      });

      const result = await service.getVideoDownload(video.short_code);

      expect(result).toEqual({
        body: fakeBody,
        contentType: 'video/mp4',
        contentLength: 4096,
        contentDisposition: 'attachment; filename="demo.mp4"',
      });
    });

    it('sanitizes path traversal, quotes, semicolons, and control chars in Content-Disposition', async () => {
      const video = makeVideo({
        status: VideoStatus.READY,
        original_filename: '../../evil\\dir/my"clip;\r\n.mp4',
        file_size: 4096,
      });
      videoRepository.findOneBy.mockResolvedValue(video);
      storageService.getObjectStream.mockResolvedValue({
        body: Readable.from([Buffer.alloc(1)]),
        contentLength: 4096,
      });

      const result = await service.getVideoDownload(video.short_code);

      expect(result.contentDisposition).toBe(
        'attachment; filename="myclip.mp4"',
      );
      expect(result.contentDisposition).not.toMatch(/[\r\n]/);
    });

    it('includes RFC 5987 filename* parameter for Unicode filenames alongside ASCII fallback', async () => {
      const video = makeVideo({
        status: VideoStatus.READY,
        original_filename: 'vídeo incrível.mp4',
        file_size: 4096,
      });
      videoRepository.findOneBy.mockResolvedValue(video);
      storageService.getObjectStream.mockResolvedValue({
        body: Readable.from([Buffer.alloc(1)]),
        contentLength: 4096,
      });

      const result = await service.getVideoDownload(video.short_code);

      expect(result.contentDisposition).toBe(
        `attachment; filename="video incrivel.mp4"; filename*=UTF-8''v%C3%ADdeo%20incr%C3%ADvel.mp4`,
      );
    });

    it('falls back to default ASCII filename while preserving RFC 5987 filename* for non-Latin filenames', async () => {
      const video = makeVideo({
        status: VideoStatus.READY,
        original_filename: '動画.mp4',
        mime_type: 'video/mp4',
        file_size: 4096,
      });
      videoRepository.findOneBy.mockResolvedValue(video);
      storageService.getObjectStream.mockResolvedValue({
        body: Readable.from([Buffer.alloc(1)]),
        contentLength: 4096,
      });

      const result = await service.getVideoDownload(video.short_code);

      expect(result.contentDisposition).toBe(
        `attachment; filename="video.mp4"; filename*=UTF-8''%E5%8B%95%E7%94%BB.mp4`,
      );
    });

    it('falls back to default filename when original_filename sanitizes to empty', async () => {
      const video = makeVideo({
        status: VideoStatus.READY,
        original_filename: '../../../',
        mime_type: 'video/webm',
        file_size: 4096,
      });
      videoRepository.findOneBy.mockResolvedValue(video);
      storageService.getObjectStream.mockResolvedValue({
        body: Readable.from([Buffer.alloc(1)]),
        contentLength: 4096,
      });

      const result = await service.getVideoDownload(video.short_code);

      expect(result.contentDisposition).toBe(
        'attachment; filename="video.webm"',
      );
    });

    it('throws VideoNotFoundException when shortCode does not exist', async () => {
      videoRepository.findOneBy.mockResolvedValue(null);

      await expect(service.getVideoDownload('missing')).rejects.toThrow(
        VideoNotFoundException,
      );
    });

    it.each([VideoStatus.DRAFT, VideoStatus.PROCESSING, VideoStatus.FAILED])(
      'throws VideoNotReadyException when video status is %s',
      async (status) => {
        videoRepository.findOneBy.mockResolvedValue(makeVideo({ status }));

        await expect(service.getVideoDownload('AbCdEfGhIjK')).rejects.toThrow(
          VideoNotReadyException,
        );
      },
    );
  });

  describe('getVideoThumbnail', () => {
    it('returns JPEG stream from thumbnails bucket when READY and thumbnail_key exists', async () => {
      const video = makeVideo({
        status: VideoStatus.READY,
        thumbnail_key: '11111111/33333333/thumbnail.jpg',
      });
      const fakeBody = Readable.from([Buffer.from([0xff, 0xd8, 0xff, 0xd9])]);
      videoRepository.findOneBy.mockResolvedValue(video);
      storageService.getObjectStream.mockResolvedValue({
        body: fakeBody,
        contentLength: 4,
        contentType: 'image/jpeg',
      });

      const result = await service.getVideoThumbnail(video.short_code);

      expect(storageService.getObjectStream).toHaveBeenCalledWith({
        bucket: 'thumbnails',
        key: video.thumbnail_key,
      });
      expect(result).toEqual({
        body: fakeBody,
        contentType: 'image/jpeg',
        contentLength: 4,
      });
    });

    it('throws ThumbnailNotFoundException when READY video has null thumbnail_key', async () => {
      const video = makeVideo({
        status: VideoStatus.READY,
        thumbnail_key: null,
      });
      videoRepository.findOneBy.mockResolvedValue(video);

      await expect(service.getVideoThumbnail(video.short_code)).rejects.toThrow(
        ThumbnailNotFoundException,
      );
      expect(storageService.getObjectStream).not.toHaveBeenCalled();
    });

    it('maps S3 NoSuchKey error to ThumbnailNotFoundException', async () => {
      const video = makeVideo({
        status: VideoStatus.READY,
        thumbnail_key: '11111111/33333333/thumbnail.jpg',
      });
      videoRepository.findOneBy.mockResolvedValue(video);
      storageService.getObjectStream.mockRejectedValue(
        Object.assign(new Error('NoSuchKey'), {
          name: 'NoSuchKey',
          $metadata: { httpStatusCode: 404 },
        }),
      );

      await expect(service.getVideoThumbnail(video.short_code)).rejects.toThrow(
        ThumbnailNotFoundException,
      );
    });

    it('throws VideoNotFoundException when shortCode does not exist', async () => {
      videoRepository.findOneBy.mockResolvedValue(null);

      await expect(service.getVideoThumbnail('missing')).rejects.toThrow(
        VideoNotFoundException,
      );
    });

    it.each([VideoStatus.DRAFT, VideoStatus.PROCESSING, VideoStatus.FAILED])(
      'throws VideoNotReadyException when video status is %s',
      async (status) => {
        videoRepository.findOneBy.mockResolvedValue(makeVideo({ status }));

        await expect(service.getVideoThumbnail('AbCdEfGhIjK')).rejects.toThrow(
          VideoNotReadyException,
        );
      },
    );
  });
});
