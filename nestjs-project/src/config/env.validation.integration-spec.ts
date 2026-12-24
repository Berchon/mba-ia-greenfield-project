import { envValidationSchema } from './env.validation';

interface ValidatedEnv {
  DB_HOST: string;
  SWAGGER_ENABLED: string;
  STORAGE_INTERNAL_ENDPOINT: string;
  STORAGE_PUBLIC_ENDPOINT?: string;
  STORAGE_ACCESS_KEY: string;
  STORAGE_SECRET_KEY: string;
  STORAGE_REGION: string;
  STORAGE_VIDEOS_BUCKET: string;
  STORAGE_THUMBNAILS_BUCKET: string;
  STORAGE_PRESIGN_TTL_SECONDS: number;
  STORAGE_PART_SIZE_BYTES: number;
  STREAM_CHUNK_BYTES: number;
  REDIS_HOST: string;
  REDIS_PORT: number;
  BULLMQ_PREFIX: string;
  WORKER_CONCURRENCY: number;
  FFMPEG_TIMEOUT_MS: number;
  RECONCILE_ENABLED: string;
  RECONCILE_INTERVAL_MS: number;
  RECONCILE_DRAFT_TTL_HOURS: number;
  RECONCILE_PROCESSING_STALE_MINUTES: number;
  RECONCILE_BATCH_SIZE: number;
}

const requiredEnv = {
  DB_USERNAME: 'user',
  DB_PASSWORD: 'pass',
  DB_NAME: 'db',
  JWT_SECRET: 'secret',
  JWT_REFRESH_SECRET: 'refresh-secret',
  STORAGE_ACCESS_KEY: 'streamtube',
  STORAGE_SECRET_KEY: 'streamtube-secret',
};

const validate = (env: Record<string, string | undefined>) =>
  envValidationSchema.validate(
    { ...requiredEnv, ...env },
    { allowUnknown: true, abortEarly: false },
  );

describe('envValidationSchema — SWAGGER_ENABLED', () => {
  it('should reject SWAGGER_ENABLED with an invalid value', () => {
    const { error } = validate({ SWAGGER_ENABLED: 'invalid' });
    expect(error).toBeDefined();
    expect(error!.message).toContain('SWAGGER_ENABLED');
  });

  it('should accept SWAGGER_ENABLED=true', () => {
    const { error } = validate({ SWAGGER_ENABLED: 'true' });
    expect(error).toBeUndefined();
  });

  it('should accept SWAGGER_ENABLED=false', () => {
    const { error } = validate({ SWAGGER_ENABLED: 'false' });
    expect(error).toBeUndefined();
  });

  it('should apply default false when SWAGGER_ENABLED is not set', () => {
    const result = validate({});
    const value = result.value as ValidatedEnv;
    expect(result.error).toBeUndefined();
    expect(value.SWAGGER_ENABLED).toBe('false');
  });
});

