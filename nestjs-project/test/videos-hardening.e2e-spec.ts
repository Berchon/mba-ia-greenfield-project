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
  ALLOWED_VIDEO_MIME_TYPES,
  MAX_MULTIPART_PARTS,
  MAX_VIDEO_FILE_SIZE_BYTES,
  MIN_S3_MULTIPART_PART_SIZE_BYTES,
} from '../src/videos/videos.constants';

interface AuthTokensBody {
  access_token: string;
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

interface ErrorEnvelopeBody {
  statusCode: number;
  error: string;
  message: string | string[];
}

describe('Videos HTTP Hardening (e2e)', () => {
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

  beforeAll(async () => {
    originalBullmqPrefix = process.env.BULLMQ_PREFIX;
    process.env.BULLMQ_PREFIX = `bull-test-hardening-e2e-${randomUUID().slice(0, 8)}`;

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

    const channel = await channelRepo.findOneByOrFail({
      user_id: registeredUserId,
    });

    return {
      accessToken: (loginRes.body as AuthTokensBody).access_token,
      channel,
    };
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
    return body;
  }

  describe('1. 10 GiB DTO limits, MIME allowlist, and partNumber bounds', () => {
    it('accepts exact 10 GiB fileSize across all allowed MIME types and rejects >10 GiB, non-positive sizes, disallowed MIME, and unknown fields', async () => {
      const { accessToken } = await registerConfirmAndLogin(
        'hardening-dto@example.com',
      );

      for (const mimeType of ALLOWED_VIDEO_MIME_TYPES) {
        const init = await initTrackedUpload(accessToken, {
          fileName: 'exact-10gib.bin',
          mimeType,
          fileSize: MAX_VIDEO_FILE_SIZE_BYTES,
        });
        expect(init.status).toBe(VideoStatus.DRAFT);
        expect(init.maxParts).toBe(MAX_MULTIPART_PARTS);
      }

      const rejectedPayloads: Array<{
        label: string;
        payload: Record<string, unknown>;
      }> = [
        {
          label: '10 GiB + 1 byte',
          payload: {
            fileName: 'too-large.mp4',
            mimeType: 'video/mp4',
            fileSize: MAX_VIDEO_FILE_SIZE_BYTES + 1,
          },
        },
        {
          label: 'zero fileSize',
          payload: {
            fileName: 'zero.mp4',
            mimeType: 'video/mp4',
            fileSize: 0,
          },
        },
        {
          label: 'negative fileSize',
          payload: {
            fileName: 'neg.mp4',
            mimeType: 'video/mp4',
            fileSize: -1024,
          },
        },
        {
          label: 'fractional fileSize',
          payload: {
            fileName: 'float.mp4',
            mimeType: 'video/mp4',
            fileSize: 1024.5,
          },
        },
        {
          label: 'disallowed MIME application/octet-stream',
          payload: {
            fileName: 'raw.bin',
            mimeType: 'application/octet-stream',
            fileSize: 1024,
          },
        },
        {
          label: 'disallowed MIME video/x-msvideo',
          payload: {
            fileName: 'clip.avi',
            mimeType: 'video/x-msvideo',
            fileSize: 1024,
          },
        },
        {
          label: 'forbidNonWhitelisted unknown field',
          payload: {
            fileName: 'clip.mp4',
            mimeType: 'video/mp4',
            fileSize: 1024,
            unexpectedFlag: true,
          },
        },
      ];

      for (const { payload } of rejectedPayloads) {
        throttlerStorage.storage.clear();
        const res = await request(app.getHttpServer())
          .post('/videos/uploads/init')
          .set('Authorization', `Bearer ${accessToken}`)
          .send(payload)
          .expect(400);

        const body = res.body as ErrorEnvelopeBody;
        expect(body.statusCode).toBe(400);
        expect(body.error).toBe('VALIDATION_ERROR');
        expect(Array.isArray(body.message)).toBe(true);
        expect((body.message as string[]).length).toBeGreaterThan(0);
      }
    });

    it('enforces partNumber DTO bounds (1..10000) and declared fileSize ceiling on presign and complete endpoints', async () => {
      const { accessToken } = await registerConfirmAndLogin(
        'hardening-parts@example.com',
      );

      const smallInit = await initTrackedUpload(accessToken, {
        fileName: 'small-bounds.mp4',
        mimeType: 'video/mp4',
        fileSize: 1024,
      });

      const smallFirstPart = await request(app.getHttpServer())
        .post(`/videos/${smallInit.videoId}/uploads/parts`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ partNumber: 1 })
        .expect(200);
      expect((smallFirstPart.body as PresignPartBody).partNumber).toBe(1);

      const smallExcessPart = await request(app.getHttpServer())
        .post(`/videos/${smallInit.videoId}/uploads/parts`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ partNumber: 2 })
        .expect(400);
      expect(smallExcessPart.body as ErrorEnvelopeBody).toMatchObject({
        statusCode: 400,
        error: 'INVALID_PART_NUMBER',
      });

      const largeInit = await initTrackedUpload(accessToken, {
        fileName: 'large-bounds.mp4',
        mimeType: 'video/mp4',
        fileSize: MAX_VIDEO_FILE_SIZE_BYTES,
      });
      const maxPartsFor10GiB = Math.ceil(
        MAX_VIDEO_FILE_SIZE_BYTES / MIN_S3_MULTIPART_PART_SIZE_BYTES,
      );

      const maxAllowedPart = await request(app.getHttpServer())
        .post(`/videos/${largeInit.videoId}/uploads/parts`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ partNumber: maxPartsFor10GiB })
        .expect(200);
      expect((maxAllowedPart.body as PresignPartBody).partNumber).toBe(
        maxPartsFor10GiB,
      );

      const overCeilingPart = await request(app.getHttpServer())
        .post(`/videos/${largeInit.videoId}/uploads/parts`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ partNumber: maxPartsFor10GiB + 1 })
        .expect(400);
      expect(overCeilingPart.body as ErrorEnvelopeBody).toMatchObject({
        statusCode: 400,
        error: 'INVALID_PART_NUMBER',
      });

      for (const invalidPartNumber of [0, -1, MAX_MULTIPART_PARTS + 1, 1.5]) {
        const res = await request(app.getHttpServer())
          .post(`/videos/${largeInit.videoId}/uploads/parts`)
          .set('Authorization', `Bearer ${accessToken}`)
          .send({ partNumber: invalidPartNumber })
          .expect(400);
        expect(res.body as ErrorEnvelopeBody).toMatchObject({
          statusCode: 400,
          error: 'VALIDATION_ERROR',
        });
      }

      const invalidCompleteRes = await request(app.getHttpServer())
        .post(`/videos/${largeInit.videoId}/uploads/complete`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({
          parts: [{ partNumber: MAX_MULTIPART_PARTS + 1, etag: '"abc"' }],
        })
        .expect(400);
      expect(invalidCompleteRes.body as ErrorEnvelopeBody).toMatchObject({
        statusCode: 400,
        error: 'VALIDATION_ERROR',
      });
    });
  });

