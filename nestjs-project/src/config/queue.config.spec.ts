import { ConfigModule, type ConfigType } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import queueConfig from './queue.config';

const loadConfig = async (
  prefix?: string,
): Promise<ConfigType<typeof queueConfig>> => {
  if (prefix !== undefined) {
    process.env.BULLMQ_PREFIX = prefix;
  } else {
    delete process.env.BULLMQ_PREFIX;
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
  const originalPrefix = process.env.BULLMQ_PREFIX;

  afterEach(() => {
    if (originalPrefix === undefined) {
      delete process.env.BULLMQ_PREFIX;
    } else {
      process.env.BULLMQ_PREFIX = originalPrefix;
    }
  });

  it('should default prefix to "bull" when BULLMQ_PREFIX is not set', async () => {
    const config = await loadConfig();
    expect(config.prefix).toBe('bull');
  });

  it('should trim surrounding whitespace from BULLMQ_PREFIX', async () => {
    const config = await loadConfig('  bull-custom  ');
    expect(config.prefix).toBe('bull-custom');
  });

  it('should fall back to "bull" when BULLMQ_PREFIX is whitespace-only', async () => {
    const config = await loadConfig('   ');
    expect(config.prefix).toBe('bull');
  });
});
