import { ConfigModule, type ConfigType } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import storageConfig from './storage.config';

const MANAGED_ENV_KEYS = [
  'STORAGE_INTERNAL_ENDPOINT',
  'STORAGE_PUBLIC_ENDPOINT',
  'STORAGE_ACCESS_KEY',
  'STORAGE_SECRET_KEY',
  'STORAGE_REGION',
  'STORAGE_VIDEOS_BUCKET',
  'STORAGE_THUMBNAILS_BUCKET',
  'STORAGE_PRESIGN_TTL_SECONDS',
  'STORAGE_PART_SIZE_BYTES',
  'STREAM_CHUNK_BYTES',
] as const;

const loadConfig = async (
  overrides: Partial<Record<(typeof MANAGED_ENV_KEYS)[number], string>> = {},
): Promise<ConfigType<typeof storageConfig>> => {
  for (const key of MANAGED_ENV_KEYS) {
    const value = overrides[key];
    if (value !== undefined) {
      process.env[key] = value;
    } else {
      delete process.env[key];
    }
  }

  const module = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({ ignoreEnvFile: true, load: [storageConfig] }),
    ],
  }).compile();

  const config = module.get<ConfigType<typeof storageConfig>>(
    storageConfig.KEY,
  );
  await module.close();
  return config;
};

describe('storageConfig', () => {
  const originalEnv: Partial<
    Record<(typeof MANAGED_ENV_KEYS)[number], string | undefined>
  > = {};

  beforeAll(() => {
    for (const key of MANAGED_ENV_KEYS) {
      originalEnv[key] = process.env[key];
    }
  });

  afterEach(() => {
    for (const key of MANAGED_ENV_KEYS) {
      const value = originalEnv[key];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  it('should apply default endpoints, buckets, region, and numeric settings', async () => {
    const config = await loadConfig({
      STORAGE_ACCESS_KEY: 'minioadmin',
      STORAGE_SECRET_KEY: 'minioadmin-secret',
    });

    expect(config.internalEndpoint).toBe('http://minio:9000');
    expect(config.publicEndpoint).toBe('http://minio:9000');
    expect(config.accessKey).toBe('minioadmin');
    expect(config.secretKey).toBe('minioadmin-secret');
    expect(config.region).toBe('us-east-1');
    expect(config.videosBucket).toBe('videos');
    expect(config.thumbnailsBucket).toBe('thumbnails');
    expect(config.presignTtlSeconds).toBe(900);
    expect(config.partSizeBytes).toBe(10485760);
    expect(config.streamChunkBytes).toBe(2097152);
  });

  it('should fall back publicEndpoint to STORAGE_INTERNAL_ENDPOINT when omitted', async () => {
    const config = await loadConfig({
      STORAGE_INTERNAL_ENDPOINT: 'http://internal-s3:9000',
      STORAGE_ACCESS_KEY: 'test-key',
      STORAGE_SECRET_KEY: 'test-secret',
    });

    expect(config.internalEndpoint).toBe('http://internal-s3:9000');
    expect(config.publicEndpoint).toBe('http://internal-s3:9000');
  });

  it('should preserve explicit STORAGE_PUBLIC_ENDPOINT when configured', async () => {
    const config = await loadConfig({
      STORAGE_INTERNAL_ENDPOINT: 'http://minio:9000',
      STORAGE_PUBLIC_ENDPOINT: 'http://minio.localhost:9000',
      STORAGE_ACCESS_KEY: 'test-key',
      STORAGE_SECRET_KEY: 'test-secret',
    });

    expect(config.internalEndpoint).toBe('http://minio:9000');
    expect(config.publicEndpoint).toBe('http://minio.localhost:9000');
  });

  it('should coerce numeric env vars and apply custom bucket and region overrides', async () => {
    const config = await loadConfig({
      STORAGE_ACCESS_KEY: 'key-1',
      STORAGE_SECRET_KEY: 'secret-1',
      STORAGE_REGION: 'sa-east-1',
      STORAGE_VIDEOS_BUCKET: 'custom-videos',
      STORAGE_THUMBNAILS_BUCKET: 'custom-thumbnails',
      STORAGE_PRESIGN_TTL_SECONDS: '300',
      STORAGE_PART_SIZE_BYTES: '67108864',
      STREAM_CHUNK_BYTES: '4194304',
    });

    expect(config.region).toBe('sa-east-1');
    expect(config.videosBucket).toBe('custom-videos');
    expect(config.thumbnailsBucket).toBe('custom-thumbnails');
    expect(config.presignTtlSeconds).toBe(300);
    expect(config.partSizeBytes).toBe(67108864);
    expect(config.streamChunkBytes).toBe(4194304);
  });
});