  describe('2. Auth guards, cross-channel ownership isolation, and error envelopes', () => {
    it('rejects unauthenticated requests (401) and cross-channel access (403 VIDEO_ACCESS_DENIED) across all protected endpoints', async () => {
      const owner = await registerConfirmAndLogin(
        'hardening-owner@example.com',
      );
      const intruder = await registerConfirmAndLogin(
        'hardening-intruder@example.com',
      );

      const init = await initTrackedUpload(owner.accessToken, {
        fileName: 'private.mp4',
        mimeType: 'video/mp4',
        fileSize: 2048,
      });

      await request(app.getHttpServer())
        .post('/videos/uploads/init')
        .send({
          fileName: 'anon.mp4',
          mimeType: 'video/mp4',
          fileSize: 1024,
        })
        .expect(401);

      const protectedRequests: Array<{
        method: 'get' | 'post';
        path: string;
        body?: Record<string, unknown>;
      }> = [
        {
          method: 'post',
          path: `/videos/${init.videoId}/uploads/parts`,
          body: { partNumber: 1 },
        },
        { method: 'get', path: `/videos/${init.videoId}/uploads/parts` },
        {
          method: 'post',
          path: `/videos/${init.videoId}/uploads/complete`,
          body: { parts: [{ partNumber: 1, etag: '"etag"' }] },
        },
        { method: 'post', path: `/videos/${init.videoId}/uploads/abort` },
        { method: 'get', path: `/videos/${init.videoId}/status` },
      ];

      for (const reqSpec of protectedRequests) {
        const anonReq = request(app.getHttpServer())[reqSpec.method](
          reqSpec.path,
        );
        if (reqSpec.body) {
          anonReq.send(reqSpec.body);
        }
        await anonReq.expect(401);

        const crossOwnerReq = request(app.getHttpServer())
          [reqSpec.method](reqSpec.path)
          .set('Authorization', `Bearer ${intruder.accessToken}`);
        if (reqSpec.body) {
          crossOwnerReq.send(reqSpec.body);
        }
        const forbiddenRes = await crossOwnerReq.expect(403);
        expect(forbiddenRes.body as ErrorEnvelopeBody).toEqual({
          statusCode: 403,
          error: 'VIDEO_ACCESS_DENIED',
          message: expect.any(String) as unknown as string,
        });
      }
    });

    it('returns standardized domain error envelopes for 404, 409, and 416 playback/status errors', async () => {
      const { accessToken, channel } = await registerConfirmAndLogin(
        'hardening-envelopes@example.com',
      );

      const draft = await initTrackedUpload(accessToken, {
        fileName: 'draft-envelope.mp4',
        mimeType: 'video/mp4',
        fileSize: 1024,
      });

      const notReadyRes = await request(app.getHttpServer())
        .get(`/videos/${draft.shortCode}`)
        .expect(409);
      expect(notReadyRes.body as ErrorEnvelopeBody).toEqual({
        statusCode: 409,
        error: 'VIDEO_NOT_READY',
        message: expect.any(String) as unknown as string,
      });

      const videoId = randomUUID();
      const shortCode = 'HardEnv0001';
      await videoRepo.save(
        videoRepo.create({
          id: videoId,
          channel_id: channel.id,
          short_code: shortCode,
          title: 'Envelope Test',
          original_filename: 'envelope.mp4',
          mime_type: 'video/mp4',
          file_size: 1024,
          status: VideoStatus.READY,
          storage_key: `${channel.id}/${videoId}/original.mp4`,
          thumbnail_key: null,
          upload_id: null,
          duration_seconds: 5,
          width: 1280,
          height: 720,
          processing_error: null,
        }),
      );

      const rangeRes = await request(app.getHttpServer())
        .get(`/videos/${shortCode}/stream`)
        .set('Range', 'bytes=2000-3000')
        .expect(416);
      expect(rangeRes.headers['content-range']).toBe('bytes */1024');
      expect(rangeRes.body as ErrorEnvelopeBody).toEqual({
        statusCode: 416,
        error: 'RANGE_NOT_SATISFIABLE',
        message: expect.any(String) as unknown as string,
      });

      const missingThumbRes = await request(app.getHttpServer())
        .get(`/videos/${shortCode}/thumbnail`)
        .expect(404);
      expect(missingThumbRes.body as ErrorEnvelopeBody).toEqual({
        statusCode: 404,
        error: 'THUMBNAIL_NOT_FOUND',
        message: expect.any(String) as unknown as string,
      });

      const missingVideoRes = await request(app.getHttpServer())
        .get('/videos/DoesNotExst')
        .expect(404);
      expect(missingVideoRes.body as ErrorEnvelopeBody).toEqual({
        statusCode: 404,
        error: 'VIDEO_NOT_FOUND',
        message: expect.any(String) as unknown as string,
      });
    });
  });

