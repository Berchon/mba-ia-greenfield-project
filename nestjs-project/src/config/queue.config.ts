import { registerAs } from '@nestjs/config';

export default registerAs('queue', () => ({
  host: process.env.REDIS_HOST || 'redis',
  port: parseInt(process.env.REDIS_PORT || '6379', 10),
  prefix: process.env.BULLMQ_PREFIX?.trim() || 'bull',
  workerConcurrency: parseInt(process.env.WORKER_CONCURRENCY || '2', 10),
  ffmpegTimeoutMs: parseInt(process.env.FFMPEG_TIMEOUT_MS || '30000', 10),
  reconcileEnabled: process.env.RECONCILE_ENABLED !== 'false',
  reconcileIntervalMs: parseInt(
    process.env.RECONCILE_INTERVAL_MS || '300000',
    10,
  ),
  reconcileDraftTtlHours: parseInt(
    process.env.RECONCILE_DRAFT_TTL_HOURS || '24',
    10,
  ),
  reconcileProcessingStaleMinutes: parseInt(
    process.env.RECONCILE_PROCESSING_STALE_MINUTES || '15',
    10,
  ),
  reconcileBatchSize: parseInt(process.env.RECONCILE_BATCH_SIZE || '50', 10),
}));
