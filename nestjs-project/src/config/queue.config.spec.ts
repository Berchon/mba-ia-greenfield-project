import { ConfigModule, type ConfigType } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import queueConfig from './queue.config';

const MANAGED_ENV_KEYS = [
  'BULLMQ_PREFIX',
  'RECONCILE_ENABLED',
  'RECONCILE_INTERVAL_MS',
  'RECONCILE_DRAFT_TTL_HOURS',
  'RECONCILE_PROCESSING_STALE_MINUTES',
  'RECONCILE_BATCH_SIZE',
] as const;

const loadConfig = async (
  overrides: Partial<Record<(typeof MANAGED_ENV_KEYS)[number], string>> = {},
): Promise<ConfigType<typeof queueConfig>> => {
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
      ConfigModule.forRoot({ ignoreEnvFile: true, load: [queueConfig] }),
    ],
  }).compile();

  const config = module.get<ConfigType<typeof queueConfig>>(queueConfig.KEY);
  await module.close();
  return config;
};

describe('queueConfig', () => {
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

  it('should default prefix to "bull" when BULLMQ_PREFIX is not set', async () => {
    const config = await loadConfig();
    expect(config.prefix).toBe('bull');
  });

  it('should trim surrounding whitespace from BULLMQ_PREFIX', async () => {
    const config = await loadConfig({ BULLMQ_PREFIX: '  bull-custom  ' });
    expect(config.prefix).toBe('bull-custom');
  });

  it('should fall back to "bull" when BULLMQ_PREFIX is whitespace-only', async () => {
    const config = await loadConfig({ BULLMQ_PREFIX: '   ' });
    expect(config.prefix).toBe('bull');
  });

  it('should apply reconciliation defaults when RECONCILE_* vars are unset', async () => {
    const config = await loadConfig();

    expect(config.reconcileEnabled).toBe(true);
    expect(config.reconcileIntervalMs).toBe(300000);
    expect(config.reconcileDraftTtlHours).toBe(24);
    expect(config.reconcileProcessingStaleMinutes).toBe(15);
    expect(config.reconcileBatchSize).toBe(50);
  });

  it('should parse RECONCILE_ENABLED boolean string and numeric RECONCILE_* overrides', async () => {
    const disabled = await loadConfig({
      RECONCILE_ENABLED: 'false',
      RECONCILE_INTERVAL_MS: '60000',
      RECONCILE_DRAFT_TTL_HOURS: '12',
      RECONCILE_PROCESSING_STALE_MINUTES: '30',
      RECONCILE_BATCH_SIZE: '25',
    });

    expect(disabled.reconcileEnabled).toBe(false);
    expect(disabled.reconcileIntervalMs).toBe(60000);
    expect(disabled.reconcileDraftTtlHours).toBe(12);
    expect(disabled.reconcileProcessingStaleMinutes).toBe(30);
    expect(disabled.reconcileBatchSize).toBe(25);

    const enabled = await loadConfig({ RECONCILE_ENABLED: 'true' });
    expect(enabled.reconcileEnabled).toBe(true);
  });
});
