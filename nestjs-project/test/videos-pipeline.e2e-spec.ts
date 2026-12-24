import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { getQueueToken } from '@nestjs/bullmq';
import { ValidationPipe } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test, type TestingModule } from '@nestjs/testing';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import { Queue } from 'bullmq';
import Redis from 'ioredis';
import request, { type Response as SupertestResponse } from 'supertest';
import { DataSource, Repository } from 'typeorm';
import { AppModule } from '../src/app.module';
import { Channel } from '../src/channels/entities/channel.entity';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import storageConfig from '../src/config/storage.config';
import {
  type ProcessVideoJobData,
  type ReconcileVideosJobData,
  VIDEO_MAINTENANCE_QUEUE,
  VIDEO_PROCESSING_QUEUE,
  VIDEO_RECONCILE_SCHEDULER_ID,
} from '../src/queue/queue.constants';
import { buildThumbnailStorageKey } from '../src/storage/storage.constants';
import { StorageService } from '../src/storage/storage.service';
import { cleanAllTables } from '../src/test/create-test-data-source';
import {
  clearMailpitMessages,
  getMailpitMessage,
  getMailpitMessages,
} from '../src/test/mailpit';
import { User } from '../src/users/entities/user.entity';
import { Video } from '../src/videos/entities/video.entity';
import { VideoStatus } from '../src/videos/video-status.enum';
import { VideoMaintenanceProcessor } from '../src/worker/video-maintenance.processor';
import { VideoProcessingProcessor } from '../src/worker/video-processing.processor';
import { WorkerModule } from '../src/worker/worker.module';

const execFileAsync = promisify(execFile);

const MIN_MULTIPART_PART_BYTES = 5 * 1024 * 1024;
const POLL_INTERVAL_MS = 150;
const STATUS_POLL_TIMEOUT_MS = 30_000;

interface MailpitMessageSummary {
  ID: string;
  To: Array<{ Address: string }>;
}

interface MailpitMessageDetail {
  HTML: string;
}

interface AuthTokensBody {
  access_token: string;
  refresh_token: string;
}

interface InitiateUploadBody {
  videoId: string;
  shortCode: string;
  status: VideoStatus;
  uploadId: string;
  storageKey: string;
  partSizeBytes: number;
  maxParts: number;
}

interface PresignPartBody {
  partNumber: number;
  url: string;
  expiresIn: number;
}

interface ListUploadPartsBody {
  videoId: string;
  uploadId: string;
  parts: Array<{ partNumber: number; etag: string; size: number }>;
}

interface CompleteUploadBody {
  id: string;
  shortCode: string;
  status: VideoStatus;
}

interface VideoStatusBody {
  id: string;
  shortCode: string;
  title: string;
  status: VideoStatus;
  mimeType: string;
  fileSize: number;
  durationSeconds: number | null;
  width: number | null;
  height: number | null;
  thumbnailUrl: string | null;
  streamUrl: string | null;
  downloadUrl: string | null;
  processingError: string | null;
  createdAt: string;
  updatedAt: string;
}

interface PublicVideoBody {
  id: string;
  shortCode: string;
  title: string;
  status: VideoStatus;
  mimeType: string;
  fileSize: number;
  durationSeconds: number;
  width: number;
  height: number;
  thumbnailUrl: string;
  streamUrl: string;
  downloadUrl: string;
  createdAt: string;
}

interface ErrorEnvelopeBody {
  statusCode: number;
  error: string;
  message: string | string[];
}

function binaryParser(
  res: SupertestResponse,
  callback: (err: Error | null, body: Buffer) => void,
): void {
  const chunks: Buffer[] = [];
  res.on('data', (chunk: Buffer | string) => {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });
  res.on('end', () => {
    callback(null, Buffer.concat(chunks));
  });
}

function getRedisConnection(): { host: string; port: number } {
  return {
    host: process.env.REDIS_HOST || 'redis',
    port: parseInt(process.env.REDIS_PORT || '6379', 10),
  };
}

