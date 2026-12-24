import { randomUUID } from 'node:crypto';
import { getQueueToken } from '@nestjs/bullmq';
import { ValidationPipe } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import type { Queue } from 'bullmq';
import request from 'supertest';
import { DataSource, Repository } from 'typeorm';
import { AppModule } from '../src/app.module';
import { Channel } from '../src/channels/entities/channel.entity';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import storageConfig from '../src/config/storage.config';
import { MailService } from '../src/mail/mail.service';
import {
  PROCESS_VIDEO_JOB,
  VIDEO_MAINTENANCE_QUEUE,
  VIDEO_PROCESSING_QUEUE,
  type ProcessVideoJobData,
  type ReconcileVideosJobData,
} from '../src/queue/queue.constants';
import { StorageService } from '../src/storage/storage.service';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { Video } from '../src/videos/entities/video.entity';
import { VideoStatus } from '../src/videos/video-status.enum';
import {
  MAX_MULTIPART_PARTS,
  MAX_VIDEO_FILE_SIZE_BYTES,
} from '../src/videos/videos.constants';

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

interface ErrorEnvelopeBody {
  statusCode: number;
  error: string;
  message: string | string[];
}

describe('Videos Multipart Uploads & Owner Status (e2e)', () => {
  let app: NestExpressApplication;
  let dataSource: DataSource;
  let mailService: MailService;
  let storageService: StorageService;
  let storageCfg: ConfigType<typeof storageConfig>;
  let throttlerStorage: ThrottlerStorageService;
  let queue: Queue<ProcessVideoJobData>;
  let maintenanceQueue: Queue<ReconcileVideosJobData>;
  let channelRepo: Repository<Channel>;
  let videoRepo: Repository<Video>;
  let originalBullmqPrefix: string | undefined;

  const activeUploads: Array<{
    bucket: string;
    key: string;
    uploadId: string;
  }> = [];
  const createdObjects: Array<{ bucket: string; key: string }> = [];
  const createdJobIds: string[] = [];

  beforeAll(async () => {
    originalBullmqPrefix = process.env.BULLMQ_PREFIX;
    process.env.BULLMQ_PREFIX = `bull-test-uploads-e2e-${randomUUID().slice(0, 8)}`;

    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication<NestExpressApplication>();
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

    dataSource = moduleFixture.get(DataSource);
    mailService = moduleFixture.get(MailService);
    storageService = moduleFixture.get(StorageService);
    storageCfg = moduleFixture.get<ConfigType<typeof storageConfig>>(
      storageConfig.KEY,
    );
    throttlerStorage =
      moduleFixture.get<ThrottlerStorageService>(ThrottlerStorage);
    queue = moduleFixture.get<Queue<ProcessVideoJobData>>(
      getQueueToken(VIDEO_PROCESSING_QUEUE),
    );
    maintenanceQueue = moduleFixture.get<Queue<ReconcileVideosJobData>>(
      getQueueToken(VIDEO_MAINTENANCE_QUEUE),
    );
    channelRepo = dataSource.getRepository(Channel);
    videoRepo = dataSource.getRepository(Video);
  }, 30000);

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    throttlerStorage.storage.clear();
  });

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
  });

  afterAll(async () => {
    if (queue) {
      await queue.obliterate({ force: true }).catch(() => undefined);
    }
    if (maintenanceQueue) {
      await maintenanceQueue.obliterate({ force: true }).catch(() => undefined);
    }
    if (app) {
      await app.close();
    }
    if (originalBullmqPrefix === undefined) {
      delete process.env.BULLMQ_PREFIX;
    } else {
      process.env.BULLMQ_PREFIX = originalBullmqPrefix;
    }
  });

  async function registerConfirmAndLogin(
    email: string,
    password = 'Password123!',
  ): Promise<{ accessToken: string; channel: Channel }> {
    let confirmationToken = '';
    jest
      .spyOn(mailService, 'sendConfirmationEmail')
      .mockImplementationOnce(
        (_email: string, _name: string, token: string) => {
          confirmationToken = token;
          return Promise.resolve();
        },
      );

    const registerRes = await request(app.getHttpServer())
      .post('/auth/register')
      .send({ email, password })
      .expect(201);

    const registeredUserId = (registerRes.body as { id: string }).id;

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

  async function initTrackedUpload(
    accessToken: string,
    payload: {
      fileName: string;
      mimeType: string;
      fileSize: number;
      title?: string;
    },
  ): Promise<InitiateUploadBody> {
    const res = await request(app.getHttpServer())
      .post('/videos/uploads/init')
      .set('Authorization', `Bearer ${accessToken}`)
      .send(payload)
      .expect(201);

    const body = res.body as InitiateUploadBody;
    activeUploads.push({
      bucket: storageCfg.videosBucket,
      key: body.storageKey,
      uploadId: body.uploadId,
    });
    createdObjects.push({
      bucket: storageCfg.videosBucket,
      key: body.storageKey,
    });
    createdJobIds.push(body.videoId);
    return body;
  }

  async function presignAndPutPart(
    accessToken: string,
    videoId: string,
    partNumber: number,
    payloadBytes: Buffer,
  ): Promise<{ presigned: PresignPartBody; etag: string }> {
    const presignRes = await request(app.getHttpServer())
      .post(`/videos/${videoId}/uploads/parts`)
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ partNumber })
      .expect(200);

    const presigned = presignRes.body as PresignPartBody;
    const putRes = await fetch(presigned.url, {
      method: 'PUT',
      body: new Uint8Array(payloadBytes),
    });
    expect(putRes.status).toBe(200);
    const etag = putRes.headers.get('etag');
    expect(etag).toBeTruthy();

    return { presigned, etag: etag! };
  }

  describe('1. POST /videos/uploads/init', () => {
    it('1.1 creates DRAFT video rows for normal and exact 10 GiB uploads with distinct shortCodes', async () => {
      const { accessToken, channel } = await registerConfirmAndLogin(
        'creator1@example.com',
      );

      const first = await initTrackedUpload(accessToken, {
        fileName: 'demo.mp4',
        mimeType: 'video/mp4',
        fileSize: 1048576,
        title: 'Demo Video',
      });

      expect(first.videoId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );
      expect(first.shortCode).toMatch(/^[A-Za-z0-9_-]{11}$/);
      expect(first.status).toBe(VideoStatus.DRAFT);
      expect(first.uploadId).toBeTruthy();
      expect(first.storageKey).toBe(
        `${channel.id}/${first.videoId}/original.mp4`,
      );
      expect(first.partSizeBytes).toBeGreaterThan(0);
      expect(first.maxParts).toBe(MAX_MULTIPART_PARTS);

      const firstRow = await videoRepo.findOneBy({ id: first.videoId });
      expect(firstRow).not.toBeNull();
      expect(firstRow!.status).toBe(VideoStatus.DRAFT);
      expect(firstRow!.short_code).toBe(first.shortCode);
      expect(firstRow!.storage_key).toBe(first.storageKey);
      expect(firstRow!.upload_id).toBe(first.uploadId);
      expect(firstRow!.file_size).toBe(1048576);
      expect(firstRow!.title).toBe('Demo Video');
      expect(firstRow!.channel_id).toBe(channel.id);

      const boundary = await initTrackedUpload(accessToken, {
        fileName: '../raw/Big Boundary Movie.mkv',
        mimeType: 'video/x-matroska',
        fileSize: MAX_VIDEO_FILE_SIZE_BYTES,
      });

      expect(boundary.status).toBe(VideoStatus.DRAFT);
      expect(boundary.shortCode).toMatch(/^[A-Za-z0-9_-]{11}$/);
      expect(boundary.shortCode).not.toBe(first.shortCode);

      const boundaryRow = await videoRepo.findOneBy({ id: boundary.videoId });
      expect(boundaryRow).not.toBeNull();
      expect(boundaryRow!.file_size).toBe(MAX_VIDEO_FILE_SIZE_BYTES);
      expect(boundaryRow!.title).toBe('Big Boundary Movie');
    });

    it('1.2 enforces JWT authentication and DTO validation without persisting rejected rows', async () => {
      await request(app.getHttpServer())
        .post('/videos/uploads/init')
        .send({
          fileName: 'demo.mp4',
          mimeType: 'video/mp4',
          fileSize: 1024,
        })
        .expect(401);

      const { accessToken } = await registerConfirmAndLogin(
        'creator2@example.com',
      );

      const badMimeRes = await request(app.getHttpServer())
        .post('/videos/uploads/init')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({
          fileName: 'photo.png',
          mimeType: 'image/png',
          fileSize: 1024,
        })
        .expect(400);
      expect(badMimeRes.body as ErrorEnvelopeBody).toMatchObject({
        statusCode: 400,
        error: expect.any(String) as unknown as string,
      });

      const overLimitRes = await request(app.getHttpServer())
        .post('/videos/uploads/init')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({
          fileName: 'too-big.mp4',
          mimeType: 'video/mp4',
          fileSize: MAX_VIDEO_FILE_SIZE_BYTES + 1,
        })
        .expect(400);
      expect(overLimitRes.body as ErrorEnvelopeBody).toMatchObject({
        statusCode: 400,
        error: expect.any(String) as unknown as string,
      });

      expect(await videoRepo.count()).toBe(0);
    });
  });

  describe('2. POST & GET /videos/:id/uploads/parts', () => {
    it('2.1 presigns part URL for direct MinIO PUT and validates partNumber and UUID', async () => {
      const { accessToken } =
        await registerConfirmAndLogin('parts1@example.com');

      const init = await initTrackedUpload(accessToken, {
        fileName: 'clip.mp4',
        mimeType: 'video/mp4',
        fileSize: 1024,
      });

      const { presigned } = await presignAndPutPart(
        accessToken,
        init.videoId,
        1,
        Buffer.alloc(1024, 'a'),
      );

      expect(presigned.partNumber).toBe(1);
      expect(presigned.expiresIn).toBeGreaterThan(0);
      expect(presigned.url.startsWith(storageCfg.publicEndpoint)).toBe(true);

      await request(app.getHttpServer())
        .post(`/videos/${init.videoId}/uploads/parts`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ partNumber: 0 })
        .expect(400);

      await request(app.getHttpServer())
        .post('/videos/not-a-uuid/uploads/parts')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ partNumber: 1 })
        .expect(400);
    });

    it('2.2 lists uploaded parts from MinIO for upload resumability', async () => {
      const { accessToken } =
        await registerConfirmAndLogin('parts2@example.com');

      const init = await initTrackedUpload(accessToken, {
        fileName: 'resume.mp4',
        mimeType: 'video/mp4',
        fileSize: 1024,
      });

      const { etag } = await presignAndPutPart(
        accessToken,
        init.videoId,
        1,
        Buffer.alloc(1024, 'r'),
      );

      const listRes = await request(app.getHttpServer())
        .get(`/videos/${init.videoId}/uploads/parts`)
        .set('Authorization', `Bearer ${accessToken}`)
        .expect(200);

      expect(listRes.body as ListUploadPartsBody).toEqual({
        videoId: init.videoId,
        uploadId: init.uploadId,
        parts: [{ partNumber: 1, etag, size: 1024 }],
      });
    });

    it('2.3 enforces ownership (403), DRAFT status (409), and unknown video (404)', async () => {
      const owner = await registerConfirmAndLogin('owner-parts@example.com');
      const other = await registerConfirmAndLogin('other-parts@example.com');

      const init = await initTrackedUpload(owner.accessToken, {
        fileName: 'owned.mp4',
        mimeType: 'video/mp4',
        fileSize: 1024,
      });

      const nonOwnerPresign = await request(app.getHttpServer())
        .post(`/videos/${init.videoId}/uploads/parts`)
        .set('Authorization', `Bearer ${other.accessToken}`)
        .send({ partNumber: 1 })
        .expect(403);
      expect(nonOwnerPresign.body as ErrorEnvelopeBody).toMatchObject({
        statusCode: 403,
        error: 'VIDEO_ACCESS_DENIED',
      });

      const nonOwnerList = await request(app.getHttpServer())
        .get(`/videos/${init.videoId}/uploads/parts`)
        .set('Authorization', `Bearer ${other.accessToken}`)
        .expect(403);
      expect(nonOwnerList.body as ErrorEnvelopeBody).toMatchObject({
        statusCode: 403,
        error: 'VIDEO_ACCESS_DENIED',
      });

      const { etag } = await presignAndPutPart(
        owner.accessToken,
        init.videoId,
        1,
        Buffer.alloc(1024, 'p'),
      );
      await request(app.getHttpServer())
        .post(`/videos/${init.videoId}/uploads/complete`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ parts: [{ partNumber: 1, etag }] })
        .expect(202);

      const postCompletePresign = await request(app.getHttpServer())
        .post(`/videos/${init.videoId}/uploads/parts`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ partNumber: 2 })
        .expect(409);
      expect(postCompletePresign.body as ErrorEnvelopeBody).toMatchObject({
        statusCode: 409,
        error: 'INVALID_VIDEO_STATUS',
      });

      const postCompleteList = await request(app.getHttpServer())
        .get(`/videos/${init.videoId}/uploads/parts`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .expect(409);
      expect(postCompleteList.body as ErrorEnvelopeBody).toMatchObject({
        statusCode: 409,
        error: 'INVALID_VIDEO_STATUS',
      });

      const missingRes = await request(app.getHttpServer())
        .post(`/videos/${randomUUID()}/uploads/parts`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .send({ partNumber: 1 })
        .expect(404);
      expect(missingRes.body as ErrorEnvelopeBody).toMatchObject({
        statusCode: 404,
        error: 'VIDEO_NOT_FOUND',
      });
    });
  });

  describe('3. POST /videos/:id/uploads/complete', () => {
    it('3.1 completes multipart upload, transitions to PROCESSING, enqueues BullMQ job, and rejects empty parts', async () => {
      const { accessToken, channel } = await registerConfirmAndLogin(
        'complete1@example.com',
      );

      const init = await initTrackedUpload(accessToken, {
        fileName: 'finish.mp4',
        mimeType: 'video/mp4',
        fileSize: 1024,
      });

      const { etag } = await presignAndPutPart(
        accessToken,
        init.videoId,
        1,
        Buffer.alloc(1024, 'c'),
      );

      const completeRes = await request(app.getHttpServer())
        .post(`/videos/${init.videoId}/uploads/complete`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ parts: [{ partNumber: 1, etag }] })
        .expect(202);

      expect(completeRes.body as CompleteUploadBody).toEqual({
        id: init.videoId,
        shortCode: init.shortCode,
        status: VideoStatus.PROCESSING,
      });

      const persisted = await videoRepo.findOneBy({ id: init.videoId });
      expect(persisted).not.toBeNull();
      expect(persisted!.status).toBe(VideoStatus.PROCESSING);
      expect(persisted!.upload_id).toBeNull();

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

      const emptyDraft = await initTrackedUpload(accessToken, {
        fileName: 'empty-parts.mp4',
        mimeType: 'video/mp4',
        fileSize: 1024,
      });

      await request(app.getHttpServer())
        .post(`/videos/${emptyDraft.videoId}/uploads/complete`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ parts: [] })
        .expect(400);
    });

    it('3.2 replays complete idempotently on PROCESSING (no duplicate job) and READY', async () => {
      const { accessToken } = await registerConfirmAndLogin(
        'complete2@example.com',
      );

      const init = await initTrackedUpload(accessToken, {
        fileName: 'idempotent.mp4',
        mimeType: 'video/mp4',
        fileSize: 1024,
      });

      const { etag } = await presignAndPutPart(
        accessToken,
        init.videoId,
        1,
        Buffer.alloc(1024, 'i'),
      );

      await request(app.getHttpServer())
        .post(`/videos/${init.videoId}/uploads/complete`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ parts: [{ partNumber: 1, etag }] })
        .expect(202);

      const replayProcessing = await request(app.getHttpServer())
        .post(`/videos/${init.videoId}/uploads/complete`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ parts: [{ partNumber: 1, etag }] })
        .expect(202);

      expect(replayProcessing.body as CompleteUploadBody).toEqual({
        id: init.videoId,
        shortCode: init.shortCode,
        status: VideoStatus.PROCESSING,
      });

      const jobs = await queue.getJobs(['waiting', 'delayed', 'active']);
      expect(jobs.filter((j) => j.id === init.videoId)).toHaveLength(1);

      await videoRepo.update(
        { id: init.videoId },
        { status: VideoStatus.READY },
      );

      const replayReady = await request(app.getHttpServer())
        .post(`/videos/${init.videoId}/uploads/complete`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ parts: [{ partNumber: 1, etag }] })
        .expect(202);

      expect(replayReady.body as CompleteUploadBody).toEqual({
        id: init.videoId,
        shortCode: init.shortCode,
        status: VideoStatus.READY,
      });
    });
  });

  describe('4. POST /videos/:id/uploads/abort and GET /videos/:id/status', () => {
    it('4.1 enforces ownership on status, aborts upload in MinIO, and deletes DRAFT row', async () => {
      const owner = await registerConfirmAndLogin('owner-abort@example.com');
      const other = await registerConfirmAndLogin('other-abort@example.com');

      const init = await initTrackedUpload(owner.accessToken, {
        fileName: 'abort-me.mp4',
        mimeType: 'video/mp4',
        fileSize: 2048,
        title: 'Abortable Video',
      });

      const statusRes = await request(app.getHttpServer())
        .get(`/videos/${init.videoId}/status`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .expect(200);

      expect(statusRes.body as VideoStatusBody).toEqual({
        id: init.videoId,
        shortCode: init.shortCode,
        title: 'Abortable Video',
        status: VideoStatus.DRAFT,
        mimeType: 'video/mp4',
        fileSize: 2048,
        durationSeconds: null,
        width: null,
        height: null,
        thumbnailUrl: null,
        streamUrl: null,
        downloadUrl: null,
        processingError: null,
        createdAt: expect.any(String) as unknown as string,
        updatedAt: expect.any(String) as unknown as string,
      });

      const forbiddenRes = await request(app.getHttpServer())
        .get(`/videos/${init.videoId}/status`)
        .set('Authorization', `Bearer ${other.accessToken}`)
        .expect(403);
      expect(forbiddenRes.body as ErrorEnvelopeBody).toMatchObject({
        statusCode: 403,
        error: 'VIDEO_ACCESS_DENIED',
      });

      await request(app.getHttpServer())
        .post(`/videos/${init.videoId}/uploads/abort`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .expect(204);

      expect(await videoRepo.findOneBy({ id: init.videoId })).toBeNull();

      const afterAbortStatus = await request(app.getHttpServer())
        .get(`/videos/${init.videoId}/status`)
        .set('Authorization', `Bearer ${owner.accessToken}`)
        .expect(404);
      expect(afterAbortStatus.body as ErrorEnvelopeBody).toMatchObject({
        statusCode: 404,
        error: 'VIDEO_NOT_FOUND',
      });

      await expect(
        storageService.listParts({
          bucket: storageCfg.videosBucket,
          key: init.storageKey,
          uploadId: init.uploadId,
        }),
      ).rejects.toThrow();
    });
  });
});
