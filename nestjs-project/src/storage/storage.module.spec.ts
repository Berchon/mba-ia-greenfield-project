import { S3Client } from '@aws-sdk/client-s3';
import { ConfigModule } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import storageConfig from '../config/storage.config';
import { INTERNAL_S3_CLIENT, PUBLIC_S3_CLIENT } from './storage.constants';
import { StorageModule } from './storage.module';
import { StorageService } from './storage.service';

describe('StorageModule', () => {
  const originalEnv = process.env;
  let moduleRef: TestingModule;

  beforeEach(async () => {
    process.env = {
      ...originalEnv,
      STORAGE_INTERNAL_ENDPOINT: 'http://minio:9000',
      STORAGE_PUBLIC_ENDPOINT: 'https://storage.example.com',
      STORAGE_ACCESS_KEY: 'test-access-key',
      STORAGE_SECRET_KEY: 'test-secret-key',
      STORAGE_REGION: 'us-east-1',
    };

    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [storageConfig],
        }),
        StorageModule,
      ],
    }).compile();
  });

  afterEach(async () => {
    if (moduleRef) {
      await moduleRef.close();
    }
    process.env = originalEnv;
  });

  it('should compile and export StorageService with distinct internal and public S3 clients', async () => {
    const storageService = moduleRef.get(StorageService);
    const internalClient = moduleRef.get<S3Client>(INTERNAL_S3_CLIENT);
    const publicClient = moduleRef.get<S3Client>(PUBLIC_S3_CLIENT);

    expect(storageService).toBeInstanceOf(StorageService);
    expect(internalClient).toBeInstanceOf(S3Client);
    expect(publicClient).toBeInstanceOf(S3Client);
    expect(internalClient).not.toBe(publicClient);

    expect(internalClient.config.forcePathStyle).toBe(true);
    expect(publicClient.config.forcePathStyle).toBe(true);

    const internalEndpoint = await internalClient.config.endpoint?.();
    const publicEndpoint = await publicClient.config.endpoint?.();
    expect(internalEndpoint?.hostname).toBe('minio');
    expect(publicEndpoint?.hostname).toBe('storage.example.com');
  });
});