async function generateSyntheticMp4(options: {
  durationSeconds: number;
  width: number;
  height: number;
  bitrateKbps: number;
}): Promise<Buffer> {
  const { durationSeconds, width, height, bitrateKbps } = options;
  const dir = await mkdtemp(join(tmpdir(), 'streamtube-pipeline-e2e-'));
  const outputPath = join(dir, 'fixture.mp4');
  try {
    await execFileAsync(
      'ffmpeg',
      [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        `testsrc2=duration=${durationSeconds}:size=${width}x${height}:rate=25`,
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-b:v',
        `${bitrateKbps}k`,
        '-minrate',
        `${bitrateKbps}k`,
        '-maxrate',
        `${bitrateKbps}k`,
        '-bufsize',
        `${bitrateKbps}k`,
        '-x264-params',
        'nal-hrd=cbr:force-cfr=1',
        '-pix_fmt',
        'yuv420p',
        '-movflags',
        '+faststart',
        '-y',
        outputPath,
      ],
      { timeout: 30_000 },
    );
    return await readFile(outputPath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function probeImageBufferDimensions(
  imageBuffer: Buffer,
): Promise<{ width: number; height: number }> {
  const dir = await mkdtemp(join(tmpdir(), 'streamtube-thumb-probe-'));
  const thumbPath = join(dir, 'thumbnail.jpg');
  try {
    await writeFile(thumbPath, imageBuffer);
    const { stdout } = await execFileAsync(
      'ffprobe',
      ['-v', 'error', '-print_format', 'json', '-show_streams', thumbPath],
      { timeout: 10_000 },
    );
    const parsed = JSON.parse(stdout) as {
      streams?: Array<{ width: number; height: number }>;
    };
    const stream = parsed.streams?.[0];
    if (!stream) {
      throw new Error('ffprobe returned no image stream for thumbnail buffer');
    }
    return stream;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('Videos Full Pipeline (e2e — AppModule + WorkerModule + MinIO + Redis + FFmpeg)', () => {
  let app: NestExpressApplication;
  let workerModule: TestingModule;
  let dataSource: DataSource;
  let storageService: StorageService;
  let storageCfg: ConfigType<typeof storageConfig>;
  let throttlerStorage: ThrottlerStorageService;
  let apiProcessingQueue: Queue<ProcessVideoJobData>;
  let apiMaintenanceQueue: Queue<ReconcileVideosJobData>;
  let workerMaintenanceQueue: Queue<ReconcileVideosJobData>;
  let defaultProcessingQueue: Queue<ProcessVideoJobData>;
  let userRepo: Repository<User>;
  let channelRepo: Repository<Channel>;
  let videoRepo: Repository<Video>;

  let originalBullmqPrefix: string | undefined;
  let originalReconcileEnabled: string | undefined;
  let testQueuePrefix: string;

  const activeUploads: Array<{
    bucket: string;
    key: string;
    uploadId: string;
  }> = [];
  const createdObjects: Array<{ bucket: string; key: string }> = [];
  const allCreatedObjects: Array<{ bucket: string; key: string }> = [];

  beforeAll(async () => {
    originalBullmqPrefix = process.env.BULLMQ_PREFIX;
    originalReconcileEnabled = process.env.RECONCILE_ENABLED;
    testQueuePrefix = `bull-e2e-${randomUUID().slice(0, 8)}`;
    process.env.BULLMQ_PREFIX = testQueuePrefix;
    process.env.RECONCILE_ENABLED = 'false';

    const apiModuleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = apiModuleRef.createNestApplication<NestExpressApplication>();
    app.useBodyParser('json', { limit: '1mb' });
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(
      new DomainExceptionFilter(),
      new ValidationExceptionFilter(),
    );
    await app.init();

    workerModule = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();
    await workerModule.init();

    dataSource = apiModuleRef.get(DataSource);
    storageService = apiModuleRef.get(StorageService);
    storageCfg = apiModuleRef.get<ConfigType<typeof storageConfig>>(
      storageConfig.KEY,
    );
    throttlerStorage =
      apiModuleRef.get<ThrottlerStorageService>(ThrottlerStorage);
    apiProcessingQueue = apiModuleRef.get<Queue<ProcessVideoJobData>>(
      getQueueToken(VIDEO_PROCESSING_QUEUE),
    );
    apiMaintenanceQueue = apiModuleRef.get<Queue<ReconcileVideosJobData>>(
      getQueueToken(VIDEO_MAINTENANCE_QUEUE),
    );
    workerMaintenanceQueue = workerModule.get<Queue<ReconcileVideosJobData>>(
      getQueueToken(VIDEO_MAINTENANCE_QUEUE),
    );
    defaultProcessingQueue = new Queue<ProcessVideoJobData>(
      VIDEO_PROCESSING_QUEUE,
      {
        connection: getRedisConnection(),
        prefix: 'bull',
      },
    );

    userRepo = dataSource.getRepository(User);
    channelRepo = dataSource.getRepository(Channel);
    videoRepo = dataSource.getRepository(Video);
  }, 45_000);

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    await clearMailpitMessages();
    throttlerStorage.storage.clear();
  });

  afterEach(async () => {
    for (const upload of activeUploads.splice(0)) {
      await storageService.abortMultipartUpload(upload).catch(() => undefined);
    }
    for (const obj of createdObjects.splice(0)) {
      await storageService.deleteObject(obj).catch(() => undefined);
    }
    await cleanAllTables(dataSource);
    await clearMailpitMessages();
  });

  afterAll(async () => {
    try {
      // 1. Close WorkerModule workers and context first so no active consumer holds locks.
      if (workerModule) {
        const processingProcessor = workerModule.get(VideoProcessingProcessor, {
          strict: false,
        });
        const maintenanceProcessor = workerModule.get(
          VideoMaintenanceProcessor,
          { strict: false },
        );
        await processingProcessor?.worker?.close().catch(() => undefined);
        await maintenanceProcessor?.worker?.close().catch(() => undefined);
        await workerModule.close();
      }

      // 2. Obliterate both isolated BullMQ queues (never touching default 'bull').
      if (apiProcessingQueue) {
        await apiProcessingQueue
          .obliterate({ force: true })
          .catch(() => undefined);
      }
      if (apiMaintenanceQueue) {
        await apiMaintenanceQueue
          .obliterate({ force: true })
          .catch(() => undefined);
      }
      if (defaultProcessingQueue) {
        await defaultProcessingQueue.close().catch(() => undefined);
      }

      // 3. Remove any remaining MinIO uploads/objects, DB rows, and Mailpit messages.
      if (storageService) {
        for (const upload of activeUploads.splice(0)) {
          await storageService
            .abortMultipartUpload(upload)
            .catch(() => undefined);
        }
        for (const obj of createdObjects.splice(0)) {
          await storageService.deleteObject(obj).catch(() => undefined);
        }
        for (const obj of allCreatedObjects) {
          await expect(storageService.headObject(obj)).rejects.toThrow();
        }
      }

      if (dataSource?.isInitialized) {
        await cleanAllTables(dataSource);
        expect(await videoRepo.count()).toBe(0);
        expect(await channelRepo.count()).toBe(0);
        expect(await userRepo.count()).toBe(0);
      }
      await clearMailpitMessages().catch(() => undefined);

      // 4. Close the HTTP application.
      if (app) {
        await app.close();
      }

      // 5. Verify zero Redis keys remain under the temporary BULLMQ_PREFIX.
      const redis = new Redis(getRedisConnection());
      try {
        const remainingKeys = await redis.keys(`${testQueuePrefix}:*`);
        expect(remainingKeys).toEqual([]);
      } finally {
        await redis.quit().catch(() => undefined);
      }
    } finally {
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
    }
  }, 30_000);

  async function waitForConfirmationToken(email: string): Promise<string> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const messages = (await getMailpitMessages()) as MailpitMessageSummary[];
      const match = messages.find((msg) =>
        msg.To?.some(
          (recipient) =>
            recipient.Address.toLowerCase() === email.toLowerCase(),
        ),
      );
      if (match) {
        const detail = (await getMailpitMessage(
          match.ID,
        )) as MailpitMessageDetail;
        const tokenMatch = detail.HTML.match(
          /confirm-email\?token=([^"&<\s]+)/,
        );
        if (tokenMatch?.[1]) {
          return tokenMatch[1];
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`Timed out waiting for confirmation email for ${email}`);
  }

  async function registerConfirmAndLogin(
    email: string,
    password = 'Password123!',
  ): Promise<{ accessToken: string; channel: Channel }> {
    const registerRes = await request(app.getHttpServer())
      .post('/auth/register')
      .send({ email, password })
      .expect(201);

    const registeredUserId = (registerRes.body as { id: string }).id;
    const confirmationToken = await waitForConfirmationToken(email);

    await request(app.getHttpServer())
      .get('/auth/confirm-email')
      .query({ token: confirmationToken })
      .expect(204);

    const loginRes = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email, password })
      .expect(200);

    const tokens = loginRes.body as AuthTokensBody;
    const channel = await channelRepo.findOneByOrFail({
      user_id: registeredUserId,
    });

    return { accessToken: tokens.access_token, channel };
  }

  function trackVideoObjects(
    channelId: string,
    videoId: string,
    storageKey: string,
    uploadId: string,
  ): void {
    activeUploads.push({
      bucket: storageCfg.videosBucket,
      key: storageKey,
      uploadId,
    });

    const videoObj = { bucket: storageCfg.videosBucket, key: storageKey };
    const thumbObj = {
      bucket: storageCfg.thumbnailsBucket,
      key: buildThumbnailStorageKey(channelId, videoId),
    };
    createdObjects.push(videoObj, thumbObj);
    allCreatedObjects.push(videoObj, thumbObj);
  }

  async function presignAndPutPart(
    accessToken: string,
    videoId: string,
    partNumber: number,
    payload: Buffer,
  ): Promise<{ presigned: PresignPartBody; etag: string }> {
    const presignRes = await request(app.getHttpServer())
      .post(`/videos/${videoId}/uploads/parts`)
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ partNumber })
      .expect(200);

    const presigned = presignRes.body as PresignPartBody;
    expect(presigned.url.startsWith('http://minio.localhost:9000/')).toBe(true);

    const putRes = await fetch(presigned.url, {
      method: 'PUT',
      body: new Uint8Array(payload),
    });
    expect(putRes.status).toBe(200);

    const etag = putRes.headers.get('etag');
    expect(etag).toBeTruthy();

    return { presigned, etag: etag! };
  }

  async function pollVideoUntilTerminalStatus(
    accessToken: string,
    videoId: string,
    expectedStatus: VideoStatus.READY | VideoStatus.FAILED,
  ): Promise<VideoStatusBody> {
    const deadline = Date.now() + STATUS_POLL_TIMEOUT_MS;
    let lastBody: VideoStatusBody | null = null;

    while (Date.now() < deadline) {
      const res = await request(app.getHttpServer())
        .get(`/videos/${videoId}/status`)
        .set('Authorization', `Bearer ${accessToken}`)
        .expect(200);

      lastBody = res.body as VideoStatusBody;
      if (lastBody.status === expectedStatus) {
        return lastBody;
      }

      if (
        lastBody.status === VideoStatus.READY ||
        lastBody.status === VideoStatus.FAILED
      ) {
        throw new Error(
          `Video ${videoId} reached unexpected terminal status ${lastBody.status} (expected ${expectedStatus}, error=${lastBody.processingError ?? 'none'})`,
        );
      }

      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    }

    throw new Error(
      `Timed out waiting for video ${videoId} to reach ${expectedStatus} (last status: ${lastBody?.status ?? 'unknown'})`,
    );
  }

  async function executeMultipartUploadWithResume(params: {
    accessToken: string;
    channelId: string;
    fileName: string;
    title: string;
    payload: Buffer;
  }): Promise<InitiateUploadBody> {
    const { accessToken, channelId, fileName, title, payload } = params;
    expect(payload.length).toBeGreaterThan(MIN_MULTIPART_PART_BYTES);

    const initRes = await request(app.getHttpServer())
      .post('/videos/uploads/init')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({
        fileName,
        mimeType: 'video/mp4',
        fileSize: payload.length,
        title,
      })
      .expect(201);

    const init = initRes.body as InitiateUploadBody;
    expect(init.status).toBe(VideoStatus.DRAFT);
    expect(init.shortCode).toMatch(/^[A-Za-z0-9_-]{11}$/);
    trackVideoObjects(channelId, init.videoId, init.storageKey, init.uploadId);

    const part1 = payload.subarray(0, MIN_MULTIPART_PART_BYTES);
    const part2 = payload.subarray(MIN_MULTIPART_PART_BYTES);
    expect(part1.length).toBe(MIN_MULTIPART_PART_BYTES);
    expect(part2.length).toBeGreaterThan(0);

    // Upload part 1 directly to http://minio.localhost:9000
    const { etag: part1Etag } = await presignAndPutPart(
      accessToken,
      init.videoId,
      1,
      part1,
    );

    // Simulate client resume: list already-uploaded parts from MinIO
    const resumeListRes = await request(app.getHttpServer())
      .get(`/videos/${init.videoId}/uploads/parts`)
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(200);

    const resumeList = resumeListRes.body as ListUploadPartsBody;
    expect(resumeList).toEqual({
      videoId: init.videoId,
      uploadId: init.uploadId,
      parts: [{ partNumber: 1, etag: part1Etag, size: part1.length }],
    });

    // Resume by uploading part 2 directly to http://minio.localhost:9000
    const { etag: part2Etag } = await presignAndPutPart(
      accessToken,
      init.videoId,
      2,
      part2,
    );

    // Complete multipart upload using the resumed part list + newly uploaded part 2
    const completeRes = await request(app.getHttpServer())
      .post(`/videos/${init.videoId}/uploads/complete`)
      .set('Authorization', `Bearer ${accessToken}`)
      .send({
        parts: [
          { partNumber: 1, etag: resumeList.parts[0].etag },
          { partNumber: 2, etag: part2Etag },
        ],
      })
      .expect(202);

    expect(completeRes.body as CompleteUploadBody).toEqual({
      id: init.videoId,
      shortCode: init.shortCode,
      status: VideoStatus.PROCESSING,
    });

    return init;
  }

  describe('1. BullMQ prefix and reconciliation scheduler isolation', () => {
    it('binds API and Worker queues to the isolated BULLMQ_PREFIX with RECONCILE_ENABLED=false', async () => {
      expect(apiProcessingQueue.opts.prefix).toBe(testQueuePrefix);
      expect(apiMaintenanceQueue.opts.prefix).toBe(testQueuePrefix);
      expect(workerMaintenanceQueue.opts.prefix).toBe(testQueuePrefix);

      const scheduler = await workerMaintenanceQueue.getJobScheduler(
        VIDEO_RECONCILE_SCHEDULER_ID,
      );
      expect(scheduler).toBeUndefined();
      expect(await workerMaintenanceQueue.getJobSchedulers()).toHaveLength(0);
    });
  });

  describe('2. Happy-path multi-part upload, processing, and public delivery', () => {
    it('processes a >5 MiB landscape MP4 with multipart resume to READY and serves stream, download, and 16:9 thumbnail', async () => {
      const { accessToken, channel } = await registerConfirmAndLogin(
        'landscape-creator@example.com',
      );
      const fixture = await generateSyntheticMp4({
        durationSeconds: 6,
        width: 1600,
        height: 900,
        bitrateKbps: 8500,
      });

      const init = await executeMultipartUploadWithResume({
        accessToken,
        channelId: channel.id,
        fileName: 'landscape-demo.mp4',
        title: 'Landscape Pipeline Demo',
        payload: fixture,
      });

      // Verify zero jobs leaked into the default 'bull' namespace used by live video-worker
      expect(await defaultProcessingQueue.getJob(init.videoId)).toBeUndefined();

      const readyStatus = await pollVideoUntilTerminalStatus(
        accessToken,
        init.videoId,
        VideoStatus.READY,
      );

      expect(readyStatus.status).toBe(VideoStatus.READY);
      expect(readyStatus.durationSeconds).toBeGreaterThan(5.5);
      expect(readyStatus.durationSeconds).toBeLessThan(6.5);
      expect(readyStatus.width).toBe(1600);
      expect(readyStatus.height).toBe(900);
      expect(readyStatus.processingError).toBeNull();
      expect(readyStatus.thumbnailUrl).toBe(
        `/videos/${init.shortCode}/thumbnail`,
      );
      expect(readyStatus.streamUrl).toBe(`/videos/${init.shortCode}/stream`);
      expect(readyStatus.downloadUrl).toBe(
        `/videos/${init.shortCode}/download`,
      );

      // Confirm job ran inside the isolated prefix and never leaked into default 'bull'
      expect(await apiProcessingQueue.getJob(init.videoId)).toBeDefined();
      expect(await defaultProcessingQueue.getJob(init.videoId)).toBeUndefined();

      // Public metadata endpoint (unauthenticated)
      const publicMetaRes = await request(app.getHttpServer())
        .get(`/videos/${init.shortCode}`)
        .expect(200);
      expect(publicMetaRes.body as PublicVideoBody).toMatchObject({
        id: init.videoId,
        shortCode: init.shortCode,
        title: 'Landscape Pipeline Demo',
        status: VideoStatus.READY,
        mimeType: 'video/mp4',
        fileSize: fixture.length,
        width: 1600,
        height: 900,
        thumbnailUrl: `/videos/${init.shortCode}/thumbnail`,
        streamUrl: `/videos/${init.shortCode}/stream`,
        downloadUrl: `/videos/${init.shortCode}/download`,
      });

      // Public 206 Partial Content stream at start of file
      const headStreamRes = await request(app.getHttpServer())
        .get(`/videos/${init.shortCode}/stream`)
        .set('Range', 'bytes=0-65535')
        .buffer(true)
        .parse(binaryParser)
        .expect(206);
      expect(headStreamRes.headers['accept-ranges']).toBe('bytes');
      expect(headStreamRes.headers['content-range']).toBe(
        `bytes 0-65535/${fixture.length}`,
      );
      expect(headStreamRes.headers['content-length']).toBe('65536');
      expect(headStreamRes.headers['content-type']).toBe('video/mp4');
      expect(
        (headStreamRes.body as Buffer).equals(fixture.subarray(0, 65536)),
      ).toBe(true);

      // Public 206 Partial Content stream spanning the 5 MiB part boundary
      const boundaryStart = MIN_MULTIPART_PART_BYTES - 128;
      const boundaryEnd = MIN_MULTIPART_PART_BYTES + 127;
      const boundaryStreamRes = await request(app.getHttpServer())
        .get(`/videos/${init.shortCode}/stream`)
        .set('Range', `bytes=${boundaryStart}-${boundaryEnd}`)
        .buffer(true)
        .parse(binaryParser)
        .expect(206);
      expect(boundaryStreamRes.headers['content-range']).toBe(
        `bytes ${boundaryStart}-${boundaryEnd}/${fixture.length}`,
      );
      expect(
        (boundaryStreamRes.body as Buffer).equals(
          fixture.subarray(boundaryStart, boundaryEnd + 1),
        ),
      ).toBe(true);

      // Public download endpoint returns byte-exact full file as attachment
      const downloadRes = await request(app.getHttpServer())
        .get(`/videos/${init.shortCode}/download`)
        .buffer(true)
        .parse(binaryParser)
        .expect(200);
      expect(downloadRes.headers['content-type']).toBe('video/mp4');
      expect(downloadRes.headers['content-length']).toBe(
        String(fixture.length),
      );
      expect(downloadRes.headers['content-disposition']).toBe(
        'attachment; filename="landscape-demo.mp4"',
      );
      expect((downloadRes.body as Buffer).equals(fixture)).toBe(true);

      // Public thumbnail endpoint returns valid aspect-preserving JPEG <= 1280x720
      const thumbRes = await request(app.getHttpServer())
        .get(`/videos/${init.shortCode}/thumbnail`)
        .buffer(true)
        .parse(binaryParser)
        .expect(200);
      expect(thumbRes.headers['content-type']).toBe('image/jpeg');
      expect(thumbRes.headers['cache-control']).toBe('public, max-age=86400');

      const thumbBuffer = thumbRes.body as Buffer;
      expect(thumbBuffer.length).toBeGreaterThan(100);
      expect(thumbBuffer[0]).toBe(0xff);
      expect(thumbBuffer[1]).toBe(0xd8);
      expect(thumbBuffer[2]).toBe(0xff);

      const thumbDimensions = await probeImageBufferDimensions(thumbBuffer);
      expect(thumbDimensions.width).toBe(1280);
      expect(thumbDimensions.height).toBe(720);
    }, 60_000);

    it('processes a >5 MiB vertical short MP4 with multipart resume to READY and preserves 9:16 thumbnail aspect ratio', async () => {
      const { accessToken, channel } = await registerConfirmAndLogin(
        'vertical-creator@example.com',
      );
      const fixture = await generateSyntheticMp4({
        durationSeconds: 2,
        width: 1080,
        height: 1920,
        bitrateKbps: 25000,
      });

      const init = await executeMultipartUploadWithResume({
        accessToken,
        channelId: channel.id,
        fileName: 'vertical-short.mp4',
        title: 'Vertical Short Demo',
        payload: fixture,
      });

      expect(await defaultProcessingQueue.getJob(init.videoId)).toBeUndefined();

      const readyStatus = await pollVideoUntilTerminalStatus(
        accessToken,
        init.videoId,
        VideoStatus.READY,
      );

      expect(readyStatus.status).toBe(VideoStatus.READY);
      expect(readyStatus.durationSeconds).toBeGreaterThan(1.5);
      expect(readyStatus.durationSeconds).toBeLessThan(2.5);
      expect(readyStatus.width).toBe(1080);
      expect(readyStatus.height).toBe(1920);
      expect(readyStatus.processingError).toBeNull();

      // Verify public metadata, 206 stream, full download, and vertical JPEG thumbnail
      const metaRes = await request(app.getHttpServer())
        .get(`/videos/${init.shortCode}`)
        .expect(200);
      expect(metaRes.body as PublicVideoBody).toMatchObject({
        id: init.videoId,
        shortCode: init.shortCode,
        status: VideoStatus.READY,
        width: 1080,
        height: 1920,
      });

      const streamRes = await request(app.getHttpServer())
        .get(`/videos/${init.shortCode}/stream`)
        .set('Range', 'bytes=0-32767')
        .buffer(true)
        .parse(binaryParser)
        .expect(206);
      expect(streamRes.headers['content-range']).toBe(
        `bytes 0-32767/${fixture.length}`,
      );
      expect(
        (streamRes.body as Buffer).equals(fixture.subarray(0, 32768)),
      ).toBe(true);

      const downloadRes = await request(app.getHttpServer())
        .get(`/videos/${init.shortCode}/download`)
        .buffer(true)
        .parse(binaryParser)
        .expect(200);
      expect((downloadRes.body as Buffer).equals(fixture)).toBe(true);

      const thumbRes = await request(app.getHttpServer())
        .get(`/videos/${init.shortCode}/thumbnail`)
        .buffer(true)
        .parse(binaryParser)
        .expect(200);
      expect(thumbRes.headers['content-type']).toBe('image/jpeg');

      const thumbBuffer = thumbRes.body as Buffer;
      expect(thumbBuffer[0]).toBe(0xff);
      expect(thumbBuffer[1]).toBe(0xd8);
      expect(thumbBuffer[2]).toBe(0xff);

      const thumbDimensions = await probeImageBufferDimensions(thumbBuffer);
      expect(thumbDimensions.width).toBeLessThanOrEqual(1280);
      expect(thumbDimensions.height).toBeLessThanOrEqual(720);
      expect(thumbDimensions.height).toBe(720);
      expect(thumbDimensions.width).toBeLessThan(thumbDimensions.height);
      const sourceRatio = 1080 / 1920;
      const thumbRatio = thumbDimensions.width / thumbDimensions.height;
      expect(Math.abs(thumbRatio - sourceRatio)).toBeLessThan(0.02);
    }, 60_000);
  });

  describe('3. Failure path and multi-channel isolation', () => {
    it('transitions corrupt non-video bytes through real multipart flow to FAILED with sanitized error and 409 on public delivery', async () => {
      const { accessToken, channel } = await registerConfirmAndLogin(
        'corrupt-creator@example.com',
      );
      const corruptBytes = Buffer.from(
        'this-is-not-a-valid-mp4-stream-corrupt-payload-0123456789',
      );

      const initRes = await request(app.getHttpServer())
        .post('/videos/uploads/init')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({
          fileName: 'corrupt.mp4',
          mimeType: 'video/mp4',
          fileSize: corruptBytes.length,
          title: 'Corrupt Payload',
        })
        .expect(201);

      const init = initRes.body as InitiateUploadBody;
      trackVideoObjects(
        channel.id,
        init.videoId,
        init.storageKey,
        init.uploadId,
      );

      const { etag } = await presignAndPutPart(
        accessToken,
        init.videoId,
        1,
        corruptBytes,
      );

      await request(app.getHttpServer())
        .post(`/videos/${init.videoId}/uploads/complete`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ parts: [{ partNumber: 1, etag }] })
        .expect(202);

      const failedStatus = await pollVideoUntilTerminalStatus(
        accessToken,
        init.videoId,
        VideoStatus.FAILED,
      );

      expect(failedStatus.status).toBe(VideoStatus.FAILED);
      expect(failedStatus.processingError).toBeTruthy();
      expect(failedStatus.processingError).not.toContain('X-Amz-Signature');
      expect(failedStatus.processingError).not.toContain('X-Amz-Credential');
      expect(failedStatus.thumbnailUrl).toBeNull();
      expect(failedStatus.streamUrl).toBeNull();
      expect(failedStatus.downloadUrl).toBeNull();

      expect(await apiProcessingQueue.getJob(init.videoId)).toBeDefined();
      expect(await defaultProcessingQueue.getJob(init.videoId)).toBeUndefined();

      const publicEndpoints = [
        `/videos/${init.shortCode}`,
        `/videos/${init.shortCode}/stream`,
        `/videos/${init.shortCode}/download`,
        `/videos/${init.shortCode}/thumbnail`,
      ];

      for (const path of publicEndpoints) {
        const res = await request(app.getHttpServer()).get(path).expect(409);
        expect(res.body as ErrorEnvelopeBody).toMatchObject({
          statusCode: 409,
          error: 'VIDEO_NOT_READY',
          message: expect.any(String) as unknown as string,
        });
      }
    }, 45_000);

    it('enforces multi-channel isolation returning 403 for a second authenticated user on all upload and status endpoints', async () => {
      const owner = await registerConfirmAndLogin('channel-owner@example.com');
      const other = await registerConfirmAndLogin('channel-other@example.com');

      const initRes = await request(app.getHttpServer())
        .post('/videos/uploads/init')
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({
          fileName: 'private-draft.mp4',
          mimeType: 'video/mp4',
          fileSize: 2048,
          title: 'Owner Draft Video',
        })
        .expect(201);

      const init = initRes.body as InitiateUploadBody;
      trackVideoObjects(
        owner.channel.id,
        init.videoId,
        init.storageKey,
        init.uploadId,
      );

      const forbiddenCalls: Array<{
        method: 'get' | 'post';
        path: string;
        body?: Record<string, unknown>;
      }> = [
        {
          method: 'post',
          path: `/videos/${init.videoId}/uploads/parts`,
          body: { partNumber: 1 },
        },
        {
          method: 'get',
          path: `/videos/${init.videoId}/uploads/parts`,
        },
        {
          method: 'post',
          path: `/videos/${init.videoId}/uploads/complete`,
          body: { parts: [{ partNumber: 1, etag: '"fake-etag"' }] },
        },
        {
          method: 'post',
          path: `/videos/${init.videoId}/uploads/abort`,
        },
        {
          method: 'get',
          path: `/videos/${init.videoId}/status`,
        },
      ];

      for (const call of forbiddenCalls) {
        const req = request(app.getHttpServer())
          [call.method](call.path)
          .set('Authorization', `Bearer ${other.accessToken}`);
        const res = await (call.body ? req.send(call.body) : req).expect(403);
        expect(res.body as ErrorEnvelopeBody).toMatchObject({
          statusCode: 403,
          error: 'VIDEO_ACCESS_DENIED',
        });
      }

      // Confirm owner's video remained untouched and owner can cleanly abort it
      const ownerStatusRes = await request(app.getHttpServer())
        .get(`/videos/${init.videoId}/status`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .expect(200);
      expect((ownerStatusRes.body as VideoStatusBody).status).toBe(
        VideoStatus.DRAFT,
      );

      await request(app.getHttpServer())
        .post(`/videos/${init.videoId}/uploads/abort`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .expect(204);
    }, 30_000);
  });
});