  describe('3. Presigned storage URL CORS and minio.localhost reachability', () => {
    it('returns presigned URLs on configured public endpoint with working CORS preflight and PUT ETag exposure', async () => {
      const { accessToken } = await registerConfirmAndLogin(
        'hardening-cors@example.com',
      );

      const init = await initTrackedUpload(accessToken, {
        fileName: 'cors-check.mp4',
        mimeType: 'video/mp4',
        fileSize: 1024,
      });

      const presignRes = await request(app.getHttpServer())
        .post(`/videos/${init.videoId}/uploads/parts`)
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ partNumber: 1 })
        .expect(200);

      const presigned = presignRes.body as PresignPartBody;
      expect(presigned.url.startsWith(storageCfg.publicEndpoint)).toBe(true);

      const allowedOrigin = (
        process.env.MINIO_API_CORS_ALLOW_ORIGIN || 'http://localhost:3001'
      )
        .split(',')[0]
        .trim();

      const preflightRes = await fetch(presigned.url, {
        method: 'OPTIONS',
        headers: {
          Origin: allowedOrigin,
          'Access-Control-Request-Method': 'PUT',
        },
      });
      expect(preflightRes.ok).toBe(true);
      expect(preflightRes.headers.get('access-control-allow-origin')).toBe(
        allowedOrigin,
      );

      const disallowedRes = await fetch(presigned.url, {
        method: 'OPTIONS',
        headers: {
          Origin: 'http://disallowed-origin.example.com',
          'Access-Control-Request-Method': 'PUT',
        },
      });
      expect(
        disallowedRes.headers.get('access-control-allow-origin'),
      ).toBeNull();

      const putRes = await fetch(presigned.url, {
        method: 'PUT',
        headers: { Origin: allowedOrigin },
        body: new Uint8Array(Buffer.alloc(1024, 'x')),
      });
      expect(putRes.status).toBe(200);
      expect(putRes.headers.get('access-control-allow-origin')).toBe(
        allowedOrigin,
      );
      expect(putRes.headers.get('access-control-expose-headers') ?? '').toMatch(
        /\bETag\b/i,
      );
      expect(putRes.headers.get('etag')).toBeTruthy();
    });
  });

  describe('4. Per-endpoint @Throttle rate-limit overrides', () => {
    it('enforces download limit (60/min) while allowing presign parts above 60/min (1200/min override)', async () => {
      const { accessToken } = await registerConfirmAndLogin(
        'hardening-throttle@example.com',
      );

      for (let i = 0; i < 60; i++) {
        await request(app.getHttpServer())
          .get('/videos/NoSuchVid01/download')
          .expect(404);
      }

      const throttledRes = await request(app.getHttpServer())
        .get('/videos/NoSuchVid01/download')
        .expect(429);
      expect((throttledRes.body as { statusCode: number }).statusCode).toBe(
        429,
      );

      throttlerStorage.storage.clear();

      const init = await initTrackedUpload(accessToken, {
        fileName: 'throttle-parts.mp4',
        mimeType: 'video/mp4',
        fileSize: 65 * MIN_S3_MULTIPART_PART_SIZE_BYTES,
      });

      for (let i = 1; i <= 65; i++) {
        await request(app.getHttpServer())
          .post(`/videos/${init.videoId}/uploads/parts`)
          .set('Authorization', `Bearer ${accessToken}`)
          .send({ partNumber: i })
          .expect(200);
      }
    }, 20000);
  });
});
