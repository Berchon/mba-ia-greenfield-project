import { ConfigModule, type ConfigType } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { randomUUID } from 'crypto';
import storageConfig from '../config/storage.config';
import {
  buildThumbnailStorageKey,
  buildVideoStorageKey,
} from './storage.constants';
import { StorageModule } from './storage.module';
import { StorageService } from './storage.service';

const FIVE_MIB = 5 * 1024 * 1024;

describe('StorageService (integration — MinIO)', () => {
  let moduleRef: TestingModule;
  let storageService: StorageService;
  const videosBucket = process.env.STORAGE_VIDEOS_BUCKET || 'videos';
  const thumbnailsBucket =
    process.env.STORAGE_THUMBNAILS_BUCKET || 'thumbnails';
  const createdObjects: { bucket: string; key: string }[] = [];

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [storageConfig],
        }),
        StorageModule,
      ],
    }).compile();

    storageService = moduleRef.get(StorageService);
  });

  afterAll(async () => {
    for (const obj of createdObjects) {
      await storageService.deleteObject(obj).catch(() => undefined);
    }
    if (moduleRef) {
      await moduleRef.close();
    }
  });

  it('completes full multipart upload lifecycle (create, presign PUT, listParts, complete, headObject, Range stream)', async () => {
    const channelId = randomUUID();
    const videoId = randomUUID();
    const key = buildVideoStorageKey(channelId, videoId, 'mp4');
    createdObjects.push({ bucket: videosBucket, key });

    const { uploadId } = await storageService.createMultipartUpload({
      bucket: videosBucket,
      key,
      contentType: 'video/mp4',
    });
    expect(uploadId).toBeTruthy();

    const part1Bytes = Buffer.alloc(FIVE_MIB, 'A');
    const part2Bytes = Buffer.from('0123456789tail-bytes');

    const part1Presign = await storageService.getPresignedUploadPartUrl({
      bucket: videosBucket,
      key,
      uploadId,
      partNumber: 1,
    });
    const part2Presign = await storageService.getPresignedUploadPartUrl({
      bucket: videosBucket,
      key,
      uploadId,
      partNumber: 2,
    });

    const expectedPublicOrigin = new URL(
      process.env.STORAGE_PUBLIC_ENDPOINT ||
        process.env.STORAGE_INTERNAL_ENDPOINT ||
        'http://minio:9000',
    ).origin;
    const part1Url = new URL(part1Presign.url);
    expect(part1Url.origin).toBe(expectedPublicOrigin);
    expect(part1Url.searchParams.has('x-amz-checksum-crc32')).toBe(false);
    expect(part1Url.searchParams.has('x-amz-sdk-checksum-algorithm')).toBe(
      false,
    );

    const put1 = await fetch(part1Presign.url, {
      method: 'PUT',
      body: part1Bytes,
    });
    expect(put1.status).toBe(200);
    const etag1 = put1.headers.get('etag');
    expect(etag1).toBeTruthy();

    const put2 = await fetch(part2Presign.url, {
      method: 'PUT',
      body: part2Bytes,
    });
    expect(put2.status).toBe(200);
    const etag2 = put2.headers.get('etag');
    expect(etag2).toBeTruthy();

    const listedParts = await storageService.listParts({
      bucket: videosBucket,
      key,
      uploadId,
    });
    expect(listedParts).toEqual([
      { partNumber: 1, etag: etag1, size: part1Bytes.length },
      { partNumber: 2, etag: etag2, size: part2Bytes.length },
    ]);

    await storageService.completeMultipartUpload({
      bucket: videosBucket,
      key,
      uploadId,
      parts: [
        { partNumber: 1, etag: etag1! },
        { partNumber: 2, etag: etag2! },
      ],
    });

    const head = await storageService.headObject({ bucket: videosBucket, key });
    expect(head.contentLength).toBe(part1Bytes.length + part2Bytes.length);

    const rangeResult = await storageService.getObjectStream({
      bucket: videosBucket,
      key,
      range: 'bytes=0-9',
    });
    const chunks: Buffer[] = [];
    for await (const chunk of rangeResult.body as AsyncIterable<
      Buffer | Uint8Array
    >) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const received = Buffer.concat(chunks);
    expect(received.toString('utf8')).toBe('AAAAAAAAAA');
    expect(received.length).toBe(10);

    const streamToDestroy = await storageService.getObjectStream({
      bucket: videosBucket,
      key,
      range: 'bytes=0-9',
    });
    streamToDestroy.body.destroy();
    expect(streamToDestroy.body.destroyed).toBe(true);
  }, 30000);

  it('aborts an in-progress multipart upload so subsequent complete fails', async () => {
    const channelId = randomUUID();
    const videoId = randomUUID();
    const key = buildVideoStorageKey(channelId, videoId, 'mp4');

    const { uploadId } = await storageService.createMultipartUpload({
      bucket: videosBucket,
      key,
      contentType: 'video/mp4',
    });

    const partPresign = await storageService.getPresignedUploadPartUrl({
      bucket: videosBucket,
      key,
      uploadId,
      partNumber: 1,
    });
    const putResponse = await fetch(partPresign.url, {
      method: 'PUT',
      body: Buffer.from('abort-me'),
    });
    expect(putResponse.status).toBe(200);
    const etag = putResponse.headers.get('etag')!;

    await storageService.abortMultipartUpload({
      bucket: videosBucket,
      key,
      uploadId,
    });

    await expect(
      storageService.completeMultipartUpload({
        bucket: videosBucket,
        key,
        uploadId,
        parts: [{ partNumber: 1, etag }],
      }),
    ).rejects.toThrow();
  }, 30000);

  it('uploads a JPEG thumbnail and serves it via internal presigned GET URL', async () => {
    const channelId = randomUUID();
    const videoId = randomUUID();
    const key = buildThumbnailStorageKey(channelId, videoId);
    createdObjects.push({ bucket: thumbnailsBucket, key });

    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    await storageService.putObject({
      bucket: thumbnailsBucket,
      key,
      body: jpegBytes,
      contentType: 'image/jpeg',
      contentLength: jpegBytes.length,
    });

    const { url, expiresIn } = await storageService.getInternalPresignedGetUrl({
      bucket: thumbnailsBucket,
      key,
    });
    expect(expiresIn).toBeGreaterThan(0);

    const expectedInternalOrigin = new URL(
      process.env.STORAGE_INTERNAL_ENDPOINT || 'http://minio:9000',
    ).origin;
    expect(new URL(url).origin).toBe(expectedInternalOrigin);

    const getResponse = await fetch(url);
    expect(getResponse.status).toBe(200);
    const downloaded = Buffer.from(await getResponse.arrayBuffer());
    expect(downloaded.equals(jpegBytes)).toBe(true);
  }, 30000);

  it('accepts direct SigV4 PUT and serves CORS headers on http://minio.localhost:9000', async () => {
    const publicEndpoint = 'http://minio.localhost:9000';
    const baseConfig = moduleRef.get<ConfigType<typeof storageConfig>>(
      storageConfig.KEY,
    );
    const corsModuleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [storageConfig],
        }),
        StorageModule,
      ],
    })
      .overrideProvider(storageConfig.KEY)
      .useValue({
        ...baseConfig,
        publicEndpoint,
      })
      .compile();

    const corsStorage = corsModuleRef.get(StorageService);
    const key = buildVideoStorageKey(randomUUID(), randomUUID(), 'mp4');
    const configuredOrigins = (
      process.env.MINIO_API_CORS_ALLOW_ORIGIN || 'http://localhost:3001'
    )
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean);
    const isWildcard = configuredOrigins.includes('*');
    const origin =
      configuredOrigins[0] === '*'
        ? 'http://localhost:3001'
        : configuredOrigins[0];
    const isAllowedOrigin = (value: string | null) =>
      value === origin || (isWildcard && value === '*');

    let uploadId: string | undefined;
    try {
      const created = await corsStorage.createMultipartUpload({
        bucket: videosBucket,
        key,
        contentType: 'video/mp4',
      });
      uploadId = created.uploadId;

      const partPresign = await corsStorage.getPresignedUploadPartUrl({
        bucket: videosBucket,
        key,
        uploadId,
        partNumber: 1,
      });
      expect(new URL(partPresign.url).origin).toBe(publicEndpoint);

      for (const method of ['PUT', 'GET', 'HEAD']) {
        const preflight = await fetch(partPresign.url, {
          method: 'OPTIONS',
          headers: {
            Origin: origin,
            'Access-Control-Request-Method': method,
            ...(method === 'PUT'
              ? { 'Access-Control-Request-Headers': 'content-type' }
              : {}),
          },
        });
        expect([200, 204]).toContain(preflight.status);
        expect(
          isAllowedOrigin(preflight.headers.get('access-control-allow-origin')),
        ).toBe(true);

        const allowedMethods = (
          preflight.headers.get('access-control-allow-methods') ?? ''
        )
          .split(',')
          .map((value) => value.trim().toUpperCase());
        expect(allowedMethods).toContain(method);
      }

      if (!isWildcard) {
        const disallowedPreflight = await fetch(partPresign.url, {
          method: 'OPTIONS',
          headers: {
            Origin: 'https://disallowed.example',
            'Access-Control-Request-Method': 'PUT',
          },
        });
        expect(
          disallowedPreflight.headers.get('access-control-allow-origin'),
        ).toBeNull();
      }

      const putResponse = await fetch(partPresign.url, {
        method: 'PUT',
        headers: {
          Origin: origin,
          'Content-Type': 'video/mp4',
        },
        body: Buffer.from('minio-localhost-cors-check'),
      });
      expect(putResponse.status).toBe(200);
      expect(putResponse.headers.get('etag')).toBeTruthy();

      expect(
        isAllowedOrigin(putResponse.headers.get('access-control-allow-origin')),
      ).toBe(true);

      const exposedHeaders = (
        putResponse.headers.get('access-control-expose-headers') ?? ''
      )
        .split(',')
        .map((header) => header.trim().toLowerCase());
      expect(exposedHeaders).toContain('etag');
    } finally {
      if (uploadId) {
        await corsStorage
          .abortMultipartUpload({ bucket: videosBucket, key, uploadId })
          .catch(() => undefined);
      }
      await corsModuleRef.close();
    }
  }, 30000);
});
