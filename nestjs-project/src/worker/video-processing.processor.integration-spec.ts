import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { getQueueToken } from '@nestjs/bullmq';
import { Test, TestingModule } from '@nestjs/testing';
import { QueueEvents, type Queue } from 'bullmq';
import { DataSource, Repository } from 'typeorm';
import { Channel } from '../channels/entities/channel.entity';
import {
  VIDEO_MAINTENANCE_QUEUE,
  VIDEO_PROCESSING_QUEUE,
  type ProcessVideoJobData,
  type ReconcileVideosJobData,
} from '../queue/queue.constants';
import { VideoQueueService } from '../queue/video-queue.service';
import {
  buildThumbnailStorageKey,
  buildVideoStorageKey,
} from '../storage/storage.constants';
import { StorageService } from '../storage/storage.service';
import { cleanAllTables } from '../test/create-test-data-source';
import { User } from '../users/entities/user.entity';
import { Video } from '../videos/entities/video.entity';
import { generateShortCode } from '../videos/short-code.util';
import { VideoStatus } from '../videos/video-status.enum';
import { FfmpegService } from './ffmpeg.service';
import { VideoMaintenanceProcessor } from './video-maintenance.processor';
import { VideoProcessingProcessor } from './video-processing.processor';
import { WorkerModule } from './worker.module';

const execFileAsync = promisify(execFile);

