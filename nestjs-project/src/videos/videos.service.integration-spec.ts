import { randomUUID } from 'node:crypto';
import { getQueueToken } from '@nestjs/bullmq';
import { ConfigModule } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import type { Queue } from 'bullmq';
import { DataSource, Repository } from 'typeorm';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { ChannelsService } from '../channels/channels.service';
import { Channel } from '../channels/entities/channel.entity';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import {
  PROCESS_VIDEO_JOB,
  VIDEO_MAINTENANCE_QUEUE,
  VIDEO_PROCESSING_QUEUE,
  type ProcessVideoJobData,
  type ReconcileVideosJobData,
} from '../queue/queue.constants';
import { StorageService } from '../storage/storage.service';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { User } from '../users/entities/user.entity';
import { Video } from './entities/video.entity';
import {
  ChannelNotFoundException,
  InvalidVideoStatusException,
  UploadCompletionFailedException,
  VideoAccessDeniedException,
  VideoNotFoundException,
} from './exceptions/video.exceptions';
import { VideoStatus } from './video-status.enum';
import {
  MAX_MULTIPART_PARTS,
  MAX_VIDEO_FILE_SIZE_BYTES,
} from './videos.constants';
import { VideosModule } from './videos.module';
import { VideosService } from './videos.service';

const ALL_ENTITIES = [User, Channel, Video, RefreshToken, VerificationToken];

