import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListPartsCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { ConfigType } from '@nestjs/config';
import { Readable } from 'stream';
import storageConfig from '../config/storage.config';
import {
  buildThumbnailStorageKey,
  buildVideoStorageKey,
} from './storage.constants';
import { StorageService } from './storage.service';

jest.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: jest.fn(),
}));

const mockedGetSignedUrl = getSignedUrl as jest.MockedFunction<
  typeof getSignedUrl
>;

describe('storage.constants key builders', () => {
  it('buildVideoStorageKey builds deterministic key and normalizes extension', () => {
    expect(buildVideoStorageKey('chan-1', 'vid-1', 'mp4')).toBe(
      'chan-1/vid-1/original.mp4',
    );
    expect(buildVideoStorageKey('chan-1', 'vid-1', '.WEBM')).toBe(
      'chan-1/vid-1/original.webm',
    );
  });

  it('buildThumbnailStorageKey builds deterministic JPEG key', () => {
    expect(buildThumbnailStorageKey('chan-1', 'vid-1')).toBe(
      'chan-1/vid-1/thumbnail.jpg',
    );
  });
});

describe('StorageService', () => {
  let internalClient: { send: jest.Mock; destroy: jest.Mock };
  let publicClient: { send: jest.Mock; destroy: jest.Mock };
  let config: ConfigType<typeof storageConfig>;
  let service: StorageService;

  beforeEach(() => {
    internalClient = { send: jest.fn(), destroy: jest.fn() };
    publicClient = { send: jest.fn(), destroy: jest.fn() };
    config = {
      internalEndpoint: 'http://minio:9000',
      publicEndpoint: 'https://cdn.example.com',
      accessKey: 'access',
      secretKey: 'secret',
      region: 'us-east-1',
      videosBucket: 'videos',
      thumbnailsBucket: 'thumbnails',
      presignTtlSeconds: 900,
      partSizeBytes: 10485760,
      streamChunkBytes: 2097152,
    };
    mockedGetSignedUrl.mockReset();

    service = new StorageService(
      internalClient as unknown as S3Client,
      publicClient as unknown as S3Client,
      config,
    );
  });

  it('routes getPresignedUploadPartUrl to PUBLIC_S3_CLIENT with default TTL', async () => {
    mockedGetSignedUrl.mockResolvedValue('https://cdn.example.com/signed-put');

    const result = await service.getPresignedUploadPartUrl({
      bucket: 'videos',
      key: 'c/v/original.mp4',
      uploadId: 'up-1',
      partNumber: 2,
    });

    expect(result).toEqual({
      url: 'https://cdn.example.com/signed-put',
      expiresIn: 900,
    });
    expect(mockedGetSignedUrl).toHaveBeenCalledTimes(1);
    const [client, command, options] = mockedGetSignedUrl.mock.calls[0];
    expect(client).toBe(publicClient);
    expect(command).toBeInstanceOf(UploadPartCommand);
    expect(options).toEqual({ expiresIn: 900 });
  });

  it('routes getInternalPresignedGetUrl to INTERNAL_S3_CLIENT', async () => {
    mockedGetSignedUrl.mockResolvedValue('http://minio:9000/signed-get');

    const result = await service.getInternalPresignedGetUrl({
      bucket: 'videos',
      key: 'c/v/original.mp4',
      expiresIn: 300,
    });

    expect(result).toEqual({
      url: 'http://minio:9000/signed-get',
      expiresIn: 300,
    });
    expect(mockedGetSignedUrl).toHaveBeenCalledTimes(1);
    const [client, command, options] = mockedGetSignedUrl.mock.calls[0];
    expect(client).toBe(internalClient);
    expect(command).toBeInstanceOf(GetObjectCommand);
    expect(options).toEqual({ expiresIn: 300 });
  });

  it('createMultipartUpload sends CreateMultipartUploadCommand to internal client', async () => {
    internalClient.send.mockResolvedValue({ UploadId: 'upload-123' });

    const result = await service.createMultipartUpload({
      bucket: 'videos',
      key: 'c/v/original.mp4',
      contentType: 'video/mp4',
    });

    expect(result).toEqual({ uploadId: 'upload-123' });
    expect(internalClient.send).toHaveBeenCalledWith(
      expect.any(CreateMultipartUploadCommand),
    );
    expect(publicClient.send).not.toHaveBeenCalled();
  });

  it('createMultipartUpload throws if S3 omits UploadId', async () => {
    internalClient.send.mockResolvedValue({});

    await expect(
      service.createMultipartUpload({
        bucket: 'videos',
        key: 'c/v/original.mp4',
        contentType: 'video/mp4',
      }),
    ).rejects.toThrow('UploadId');
  });

  it('listParts paginates truncated ListParts responses', async () => {
    internalClient.send
      .mockResolvedValueOnce({
        IsTruncated: true,
        NextPartNumberMarker: '1',
        Parts: [{ PartNumber: 1, ETag: '"e1"', Size: 5242880 }],
      })
      .mockResolvedValueOnce({
        IsTruncated: false,
        Parts: [{ PartNumber: 2, ETag: '"e2"', Size: 1024 }],
      });

    const parts = await service.listParts({
      bucket: 'videos',
      key: 'c/v/original.mp4',
      uploadId: 'upload-123',
    });

    expect(parts).toEqual([
      { partNumber: 1, etag: '"e1"', size: 5242880 },
      { partNumber: 2, etag: '"e2"', size: 1024 },
    ]);
    expect(internalClient.send).toHaveBeenCalledTimes(2);
    expect(internalClient.send).toHaveBeenNthCalledWith(
      1,
      expect.any(ListPartsCommand),
    );
  });

  it('completeMultipartUpload sorts parts ascending by partNumber', async () => {
    internalClient.send.mockResolvedValue({
      ETag: '"combined"',
      Location: 'http://minio:9000/videos/c/v/original.mp4',
    });

    const result = await service.completeMultipartUpload({
      bucket: 'videos',
      key: 'c/v/original.mp4',
      uploadId: 'upload-123',
      parts: [
        { partNumber: 2, etag: '"e2"' },
        { partNumber: 1, etag: '"e1"' },
      ],
    });

    expect(result).toEqual({
      etag: '"combined"',
      location: 'http://minio:9000/videos/c/v/original.mp4',
    });
    const [sentCommand] = internalClient.send.mock.calls[0] as [
      CompleteMultipartUploadCommand,
    ];
    expect(sentCommand.input.MultipartUpload?.Parts).toEqual([
      { PartNumber: 1, ETag: '"e1"' },
      { PartNumber: 2, ETag: '"e2"' },
    ]);
  });

  it('abortMultipartUpload sends AbortMultipartUploadCommand to internal client', async () => {
    internalClient.send.mockResolvedValue({});

    await service.abortMultipartUpload({
      bucket: 'videos',
      key: 'c/v/original.mp4',
      uploadId: 'upload-123',
    });

    expect(internalClient.send).toHaveBeenCalledWith(
      expect.any(AbortMultipartUploadCommand),
    );
  });

  it('putObject sends PutObjectCommand to internal client', async () => {
    internalClient.send.mockResolvedValue({ ETag: '"thumb-etag"' });

    const result = await service.putObject({
      bucket: 'thumbnails',
      key: 'c/v/thumbnail.jpg',
      body: Buffer.from('jpeg-data'),
      contentType: 'image/jpeg',
    });

    expect(result).toEqual({ etag: '"thumb-etag"' });
    expect(internalClient.send).toHaveBeenCalledWith(
      expect.any(PutObjectCommand),
    );
  });

  it('headObject returns contentLength, contentType, and etag', async () => {
    internalClient.send.mockResolvedValue({
      ContentLength: 2048,
      ContentType: 'video/mp4',
      ETag: '"obj-etag"',
    });

    const result = await service.headObject({
      bucket: 'videos',
      key: 'c/v/original.mp4',
    });

    expect(result).toEqual({
      contentLength: 2048,
      contentType: 'video/mp4',
      etag: '"obj-etag"',
    });
    expect(internalClient.send).toHaveBeenCalledWith(
      expect.any(HeadObjectCommand),
    );
  });

  it('getObjectStream passes Range header and returns Readable body', async () => {
    const stream = Readable.from(Buffer.from('0123456789'));
    internalClient.send.mockResolvedValue({
      Body: stream,
      ContentLength: 10,
      ContentRange: 'bytes 0-9/100',
      ContentType: 'video/mp4',
      ETag: '"obj-etag"',
    });

    const result = await service.getObjectStream({
      bucket: 'videos',
      key: 'c/v/original.mp4',
      range: 'bytes=0-9',
    });

    expect(result.body).toBe(stream);
    expect(result.contentLength).toBe(10);
    expect(result.contentRange).toBe('bytes 0-9/100');
    const [sentCommand] = internalClient.send.mock.calls[0] as [
      GetObjectCommand,
    ];
    expect(sentCommand.input.Range).toBe('bytes=0-9');
  });

  it('getObjectStream throws if response Body is not a Readable stream', async () => {
    internalClient.send.mockResolvedValue({ Body: null });

    await expect(
      service.getObjectStream({
        bucket: 'videos',
        key: 'c/v/original.mp4',
      }),
    ).rejects.toThrow('Readable stream');
  });

  it('deleteObject sends DeleteObjectCommand to internal client', async () => {
    internalClient.send.mockResolvedValue({});

    await service.deleteObject({
      bucket: 'videos',
      key: 'c/v/original.mp4',
    });

    expect(internalClient.send).toHaveBeenCalledWith(
      expect.any(DeleteObjectCommand),
    );
  });

  it('onModuleDestroy destroys both internal and public clients', () => {
    service.onModuleDestroy();

    expect(internalClient.destroy).toHaveBeenCalledTimes(1);
    expect(publicClient.destroy).toHaveBeenCalledTimes(1);
  });
});
