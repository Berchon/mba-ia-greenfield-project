import { randomUUID } from 'node:crypto';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import request from 'supertest';
import type { Response as SupertestResponse } from 'supertest';
import { App } from 'supertest/types';
import { DataSource, Repository } from 'typeorm';
import { AppModule } from '../src/app.module';
import { Channel } from '../src/channels/entities/channel.entity';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import storageConfig from '../src/config/storage.config';
import { StorageService } from '../src/storage/storage.service';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { User } from '../src/users/entities/user.entity';
import { Video } from '../src/videos/entities/video.entity';
import { VideoStatus } from '../src/videos/video-status.enum';

interface PublicVideoBody {
  id: string;
  shortCode: string;
  title: string;
  status: string;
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

function createDeterministicVideoBuffer(length: number): Buffer {
  const buf = Buffer.alloc(length);
  for (let i = 0; i < length; i++) {
    buf[i] = (i * 31 + 17) & 0xff;
  }
  return buf;
}

// Minimal valid JPEG SOI + APP0 (JFIF) + EOI payload starting with FF D8 FF
const JPEG_FIXTURE = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01,
  0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);

describe('Videos Playback & Delivery (e2e)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let storageService: StorageService;
  let storageCfg: ConfigType<typeof storageConfig>;
  let throttlerStorage: ThrottlerStorageService;
  let userRepo: Repository<User>;
  let channelRepo: Repository<Channel>;
  let videoRepo: Repository<Video>;

  const videoFixture = createDeterministicVideoBuffer(4096);
  const createdObjects: Array<{ bucket: string; key: string }> = [];

  let seededChannel: Channel;
  let readyVideo: Video;

  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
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
    storageService = moduleFixture.get(StorageService);
    storageCfg = moduleFixture.get<ConfigType<typeof storageConfig>>(
      storageConfig.KEY,
    );
    throttlerStorage =
      moduleFixture.get<ThrottlerStorageService>(ThrottlerStorage);
    userRepo = dataSource.getRepository(User);
    channelRepo = dataSource.getRepository(Channel);
    videoRepo = dataSource.getRepository(Video);
  });

  afterEach(async () => {
    while (createdObjects.length > 0) {
      const obj = createdObjects.pop();
      if (obj) {
        await storageService.deleteObject(obj).catch(() => undefined);
      }
    }
  });

  afterAll(async () => {
    await app.close();
  });

  async function seedVideo(overrides: Partial<Video> = {}): Promise<Video> {
    const id = overrides.id ?? randomUUID();
    const shortCode =
      overrides.short_code ?? `vid${id.replace(/-/g, '').slice(0, 8)}`;
    const storageKey =
      overrides.storage_key ?? `${seededChannel.id}/${id}/original.mp4`;
    const thumbnailKey =
      overrides.thumbnail_key !== undefined
        ? overrides.thumbnail_key
        : `${seededChannel.id}/${id}/thumbnail.jpg`;

    const entity = videoRepo.create({
      id,
      channel_id: seededChannel.id,
      short_code: shortCode,
      title: 'Deterministic Playback Video',
      original_filename: 'sample-clip.mp4',
      mime_type: 'video/mp4',
      file_size: videoFixture.length,
      status: VideoStatus.READY,
      storage_key: storageKey,
      thumbnail_key: thumbnailKey,
      upload_id: null,
      duration_seconds: 12.5,
      width: 1280,
      height: 720,
      processing_error: null,
      ...overrides,
    });

    return videoRepo.save(entity);
  }

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    throttlerStorage.storage.clear();

    const user = await userRepo.save(
      userRepo.create({
        email: `creator-${Date.now()}@example.com`,
        password: 'hashed-password',
        is_confirmed: true,
      }),
    );

    seededChannel = await channelRepo.save(
      channelRepo.create({
        user_id: user.id,
        name: 'Creator Channel',
        nickname: `creator_${Date.now()}`,
      }),
    );

    const videoId = randomUUID();
    const storageKey = `${seededChannel.id}/${videoId}/original.mp4`;
    const thumbnailKey = `${seededChannel.id}/${videoId}/thumbnail.jpg`;

    createdObjects.push({ bucket: storageCfg.videosBucket, key: storageKey });
    await storageService.putObject({
      bucket: storageCfg.videosBucket,
      key: storageKey,
      body: videoFixture,
      contentType: 'video/mp4',
      contentLength: videoFixture.length,
    });

    createdObjects.push({
      bucket: storageCfg.thumbnailsBucket,
      key: thumbnailKey,
    });
    await storageService.putObject({
      bucket: storageCfg.thumbnailsBucket,
      key: thumbnailKey,
      body: JPEG_FIXTURE,
      contentType: 'image/jpeg',
      contentLength: JPEG_FIXTURE.length,
    });

    readyVideo = await seedVideo({
      id: videoId,
      short_code: 'PlayBack001',
      storage_key: storageKey,
      thumbnail_key: thumbnailKey,
    });
  });

  describe('1. GET /videos/:shortCode', () => {
    it('1.1 returns READY video metadata publicly without authentication', async () => {
      const res = await request(app.getHttpServer())
        .get(`/videos/${readyVideo.short_code}`)
        .expect(200);

      const body = res.body as PublicVideoBody;
      expect(body).toEqual({
        id: readyVideo.id,
        shortCode: readyVideo.short_code,
        title: readyVideo.title,
        status: VideoStatus.READY,
        mimeType: 'video/mp4',
        fileSize: videoFixture.length,
        durationSeconds: 12.5,
        width: 1280,
        height: 720,
        thumbnailUrl: `/videos/${readyVideo.short_code}/thumbnail`,
        streamUrl: `/videos/${readyVideo.short_code}/stream`,
        downloadUrl: `/videos/${readyVideo.short_code}/download`,
        createdAt: readyVideo.created_at.toISOString(),
      });
    });
  });

  describe('2. GET /videos/:shortCode/stream', () => {
    it('2.1 streams partial content with closed and open-ended byte ranges', async () => {
      const closedRes = await request(app.getHttpServer())
        .get(`/videos/${readyVideo.short_code}/stream`)
        .set('Range', 'bytes=0-1023')
        .buffer(true)
        .parse(binaryParser)
        .expect(206);

      expect(closedRes.headers['accept-ranges']).toBe('bytes');
      expect(closedRes.headers['content-range']).toBe('bytes 0-1023/4096');
      expect(closedRes.headers['content-length']).toBe('1024');
      expect(closedRes.headers['content-type']).toBe('video/mp4');
      const closedBody = closedRes.body as Buffer;
      expect(closedBody.length).toBe(1024);
      expect(closedBody.equals(videoFixture.subarray(0, 1024))).toBe(true);

      const expectedOpenEnd = Math.min(
        1024 + storageCfg.streamChunkBytes - 1,
        videoFixture.length - 1,
      );
      const expectedOpenLen = expectedOpenEnd - 1024 + 1;

      const openRes = await request(app.getHttpServer())
        .get(`/videos/${readyVideo.short_code}/stream`)
        .set('Range', 'bytes=1024-')
        .buffer(true)
        .parse(binaryParser)
        .expect(206);

      expect(openRes.headers['accept-ranges']).toBe('bytes');
      expect(openRes.headers['content-range']).toBe(
        `bytes 1024-${expectedOpenEnd}/4096`,
      );
      expect(openRes.headers['content-length']).toBe(String(expectedOpenLen));
      const openBody = openRes.body as Buffer;
      expect(openBody.length).toBe(expectedOpenLen);
      expect(
        openBody.equals(videoFixture.subarray(1024, expectedOpenEnd + 1)),
      ).toBe(true);
    });

    it('2.2 streams full content with 200 when Range header is omitted', async () => {
      const res = await request(app.getHttpServer())
        .get(`/videos/${readyVideo.short_code}/stream`)
        .buffer(true)
        .parse(binaryParser)
        .expect(200);

      expect(res.headers['accept-ranges']).toBe('bytes');
      expect(res.headers['content-length']).toBe('4096');
      expect(res.headers['content-type']).toBe('video/mp4');
      expect(res.headers['content-range']).toBeUndefined();
      const body = res.body as Buffer;
      expect(body.length).toBe(4096);
      expect(body.equals(videoFixture)).toBe(true);
    });

    it('2.3 rejects out-of-bounds, malformed, and multi-range headers with 416', async () => {
      const invalidRanges = [
        'bytes=5000-6000',
        'items=0-10',
        'bytes=0-10, 20-30',
      ];

      for (const rangeHeader of invalidRanges) {
        const res = await request(app.getHttpServer())
          .get(`/videos/${readyVideo.short_code}/stream`)
          .set('Range', rangeHeader)
          .expect(416);

        expect(res.headers['content-range']).toBe('bytes */4096');
        const body = res.body as ErrorEnvelopeBody;
        expect(body).toMatchObject({
          statusCode: 416,
          error: 'RANGE_NOT_SATISFIABLE',
          message: expect.any(String) as unknown as string,
        });
      }
    });
  });

  describe('3. GET /videos/:shortCode/download', () => {
    it('3.1 downloads READY video publicly as attachment with sanitized filename', async () => {
      const res = await request(app.getHttpServer())
        .get(`/videos/${readyVideo.short_code}/download`)
        .buffer(true)
        .parse(binaryParser)
        .expect(200);

      expect(res.headers['content-type']).toBe('video/mp4');
      expect(res.headers['content-length']).toBe('4096');
      expect(res.headers['content-disposition']).toBe(
        'attachment; filename="sample-clip.mp4"',
      );
      const body = res.body as Buffer;
      expect(body.length).toBe(4096);
      expect(body.equals(videoFixture)).toBe(true);
    });
  });

  describe('4. GET /videos/:shortCode/thumbnail', () => {
    it('4.1 serves JPEG thumbnail publicly and returns 404 THUMBNAIL_NOT_FOUND when thumbnail_key is null', async () => {
      const res = await request(app.getHttpServer())
        .get(`/videos/${readyVideo.short_code}/thumbnail`)
        .buffer(true)
        .parse(binaryParser)
        .expect(200);

      expect(res.headers['content-type']).toBe('image/jpeg');
      expect(res.headers['cache-control']).toBe('public, max-age=86400');
      expect(res.headers['content-length']).toBe(String(JPEG_FIXTURE.length));
      const body = res.body as Buffer;
      expect(body[0]).toBe(0xff);
      expect(body[1]).toBe(0xd8);
      expect(body[2]).toBe(0xff);
      expect(body.equals(JPEG_FIXTURE)).toBe(true);

      const noThumbVideo = await seedVideo({
        short_code: 'NoThumb0001',
        thumbnail_key: null,
      });

      const missingRes = await request(app.getHttpServer())
        .get(`/videos/${noThumbVideo.short_code}/thumbnail`)
        .expect(404);

      expect(missingRes.body).toMatchObject({
        statusCode: 404,
        error: 'THUMBNAIL_NOT_FOUND',
        message: expect.any(String) as unknown as string,
      });
    });
  });

  describe('5. Status Gating and Unknown Short Code Handling', () => {
    it('5.1 rejects non-READY statuses with 409 VIDEO_NOT_READY and unknown shortCodes with 404 VIDEO_NOT_FOUND across all public endpoints', async () => {
      const nonReadyVideos = await Promise.all([
        seedVideo({
          short_code: 'DraftVid001',
          status: VideoStatus.DRAFT,
          upload_id: 'draft-upload',
          thumbnail_key: null,
        }),
        seedVideo({
          short_code: 'ProcVid0001',
          status: VideoStatus.PROCESSING,
          thumbnail_key: null,
        }),
        seedVideo({
          short_code: 'FailVid0001',
          status: VideoStatus.FAILED,
          processing_error: 'Corrupt stream',
          thumbnail_key: null,
        }),
      ]);

      const endpoints = (shortCode: string) => [
        `/videos/${shortCode}`,
        `/videos/${shortCode}/stream`,
        `/videos/${shortCode}/download`,
        `/videos/${shortCode}/thumbnail`,
      ];

      for (const video of nonReadyVideos) {
        for (const path of endpoints(video.short_code)) {
          const res = await request(app.getHttpServer()).get(path).expect(409);
          expect(res.body).toMatchObject({
            statusCode: 409,
            error: 'VIDEO_NOT_READY',
            message: expect.any(String) as unknown as string,
          });
        }
      }

      for (const path of endpoints('nonexistent')) {
        const res = await request(app.getHttpServer()).get(path).expect(404);
        expect(res.body).toMatchObject({
          statusCode: 404,
          error: 'VIDEO_NOT_FOUND',
          message: expect.any(String) as unknown as string,
        });
      }
    });
  });
});