describe('envValidationSchema — Storage and Queue', () => {
  it('should apply Docker Compose defaults when optional storage and queue vars are omitted', () => {
    const result = validate({});
    const value = result.value as ValidatedEnv;

    expect(result.error).toBeUndefined();
    expect(value.DB_HOST).toBe('db');
    expect(value.STORAGE_INTERNAL_ENDPOINT).toBe('http://minio:9000');
    expect(value.STORAGE_PUBLIC_ENDPOINT).toBeUndefined();
    expect(value.STORAGE_REGION).toBe('us-east-1');
    expect(value.STORAGE_VIDEOS_BUCKET).toBe('videos');
    expect(value.STORAGE_THUMBNAILS_BUCKET).toBe('thumbnails');
    expect(value.STORAGE_PRESIGN_TTL_SECONDS).toBe(900);
    expect(value.STORAGE_PART_SIZE_BYTES).toBe(10485760);
    expect(value.STREAM_CHUNK_BYTES).toBe(2097152);
    expect(value.REDIS_HOST).toBe('redis');
    expect(value.REDIS_PORT).toBe(6379);
    expect(value.BULLMQ_PREFIX).toBe('bull');
    expect(value.WORKER_CONCURRENCY).toBe(2);
    expect(value.FFMPEG_TIMEOUT_MS).toBe(30000);
    expect(value.RECONCILE_ENABLED).toBe('true');
    expect(value.RECONCILE_INTERVAL_MS).toBe(300000);
    expect(value.RECONCILE_DRAFT_TTL_HOURS).toBe(24);
    expect(value.RECONCILE_PROCESSING_STALE_MINUTES).toBe(15);
    expect(value.RECONCILE_BATCH_SIZE).toBe(50);
  });

  it('should coerce numeric string values for storage and queue vars', () => {
    const result = validate({
      STORAGE_PUBLIC_ENDPOINT: 'https://cdn.example.com',
      STORAGE_PRESIGN_TTL_SECONDS: '300',
      STORAGE_PART_SIZE_BYTES: '5242880',
      STREAM_CHUNK_BYTES: '1048576',
      REDIS_PORT: '6380',
      WORKER_CONCURRENCY: '4',
      FFMPEG_TIMEOUT_MS: '60000',
    });
    const value = result.value as ValidatedEnv;

    expect(result.error).toBeUndefined();
    expect(value.STORAGE_PUBLIC_ENDPOINT).toBe('https://cdn.example.com');
    expect(value.STORAGE_PRESIGN_TTL_SECONDS).toBe(300);
    expect(value.STORAGE_PART_SIZE_BYTES).toBe(5242880);
    expect(value.STREAM_CHUNK_BYTES).toBe(1048576);
    expect(value.REDIS_PORT).toBe(6380);
    expect(value.WORKER_CONCURRENCY).toBe(4);
    expect(value.FFMPEG_TIMEOUT_MS).toBe(60000);
  });

  it('should accept and trim a custom BULLMQ_PREFIX and reject whitespace-only values', () => {
    const valid = validate({ BULLMQ_PREFIX: '  bull-staging  ' });
    expect(valid.error).toBeUndefined();
    expect((valid.value as ValidatedEnv).BULLMQ_PREFIX).toBe('bull-staging');

    const blank = validate({ BULLMQ_PREFIX: '   ' });
    expect(blank.error).toBeDefined();
    expect(blank.error!.message).toContain('BULLMQ_PREFIX');
  });

  it('should reject missing required storage credentials', () => {
    const result = validate({
      STORAGE_ACCESS_KEY: undefined,
      STORAGE_SECRET_KEY: undefined,
    });

    expect(result.error).toBeDefined();
    expect(result.error!.message).toContain('STORAGE_ACCESS_KEY');
    expect(result.error!.message).toContain('STORAGE_SECRET_KEY');
  });

  it('should reject invalid storage endpoint URLs and non-http schemes', () => {
    const result = validate({
      STORAGE_INTERNAL_ENDPOINT: 'not-a-url',
      STORAGE_PUBLIC_ENDPOINT: 'ftp://minio:9000',
    });

    expect(result.error).toBeDefined();
    expect(result.error!.message).toContain('STORAGE_INTERNAL_ENDPOINT');
    expect(result.error!.message).toContain('STORAGE_PUBLIC_ENDPOINT');
  });

  it('should reject invalid REDIS_PORT and out-of-range numeric settings', () => {
    const result = validate({
      REDIS_PORT: '70000',
      STORAGE_PART_SIZE_BYTES: '1024',
      STORAGE_PRESIGN_TTL_SECONDS: '0',
      STREAM_CHUNK_BYTES: '-1',
      WORKER_CONCURRENCY: '0',
      FFMPEG_TIMEOUT_MS: 'abc',
    });

    expect(result.error).toBeDefined();
    expect(result.error!.message).toContain('REDIS_PORT');
    expect(result.error!.message).toContain('STORAGE_PART_SIZE_BYTES');
    expect(result.error!.message).toContain('STORAGE_PRESIGN_TTL_SECONDS');
    expect(result.error!.message).toContain('STREAM_CHUNK_BYTES');
    expect(result.error!.message).toContain('WORKER_CONCURRENCY');
    expect(result.error!.message).toContain('FFMPEG_TIMEOUT_MS');
  });

  it('should coerce valid RECONCILE_* values and reject invalid values or non-positive bounds', () => {
    const valid = validate({
      RECONCILE_ENABLED: 'false',
      RECONCILE_INTERVAL_MS: '60000',
      RECONCILE_DRAFT_TTL_HOURS: '12',
      RECONCILE_PROCESSING_STALE_MINUTES: '30',
      RECONCILE_BATCH_SIZE: '100',
    });
    const value = valid.value as ValidatedEnv;

    expect(valid.error).toBeUndefined();
    expect(value.RECONCILE_ENABLED).toBe('false');
    expect(value.RECONCILE_INTERVAL_MS).toBe(60000);
    expect(value.RECONCILE_DRAFT_TTL_HOURS).toBe(12);
    expect(value.RECONCILE_PROCESSING_STALE_MINUTES).toBe(30);
    expect(value.RECONCILE_BATCH_SIZE).toBe(100);

    const invalid = validate({
      RECONCILE_ENABLED: 'yes',
      RECONCILE_INTERVAL_MS: '0',
      RECONCILE_DRAFT_TTL_HOURS: '-5',
      RECONCILE_PROCESSING_STALE_MINUTES: '1.5',
      RECONCILE_BATCH_SIZE: 'abc',
    });

    expect(invalid.error).toBeDefined();
    expect(invalid.error!.message).toContain('RECONCILE_ENABLED');
    expect(invalid.error!.message).toContain('RECONCILE_INTERVAL_MS');
    expect(invalid.error!.message).toContain('RECONCILE_DRAFT_TTL_HOURS');
    expect(invalid.error!.message).toContain(
      'RECONCILE_PROCESSING_STALE_MINUTES',
    );
    expect(invalid.error!.message).toContain('RECONCILE_BATCH_SIZE');
  });
});
