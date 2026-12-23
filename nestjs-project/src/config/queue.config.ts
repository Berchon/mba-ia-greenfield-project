import { registerAs } from '@nestjs/config';

export default registerAs('queue', () => ({
  host: process.env.REDIS_HOST || 'redis',
  port: parseInt(process.env.REDIS_PORT || '6379', 10),
  prefix: process.env.BULLMQ_PREFIX?.trim() || 'bull',
  workerConcurrency: parseInt(process.env.WORKER_CONCURRENCY || '2', 10),
  ffmpegTimeoutMs: parseInt(process.env.FFMPEG_TIMEOUT_MS || '30000', 10),
}));
