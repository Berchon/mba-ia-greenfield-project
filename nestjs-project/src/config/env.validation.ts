import * as Joi from 'joi';

export const envValidationSchema = Joi.object({
  NODE_ENV: Joi.string()
    .valid('development', 'production', 'test')
    .default('development'),
  PORT: Joi.number().port().default(3000),
  DB_HOST: Joi.string().default('db'),
  DB_PORT: Joi.number().default(5432),
  DB_USERNAME: Joi.string().required(),
  DB_PASSWORD: Joi.string().required(),
  DB_NAME: Joi.string().required(),
  JWT_SECRET: Joi.string().required(),
  JWT_REFRESH_SECRET: Joi.string().required(),
  JWT_ACCESS_EXPIRATION: Joi.string().default('15m'),
  JWT_REFRESH_EXPIRATION: Joi.string().default('7d'),
  CONFIRMATION_TOKEN_EXPIRATION_HOURS: Joi.number().default(1),
  PASSWORD_RESET_TOKEN_EXPIRATION_HOURS: Joi.number().default(1),
  APP_URL: Joi.string().uri().default('http://localhost:3000'),
  MAIL_HOST: Joi.string().default('mailpit'),
  MAIL_PORT: Joi.number().default(1025),
  MAIL_FROM: Joi.string().default('"StreamTube" <noreply@streamtube.com>'),
  SWAGGER_ENABLED: Joi.string().valid('true', 'false').default('false'),
  STORAGE_INTERNAL_ENDPOINT: Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .default('http://minio:9000'),
  STORAGE_PUBLIC_ENDPOINT: Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .optional(),
  STORAGE_ACCESS_KEY: Joi.string().required(),
  STORAGE_SECRET_KEY: Joi.string().required(),
  STORAGE_REGION: Joi.string().default('us-east-1'),
  STORAGE_VIDEOS_BUCKET: Joi.string().default('videos'),
  STORAGE_THUMBNAILS_BUCKET: Joi.string().default('thumbnails'),
  STORAGE_PRESIGN_TTL_SECONDS: Joi.number().integer().positive().default(900),
  STORAGE_PART_SIZE_BYTES: Joi.number()
    .integer()
    .min(5242880)
    .default(10485760),
  STREAM_CHUNK_BYTES: Joi.number().integer().positive().default(2097152),
  REDIS_HOST: Joi.string().default('redis'),
  REDIS_PORT: Joi.number().port().default(6379),
  BULLMQ_PREFIX: Joi.string().trim().min(1).default('bull'),
  WORKER_CONCURRENCY: Joi.number().integer().positive().default(2),
  FFMPEG_TIMEOUT_MS: Joi.number().integer().positive().default(30000),
  RECONCILE_ENABLED: Joi.string().valid('true', 'false').default('true'),
  RECONCILE_INTERVAL_MS: Joi.number().integer().positive().default(300000),
  RECONCILE_DRAFT_TTL_HOURS: Joi.number().integer().positive().default(24),
  RECONCILE_PROCESSING_STALE_MINUTES: Joi.number()
    .integer()
    .positive()
    .default(15),
  RECONCILE_BATCH_SIZE: Joi.number().integer().positive().default(50),
});