async function generateSyntheticMp4(
  durationSeconds: number,
  width: number,
  height: number,
): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'streamtube-worker-test-'));
  const outputPath = join(dir, 'sample.mp4');
  try {
    await execFileAsync(
      'ffmpeg',
      [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        `testsrc=duration=${durationSeconds}:size=${width}x${height}:rate=25`,
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-movflags',
        '+faststart',
        '-y',
        outputPath,
      ],
      { timeout: 15000 },
    );
    return await readFile(outputPath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function readStreamToBuffer(
  stream: NodeJS.ReadableStream,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function probeImageDimensions(
  storageService: StorageService,
  bucket: string,
  key: string,
): Promise<{ width: number; height: number }> {
  const { url } = await storageService.getInternalPresignedGetUrl({
    bucket,
    key,
  });
  const { stdout } = await execFileAsync(
    'ffprobe',
    ['-v', 'error', '-print_format', 'json', '-show_streams', url],
    { timeout: 10000 },
  );
  const parsed = JSON.parse(stdout) as {
    streams: { width: number; height: number }[];
  };
  return parsed.streams[0];
}

describe('VideoProcessingProcessor + FfmpegService (integration — PostgreSQL, MinIO, Redis, FFmpeg)', () => {
  let moduleRef: TestingModule;
  let dataSource: DataSource;
  let userRepository: Repository<User>;
  let channelRepository: Repository<Channel>;
  let videoRepository: Repository<Video>;
  let storageService: StorageService;
  let videoQueueService: VideoQueueService;
  let ffmpegService: FfmpegService;
  let processor: VideoProcessingProcessor;
  let maintenanceProcessor: VideoMaintenanceProcessor;
  let queue: Queue<ProcessVideoJobData>;
  let maintenanceQueue: Queue<ReconcileVideosJobData>;
  let queueEvents: QueueEvents;
  let originalBullmqPrefix: string | undefined;
  let originalReconcileEnabled: string | undefined;
  let testQueuePrefix: string;

  const videosBucket = process.env.STORAGE_VIDEOS_BUCKET || 'videos';
  const thumbnailsBucket =
    process.env.STORAGE_THUMBNAILS_BUCKET || 'thumbnails';
  const createdObjects: { bucket: string; key: string }[] = [];
  const createdJobIds: string[] = [];
  let userCounter = 0;

  async function seedProcessingVideo(
    fileSize: number,
    overrides: Partial<Video> = {},
  ): Promise<{ channel: Channel; video: Video }> {
    const email = `worker_int_${++userCounter}_${randomUUID().slice(0, 6)}@example.com`;
    const user = await userRepository.save(
      userRepository.create({
        email,
        password: 'hashed-password',
        is_confirmed: true,
      }),
    );
    const channel = await channelRepository.save(
      channelRepository.create({
        name: `Worker Channel ${userCounter}`,
        nickname: `worker_ch_${userCounter}_${randomUUID().slice(0, 6)}`,
        user_id: user.id,
      }),
    );

    const videoId = randomUUID();
    const storageKey = buildVideoStorageKey(channel.id, videoId, 'mp4');
    const video = await videoRepository.save(
      videoRepository.create({
        id: videoId,
        channel_id: channel.id,
        short_code: generateShortCode(),
        title: 'Worker Integration Clip',
        original_filename: 'clip.mp4',
        mime_type: 'video/mp4',
        file_size: fileSize,
        status: VideoStatus.PROCESSING,
        storage_key: storageKey,
        upload_id: null,
        ...overrides,
      }),
    );

    return { channel, video };
  }

  beforeAll(async () => {
    originalBullmqPrefix = process.env.BULLMQ_PREFIX;
    originalReconcileEnabled = process.env.RECONCILE_ENABLED;
    testQueuePrefix = `bull-test-worker-${randomUUID().slice(0, 8)}`;
    process.env.BULLMQ_PREFIX = testQueuePrefix;
    process.env.RECONCILE_ENABLED = 'false';

    moduleRef = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();

    await moduleRef.init();

    dataSource = moduleRef.get(DataSource);
    userRepository = dataSource.getRepository(User);
    channelRepository = dataSource.getRepository(Channel);
    videoRepository = dataSource.getRepository(Video);
    storageService = moduleRef.get(StorageService);
    videoQueueService = moduleRef.get(VideoQueueService);
    ffmpegService = moduleRef.get(FfmpegService);
    processor = moduleRef.get(VideoProcessingProcessor);
    maintenanceProcessor = moduleRef.get(VideoMaintenanceProcessor);
    queue = moduleRef.get<Queue<ProcessVideoJobData>>(
      getQueueToken(VIDEO_PROCESSING_QUEUE),
    );
    maintenanceQueue = moduleRef.get<Queue<ReconcileVideosJobData>>(
      getQueueToken(VIDEO_MAINTENANCE_QUEUE),
    );

    queueEvents = new QueueEvents(VIDEO_PROCESSING_QUEUE, {
      connection: {
        host: process.env.REDIS_HOST || 'redis',
        port: parseInt(process.env.REDIS_PORT || '6379', 10),
      },
      prefix: testQueuePrefix,
    });
    await queueEvents.waitUntilReady();
  }, 30000);

  afterEach(async () => {
    for (const jobId of createdJobIds.splice(0)) {
      const job = await queue.getJob(jobId).catch(() => undefined);
      await job?.remove().catch(() => undefined);
    }
    for (const obj of createdObjects.splice(0)) {
      await storageService.deleteObject(obj).catch(() => undefined);
    }
    await cleanAllTables(dataSource);
  });

  afterAll(async () => {
    if (queueEvents) {
      await queueEvents.close();
    }
    if (processor) {
      await processor.worker.close().catch(() => undefined);
    }
    if (maintenanceProcessor) {
      await maintenanceProcessor.worker.close().catch(() => undefined);
    }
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
    if (originalReconcileEnabled === undefined) {
      delete process.env.RECONCILE_ENABLED;
    } else {
      process.env.RECONCILE_ENABLED = originalReconcileEnabled;
    }
  });

  it('processes a valid 1600x900 MP4 into READY with extracted metadata and a downscaled JPEG thumbnail within 1280x720', async () => {
    const mp4Buffer = await generateSyntheticMp4(6, 1600, 900);
    const { channel, video } = await seedProcessingVideo(mp4Buffer.length);
    const expectedThumbKey = buildThumbnailStorageKey(channel.id, video.id);

    createdObjects.push({ bucket: videosBucket, key: video.storage_key });
    createdObjects.push({ bucket: thumbnailsBucket, key: expectedThumbKey });
    createdJobIds.push(video.id);

    await storageService.putObject({
      bucket: videosBucket,
      key: video.storage_key,
      body: mp4Buffer,
      contentType: 'video/mp4',
      contentLength: mp4Buffer.length,
    });

    const job = await videoQueueService.enqueueVideoProcessing({
      videoId: video.id,
      channelId: channel.id,
      storageKey: video.storage_key,
      mimeType: video.mime_type,
    });

    await job.waitUntilFinished(queueEvents, 20000);

    const updated = await videoRepository.findOneBy({ id: video.id });
    expect(updated).not.toBeNull();
    expect(updated!.status).toBe(VideoStatus.READY);
    expect(updated!.duration_seconds).toBeGreaterThan(5.5);
    expect(updated!.duration_seconds).toBeLessThan(6.5);
    expect(updated!.width).toBe(1600);
    expect(updated!.height).toBe(900);
    expect(updated!.thumbnail_key).toBe(expectedThumbKey);
    expect(updated!.processing_error).toBeNull();

    const thumbStream = await storageService.getObjectStream({
      bucket: thumbnailsBucket,
      key: expectedThumbKey,
    });
    const thumbBytes = await readStreamToBuffer(thumbStream.body);
    expect(thumbBytes.length).toBeGreaterThan(100);
    expect(thumbBytes[0]).toBe(0xff);
    expect(thumbBytes[1]).toBe(0xd8);

    const thumbMeta = await probeImageDimensions(
      storageService,
      thumbnailsBucket,
      expectedThumbKey,
    );
    expect(thumbMeta.width).toBeLessThanOrEqual(1280);
    expect(thumbMeta.height).toBeLessThanOrEqual(720);
    expect(thumbMeta.width).toBe(1280);
    expect(thumbMeta.height).toBe(720);
  }, 30000);

  it('processes a short video (<5s) using min(5, duration * 0.1) without upscaling thumbnail', async () => {
    const mp4Buffer = await generateSyntheticMp4(1, 640, 360);
    const { channel, video } = await seedProcessingVideo(mp4Buffer.length);
    const expectedThumbKey = buildThumbnailStorageKey(channel.id, video.id);

    createdObjects.push({ bucket: videosBucket, key: video.storage_key });
    createdObjects.push({ bucket: thumbnailsBucket, key: expectedThumbKey });
    createdJobIds.push(video.id);

    await storageService.putObject({
      bucket: videosBucket,
      key: video.storage_key,
      body: mp4Buffer,
      contentType: 'video/mp4',
      contentLength: mp4Buffer.length,
    });

    const job = await videoQueueService.enqueueVideoProcessing({
      videoId: video.id,
      channelId: channel.id,
      storageKey: video.storage_key,
      mimeType: video.mime_type,
    });

    await job.waitUntilFinished(queueEvents, 20000);

    const updated = await videoRepository.findOneBy({ id: video.id });
    expect(updated!.status).toBe(VideoStatus.READY);
    expect(updated!.duration_seconds).toBeGreaterThan(0.5);
    expect(updated!.duration_seconds).toBeLessThan(1.5);
    expect(updated!.width).toBe(640);
    expect(updated!.height).toBe(360);
    expect(updated!.thumbnail_key).toBe(expectedThumbKey);

    const thumbStream = await storageService.getObjectStream({
      bucket: thumbnailsBucket,
      key: expectedThumbKey,
    });
    const thumbBytes = await readStreamToBuffer(thumbStream.body);
    expect(thumbBytes[0]).toBe(0xff);
    expect(thumbBytes[1]).toBe(0xd8);

    const thumbMeta = await probeImageDimensions(
      storageService,
      thumbnailsBucket,
      expectedThumbKey,
    );
    expect(thumbMeta.width).toBe(640);
    expect(thumbMeta.height).toBe(360);
  }, 30000);

  it('transitions a corrupt non-video payload to FAILED on the first attempt without retrying', async () => {
    const corruptBuffer = Buffer.from(
      'not-a-valid-mp4-video-payload-1234567890',
    );
    const { channel, video } = await seedProcessingVideo(corruptBuffer.length);

    createdObjects.push({ bucket: videosBucket, key: video.storage_key });
    createdJobIds.push(video.id);

    await storageService.putObject({
      bucket: videosBucket,
      key: video.storage_key,
      body: corruptBuffer,
      contentType: 'video/mp4',
      contentLength: corruptBuffer.length,
    });

    const job = await videoQueueService.enqueueVideoProcessing({
      videoId: video.id,
      channelId: channel.id,
      storageKey: video.storage_key,
      mimeType: video.mime_type,
    });

    await expect(job.waitUntilFinished(queueEvents, 20000)).rejects.toThrow();

    const persistedJob = await queue.getJob(video.id);
    expect(persistedJob).toBeDefined();
    expect(await persistedJob!.getState()).toBe('failed');
    expect(persistedJob!.attemptsMade).toBe(1);

    const updated = await videoRepository.findOneBy({ id: video.id });
    expect(updated!.status).toBe(VideoStatus.FAILED);
    expect(updated!.processing_error).toBeTruthy();
    expect(updated!.thumbnail_key).toBeNull();
  }, 30000);

  it('exits idempotently when re-processing a video already in READY status without overwriting metadata', async () => {
    const existingThumbKey = 'existing/thumb/key.jpg';
    const { channel, video } = await seedProcessingVideo(4096, {
      status: VideoStatus.READY,
      duration_seconds: 99.5,
      width: 1920,
      height: 1080,
      thumbnail_key: existingThumbKey,
      processing_error: null,
    });
    createdJobIds.push(video.id);

    const probeSpy = jest.spyOn(ffmpegService, 'probeVideo');

    const job = await videoQueueService.enqueueVideoProcessing({
      videoId: video.id,
      channelId: channel.id,
      storageKey: video.storage_key,
      mimeType: video.mime_type,
    });

    await job.waitUntilFinished(queueEvents, 20000);

    expect(probeSpy).not.toHaveBeenCalled();
    probeSpy.mockRestore();

    const unchanged = await videoRepository.findOneBy({ id: video.id });
    expect(unchanged!.status).toBe(VideoStatus.READY);
    expect(unchanged!.duration_seconds).toBe(99.5);
    expect(unchanged!.width).toBe(1920);
    expect(unchanged!.height).toBe(1080);
    expect(unchanged!.thumbnail_key).toBe(existingThumbKey);
  }, 30000);
});
