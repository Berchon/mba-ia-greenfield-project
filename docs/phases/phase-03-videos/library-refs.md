---
libs:
  "@nestjs/bullmq":
    version: "^12.x"
    context7_id: "/nestjs/bull"
    fetched_at: "2026-12-21T17:33:00-03:00"
  "bullmq":
    version: "^6.x"
    context7_id: "/taskforcesh/bullmq"
    fetched_at: "2026-12-22T20:38:00-03:00"
  "@aws-sdk/client-s3":
    version: "^3.x"
    context7_id: "/aws/aws-sdk-js-v3"
    fetched_at: "2026-12-21T17:33:00-03:00"
  "@aws-sdk/s3-request-presigner":
    version: "^3.x"
    context7_id: "/aws/aws-sdk-js-v3"
    fetched_at: "2026-12-21T17:33:00-03:00"
sources_mtime:
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-21T17:41:10-03:00"
---

# Library References

### @nestjs/bullmq

- **Async root registration (`BullModule.forRootAsync`):** Registers BullMQ globally with async factory configuration (compatible with NestJS 11 and Phase 01's `registerAs()` / `ConfigType` DI pattern):
  ```typescript
  BullModule.forRootAsync({
    imports: [ConfigModule],
    inject: [queueConfig.KEY],
    useFactory: (config: ConfigType<typeof queueConfig>) => ({
      connection: {
        host: config.host, // Docker Compose service name (e.g. 'redis')
        port: config.port,
      },
    }),
  })
  ```
- **Queue registration & producer injection:** Register named queues with `BullModule.registerQueue({ name: VIDEO_PROCESSING_QUEUE })` and inject the `Queue` instance via `@InjectQueue(VIDEO_PROCESSING_QUEUE)`.
- **Worker processors (`@Processor` + `WorkerHost`):** Consumer classes must be decorated with `@Processor(queueName, { concurrency })` and extend `WorkerHost`, implementing `abstract process(job: Job<T>, token?: string): Promise<any>`.
  - `this.worker` getter throws if accessed before `onModuleInit` registration (safe in `onApplicationBootstrap()`).
- **Worker lifecycle events (`@OnWorkerEvent`):** Attach method listeners for BullMQ `WorkerListener` events (`'active'`, `'completed'`, `'failed'`, `'error'`, `'stalled'`, etc.) inside the `@Processor` class.

### bullmq

- **v6 compatibility note (`SI-03.3`):** `package.json` installs `bullmq@^6.9.0` alongside `@nestjs/bullmq@^12.1.0` (`peerDependencies: bullmq@^6.0.0`) and `ioredis` (optional peer in BullMQ v6, required when passing connection options `{ host, port }`). Context7 confirmed `jobId`, `delay`, `attempts`, `backoff`, `removeOnFail`, and `removeOnComplete` remain valid v6 job options. Because `@nestjs/bullmq@12.x` and `@nestjs/bull-shared@12.x` ship ESM (`"type": "module"`), Jest requires `transformIgnorePatterns: ["/node_modules/(?!(@nestjs/bullmq|@nestjs/bull-shared)/)"]`.
- **Retries & exponential backoff:** Configure `attempts` and `backoff` either per job (`queue.add(name, data, { attempts: 3, backoff: { type: 'exponential', delay: 1000 } })`) or on the queue's `defaultJobOptions`. Without `attempts`, failed jobs are not retried; without `backoff`, retries fire immediately.
- **Permanent failure classification (`UnrecoverableError`):** Throw `new UnrecoverableError(reason)` inside `process(job)` to immediately move the job to the `failed` set without consuming remaining retry attempts (used in Phase 03 for corrupt/invalid media files per `TD-07`).
- **Retry accounting:** BullMQ increments `job.attemptsMade += 1` *after* `moveToFailed` / `moveToCompleted`, so during execution of attempt `k`, `job.attemptsMade` is `k - 1`.

### @aws-sdk/client-s3

- **Custom S3-compatible endpoint (MinIO / Docker):** Construct `new S3Client({ endpoint, region, forcePathStyle: true, credentials: { accessKeyId, secretAccessKey } })`. `forcePathStyle: true` (renamed from v2 `s3ForcePathStyle`) places the bucket name in the URL path instead of a subdomain, required for MinIO and Docker Compose service hostnames.
- **Dual-endpoint pattern (`TD-02`):** Instantiate two `S3Client` instances inside `StorageModule`: an internal client pointed at the Docker Compose service name (e.g., `http://minio:9000`) for API/worker commands, and a public-signing client pointed at the external/browser-reachable endpoint for presigning client upload URLs so SigV4 `Host` headers match.
- **Multipart upload commands (`TD-04`):**
  - `CreateMultipartUploadCommand({ Bucket, Key, ContentType })` → returns `UploadId`.
  - `UploadPartCommand({ Bucket, Key, UploadId, PartNumber })` → presigned per part for direct client upload.
  - `CompleteMultipartUploadCommand({ Bucket, Key, UploadId, MultipartUpload: { Parts } })` → finalizes object.
  - `AbortMultipartUploadCommand({ Bucket, Key, UploadId })` → aborts incomplete upload.
- **Streaming & download (`GetObjectCommand`, `TD-09`) — socket exhaustion rule:** `GetObjectCommand({ Bucket, Key, Range })` returns a byte stream in `response.Body` (Node.js `Readable`). **Every streaming response must be consumed to completion (piped/buffered) OR explicitly discarded via `body.destroy()`** (e.g., on client abort/`res.on('close')`), otherwise sockets stay open and cause socket exhaustion / memory leaks in Node.js.
- **Thumbnail upload (`PutObjectCommand`):** Uploads generated JPEG thumbnail buffer/stream to the dedicated `thumbnails` bucket (`TD-03`).

### @aws-sdk/s3-request-presigner

- **Presigning commands (`getSignedUrl`):**
  ```typescript
  import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
  import { S3Client, UploadPartCommand, GetObjectCommand } from '@aws-sdk/client-s3';

  const url = await getSignedUrl(client, command, { expiresIn: 900 });
  ```
- **Defaults & options:** `expiresIn` defaults to `900` seconds (15 minutes) if omitted. `RequestPresigningArguments` (`expiresIn`, `signingDate`, `signingRegion`, `unsignableHeaders`, `hoistableHeaders`) are forwarded to `S3RequestPresigner` (`SignatureV4MultiRegion`).
- **Phase 03 usage:**
  - Public-endpoint `S3Client` + `UploadPartCommand` → presigned PUT URLs for direct client-to-storage multipart chunk upload (`TD-04`).
  - Internal-endpoint `S3Client` + `GetObjectCommand` → short-lived internal presigned GET URLs passed to `ffprobe`/`ffmpeg` in the worker container for HTTP Range-seeking without downloading 10GB files to `/tmp` (`TD-06`).