describe('VideosService (integration — PostgreSQL, MinIO, Redis)', () => {
  let moduleRef: TestingModule;
  let videosService: VideosService;
  let channelsService: ChannelsService;
  let storageService: StorageService;
  let dataSource: DataSource;
  let userRepository: Repository<User>;
  let videoRepository: Repository<Video>;
  let queue: Queue<ProcessVideoJobData>;
  let maintenanceQueue: Queue<ReconcileVideosJobData>;
  let originalBullmqPrefix: string | undefined;

  const videosBucket = process.env.STORAGE_VIDEOS_BUCKET || 'videos';
  const createdObjects: { bucket: string; key: string }[] = [];
  const activeUploads: { bucket: string; key: string; uploadId: string }[] = [];
  const createdJobIds: string[] = [];

  let userCounter = 0;

  async function createUserWithChannel(): Promise<{
    user: User;
    channel: Channel;
  }> {
    const email = `vid_svc_${++userCounter}@example.com`;
    const user = await userRepository.save(
      userRepository.create({
        email,
        password: 'hashed-password',
        is_confirmed: true,
      }),
    );
    const channel = await channelsService.createChannel(user.id, email);
    return { user, channel };
  }

  beforeAll(async () => {
    originalBullmqPrefix = process.env.BULLMQ_PREFIX;
    process.env.BULLMQ_PREFIX = `bull-test-videos-${randomUUID().slice(0, 8)}`;

    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [storageConfig, queueConfig],
        }),
        TypeOrmModule.forRoot(createTestDataSource(ALL_ENTITIES).options),
        VideosModule,
      ],
    }).compile();

    videosService = moduleRef.get(VideosService);
    channelsService = moduleRef.get(ChannelsService);
    storageService = moduleRef.get(StorageService);
    dataSource = moduleRef.get(DataSource);
    userRepository = dataSource.getRepository(User);
    videoRepository = dataSource.getRepository(Video);
    queue = moduleRef.get<Queue<ProcessVideoJobData>>(
      getQueueToken(VIDEO_PROCESSING_QUEUE),
    );
    maintenanceQueue = moduleRef.get<Queue<ReconcileVideosJobData>>(
      getQueueToken(VIDEO_MAINTENANCE_QUEUE),
    );
  }, 30000);

  afterEach(async () => {
    for (const upload of activeUploads.splice(0)) {
      await storageService.abortMultipartUpload(upload).catch(() => undefined);
    }
    for (const obj of createdObjects.splice(0)) {
      await storageService.deleteObject(obj).catch(() => undefined);
    }
    for (const jobId of createdJobIds.splice(0)) {
      const job = await queue.getJob(jobId).catch(() => undefined);
      await job?.remove().catch(() => undefined);
    }
    await cleanAllTables(dataSource);
  });

  afterAll(async () => {
    if (queue) {
      await queue.obliterate({ force: true }).catch(() => undefined);
    }
    if (maintenanceQueue) {
      await maintenanceQueue.obliterate({ force: true }).catch(() => undefined);
    }
    if (moduleRef) {
      await moduleRef.close();
    }
    if (originalBullmqPrefix === undefined) {
      delete process.env.BULLMQ_PREFIX;
    } else {
      process.env.BULLMQ_PREFIX = originalBullmqPrefix;
    }
  });

  it('orchestrates full multipart upload lifecycle (init, presign, PUT, listParts, complete, BullMQ enqueue, idempotent replay)', async () => {
    const { user, channel } = await createUserWithChannel();

    const init = await videosService.initiateUpload(user.id, {
      fileName: 'integration-clip.mp4',
      mimeType: 'video/mp4',
      fileSize: 1024,
      title: 'Integration Clip',
    });
    createdObjects.push({ bucket: videosBucket, key: init.storageKey });
    activeUploads.push({
      bucket: videosBucket,
      key: init.storageKey,
      uploadId: init.uploadId,
    });
    createdJobIds.push(init.videoId);

    expect(init.status).toBe(VideoStatus.DRAFT);
    expect(init.shortCode).toMatch(/^[A-Za-z0-9_-]{11}$/);
    expect(init.storageKey).toBe(`${channel.id}/${init.videoId}/original.mp4`);
    expect(init.maxParts).toBe(MAX_MULTIPART_PARTS);

    const draftRow = await videoRepository.findOneBy({ id: init.videoId });
    expect(draftRow).not.toBeNull();
    expect(draftRow!.status).toBe(VideoStatus.DRAFT);
    expect(draftRow!.upload_id).toBe(init.uploadId);
    expect(draftRow!.channel_id).toBe(channel.id);

    const presigned = await videosService.presignUploadPart(
      init.videoId,
      user.id,
      { partNumber: 1 },
    );
    expect(presigned.partNumber).toBe(1);
    expect(presigned.expiresIn).toBeGreaterThan(0);

    const presignedUrl = new URL(presigned.url);
    expect(presignedUrl.searchParams.has('x-amz-checksum-crc32')).toBe(false);
    expect(presignedUrl.searchParams.has('x-amz-sdk-checksum-algorithm')).toBe(
      false,
    );

    const payloadBytes = Buffer.alloc(1024, 'v');
    const putRes = await fetch(presigned.url, {
      method: 'PUT',
      body: payloadBytes,
    });
    expect(putRes.status).toBe(200);
    const etag = putRes.headers.get('etag');
    expect(etag).toBeTruthy();

    const listed = await videosService.listUploadParts(init.videoId, user.id);
    expect(listed).toEqual({
      videoId: init.videoId,
      uploadId: init.uploadId,
      parts: [{ partNumber: 1, etag: etag!, size: 1024 }],
    });

    const completed = await videosService.completeUpload(
      init.videoId,
      user.id,
      { parts: [{ partNumber: 1, etag: etag! }] },
    );
    expect(completed).toEqual({
      id: init.videoId,
      shortCode: init.shortCode,
      status: VideoStatus.PROCESSING,
    });

    const processingRow = await videoRepository.findOneBy({ id: init.videoId });
    expect(processingRow!.status).toBe(VideoStatus.PROCESSING);
    expect(processingRow!.upload_id).toBeNull();
    expect(processingRow!.file_size).toBe(1024);

    const job = await queue.getJob(init.videoId);
    expect(job).toBeDefined();
    expect(job!.name).toBe(PROCESS_VIDEO_JOB);
    expect(job!.id).toBe(init.videoId);
    expect(job!.data).toEqual({
      videoId: init.videoId,
      channelId: channel.id,
      storageKey: init.storageKey,
      mimeType: 'video/mp4',
    });

    // Idempotent replay on PROCESSING — BullMQ deduplicates by deterministic jobId
    const replayProcessing = await videosService.completeUpload(
      init.videoId,
      user.id,
      { parts: [{ partNumber: 1, etag: etag! }] },
    );
    expect(replayProcessing).toEqual(completed);

    const queuedJobs = await queue.getJobs(['waiting', 'delayed', 'active']);
    expect(queuedJobs.filter((j) => j.id === init.videoId)).toHaveLength(1);

    // Status guards reject part operations once no longer DRAFT
    await expect(
      videosService.presignUploadPart(init.videoId, user.id, { partNumber: 2 }),
    ).rejects.toThrow(InvalidVideoStatusException);
    await expect(
      videosService.listUploadParts(init.videoId, user.id),
    ).rejects.toThrow(InvalidVideoStatusException);
    await expect(
      videosService.abortUpload(init.videoId, user.id),
    ).rejects.toThrow(InvalidVideoStatusException);

    // Idempotent replay on READY and status URLs
    await videoRepository.update(
      { id: init.videoId },
      {
        status: VideoStatus.READY,
        thumbnail_key: `${channel.id}/${init.videoId}/thumbnail.jpg`,
        duration_seconds: 12.5,
        width: 1280,
        height: 720,
      },
    );
    const replayReady = await videosService.completeUpload(
      init.videoId,
      user.id,
      { parts: [{ partNumber: 1, etag: etag! }] },
    );
    expect(replayReady.status).toBe(VideoStatus.READY);

    const statusDto = await videosService.getVideoStatus(init.videoId, user.id);
    expect(statusDto.status).toBe(VideoStatus.READY);
    expect(statusDto.thumbnailUrl).toBe(`/videos/${init.shortCode}/thumbnail`);
    expect(statusDto.streamUrl).toBe(`/videos/${init.shortCode}/stream`);
    expect(statusDto.downloadUrl).toBe(`/videos/${init.shortCode}/download`);
    expect(statusDto.durationSeconds).toBe(12.5);
  }, 30000);

  it('persists 10 GiB declared fileSize and derives default title from sanitized fileName', async () => {
    const { user } = await createUserWithChannel();

    const init = await videosService.initiateUpload(user.id, {
      fileName: '../uploads/Big Movie.mkv',
      mimeType: 'video/x-matroska',
      fileSize: MAX_VIDEO_FILE_SIZE_BYTES,
    });
    activeUploads.push({
      bucket: videosBucket,
      key: init.storageKey,
      uploadId: init.uploadId,
    });

    const persisted = await videoRepository.findOneBy({ id: init.videoId });
    expect(persisted).not.toBeNull();
    expect(persisted!.file_size).toBe(MAX_VIDEO_FILE_SIZE_BYTES);
    expect(persisted!.title).toBe('Big Movie');
    expect(persisted!.storage_key).toMatch(/\/original\.mkv$/);
  }, 30000);

  it('aborts multipart upload in MinIO and removes DRAFT row from PostgreSQL', async () => {
    const { user } = await createUserWithChannel();

    const init = await videosService.initiateUpload(user.id, {
      fileName: 'cancel-me.mp4',
      mimeType: 'video/mp4',
      fileSize: 512,
    });

    await videosService.abortUpload(init.videoId, user.id);

    const deleted = await videoRepository.findOneBy({ id: init.videoId });
    expect(deleted).toBeNull();

    await expect(
      videosService.getVideoStatus(init.videoId, user.id),
    ).rejects.toThrow(VideoNotFoundException);

    await expect(
      storageService.listParts({
        bucket: videosBucket,
        key: init.storageKey,
        uploadId: init.uploadId,
      }),
    ).rejects.toThrow();
  }, 30000);

  it('enforces channel existence and video ownership across lifecycle operations', async () => {
    const userWithoutChannel = await userRepository.save(
      userRepository.create({
        email: `no_channel_${++userCounter}@example.com`,
        password: 'hashed-password',
        is_confirmed: true,
      }),
    );

    await expect(
      videosService.initiateUpload(userWithoutChannel.id, {
        fileName: 'clip.mp4',
        mimeType: 'video/mp4',
        fileSize: 100,
      }),
    ).rejects.toThrow(ChannelNotFoundException);

    const { user: owner } = await createUserWithChannel();
    const { user: nonOwner } = await createUserWithChannel();

    const init = await videosService.initiateUpload(owner.id, {
      fileName: 'owned.mp4',
      mimeType: 'video/mp4',
      fileSize: 100,
    });
    activeUploads.push({
      bucket: videosBucket,
      key: init.storageKey,
      uploadId: init.uploadId,
    });

    await expect(
      videosService.presignUploadPart(init.videoId, nonOwner.id, {
        partNumber: 1,
      }),
    ).rejects.toThrow(VideoAccessDeniedException);
    await expect(
      videosService.listUploadParts(init.videoId, nonOwner.id),
    ).rejects.toThrow(VideoAccessDeniedException);
    await expect(
      videosService.completeUpload(init.videoId, nonOwner.id, {
        parts: [{ partNumber: 1, etag: '"etag"' }],
      }),
    ).rejects.toThrow(VideoAccessDeniedException);
    await expect(
      videosService.abortUpload(init.videoId, nonOwner.id),
    ).rejects.toThrow(VideoAccessDeniedException);
    await expect(
      videosService.getVideoStatus(init.videoId, nonOwner.id),
    ).rejects.toThrow(VideoAccessDeniedException);
  }, 30000);

  it('throws UploadCompletionFailedException when MinIO rejects completion with a bad ETag', async () => {
    const { user } = await createUserWithChannel();

    const init = await videosService.initiateUpload(user.id, {
      fileName: 'bad-etag.mp4',
      mimeType: 'video/mp4',
      fileSize: 512,
    });
    activeUploads.push({
      bucket: videosBucket,
      key: init.storageKey,
      uploadId: init.uploadId,
    });

    const presigned = await videosService.presignUploadPart(
      init.videoId,
      user.id,
      { partNumber: 1 },
    );
    const putRes = await fetch(presigned.url, {
      method: 'PUT',
      body: Buffer.alloc(512, 'x'),
    });
    expect(putRes.status).toBe(200);

    await expect(
      videosService.completeUpload(init.videoId, user.id, {
        parts: [{ partNumber: 1, etag: '"00000000000000000000000000000000"' }],
      }),
    ).rejects.toThrow(UploadCompletionFailedException);

    const stillDraft = await videoRepository.findOneBy({ id: init.videoId });
    expect(stillDraft?.status).toBe(VideoStatus.DRAFT);
  }, 30000);
});
