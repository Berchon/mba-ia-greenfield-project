---
kind: phase
name: phase-03-videos
test_specs_aware: true
sources_mtime:
  docs/phases/phase-03-videos/context.md: "2026-12-21T17:41:22-03:00"
  docs/phases/phase-03-videos/library-refs.md: "2026-12-21T17:41:22-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-21T17:41:10-03:00"
  docs/decisions/technical-decisions-openapi-docs-nestjs.md: "2026-12-16T20:07:37-03:00"
---

# Phase 03 — Video Upload and Processing

## Objective

Implement StreamTube's video storage, background processing queue, non-blocking multipart upload up to 10GB with automatic draft pre-registration, asynchronous FFmpeg/FFprobe metadata extraction and thumbnail generation, conflict-free unique short video URLs, HTTP Byte-Range streaming playback, and file download in `nestjs-project/`.

---

## Step Implementations

### SI-03.1 — Set Up Infrastructure, Environment Config, and Dependencies

**Description:** Provision Redis, MinIO (with automatic bucket and lifecycle initialization), and the `video-worker` service in Docker Compose, install FFmpeg and AWS/BullMQ packages, and add typed validated storage and queue configuration modules.

**Technical actions:**

1. Update `nestjs-project/compose.yaml` to add `redis` (`redis:7-alpine` with `redis-cli ping` healthcheck), `minio` (pinned `minio/minio` release with ports `9000`/`9001` and healthcheck), `minio-init` (one-shot `minio/mc` creating `videos` and `thumbnails` buckets and configuring a 24-hour abort-incomplete-multipart lifecycle rule on `videos`, per `phase-03-videos/TD-03`), and `video-worker` (building from `Dockerfile.dev`, depending on `db`, `redis`, `minio`, `minio-init`, per `phase-03-videos/TD-01`, `phase-03-videos/TD-02`, `phase-03-videos/TD-05`), and extend `nestjs-api`'s `depends_on` with `redis` (`service_healthy`), `minio` (`service_healthy`), and `minio-init` (`service_completed_successfully`).
2. Update `nestjs-project/Dockerfile.dev` to install `ffmpeg` via `apt` so both `ffmpeg` and `ffprobe` binaries are available inside the `nestjs-api` and `video-worker` containers (per `phase-03-videos/TD-06`).
3. Install `@nestjs/bullmq`, `bullmq`, `@aws-sdk/client-s3`, and `@aws-sdk/s3-request-presigner` inside the `nestjs-api` container (per `phase-03-videos/TD-01`, `phase-03-videos/TD-02`).
4. Create `nestjs-project/src/config/storage.config.ts` and `nestjs-project/src/config/queue.config.ts` using `@nestjs/config` `registerAs()` (per `phase-01-configuracao-base/TD-01`, `phase-01-configuracao-base/TD-03`, `phase-03-videos/TD-01`, `phase-03-videos/TD-02`), exposing internal/public S3 endpoints (`STORAGE_INTERNAL_ENDPOINT`, optional `STORAGE_PUBLIC_ENDPOINT` defaulting to `STORAGE_INTERNAL_ENDPOINT`), credentials, region, bucket names (`STORAGE_VIDEOS_BUCKET`, `STORAGE_THUMBNAILS_BUCKET`), presign TTL, multipart chunk size, streaming open-range chunk cap (`STREAM_CHUNK_BYTES`, default `2097152` = 2 MiB), Redis host/port (`REDIS_HOST`, `REDIS_PORT`), `WORKER_CONCURRENCY`, and `FFMPEG_TIMEOUT_MS`.
5. Extend `nestjs-project/src/config/env.validation.ts` (Joi schema per `phase-01-configuracao-base/TD-02`), update `nestjs-project/.env.example` and `nestjs-project/.env` with Docker Compose service names (`redis`, `minio`; `STORAGE_PUBLIC_ENDPOINT` defaulting to `http://minio:9000` in container/test environments so in-container tests can PUT directly to presigned URLs), and register `storageConfig` and `queueConfig` in `AppModule`'s `ConfigModule.forRoot({ load: [...] })`.

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `envValidationSchema` (`env.validation.ts`) | Integration: defaults, type coercion, and rejection of invalid storage/queue env vars | `nestjs-project/src/config/env.validation.integration-spec.ts` |

**Dependencies:** none

**Acceptance criteria:**

- `docker compose up -d` starts `db`, `redis`, and `minio` healthy, starts `mailpit`, `nestjs-api`, and `video-worker` running, and `minio-init` exits with code `0`.
- `docker compose exec redis redis-cli ping` returns `PONG`, and MinIO exposes both `videos` and `thumbnails` buckets with the 24-hour abort-incomplete-multipart lifecycle rule active on `videos`.
- `docker compose exec nestjs-api ffmpeg -version` and `docker compose exec nestjs-api ffprobe -version` both exit with code `0`.
- Booting config validation with missing required storage credentials or invalid port/URL values fails startup with a Joi validation error; valid Compose defaults pass.
- `docker compose exec nestjs-api npx tsc --noEmit` exits with code `0`.

---

### SI-03.2 — Implement StorageModule with Dual-Endpoint S3/MinIO Client

**Description:** Create a dedicated `StorageModule` wrapping AWS SDK v3 with separate internal and public-signing `S3Client` instances for multipart uploads, presigned URLs, object streaming, and thumbnail storage.

**Technical actions:**

1. Create `nestjs-project/src/storage/storage.constants.ts` defining DI tokens (`INTERNAL_S3_CLIENT`, `PUBLIC_S3_CLIENT`) and deterministic key builders `buildVideoStorageKey(channelId, videoId, ext)` (`<channelId>/<videoId>/original.<ext>`) and `buildThumbnailStorageKey(channelId, videoId)` (`<channelId>/<videoId>/thumbnail.jpg`, per `phase-03-videos/TD-03`).
2. Create `nestjs-project/src/storage/storage.service.ts` wrapping `@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner` (per `phase-03-videos/TD-02`, `phase-03-videos/TD-04`, `phase-03-videos/TD-06`, `phase-03-videos/TD-09`) with `createMultipartUpload`, `getPresignedUploadPartUrl` (using `PUBLIC_S3_CLIENT`), `listParts` (wrapping `ListPartsCommand` for chunk-level resumability), `completeMultipartUpload`, `abortMultipartUpload`, `putObject`, `headObject`, `getObjectStream` (supporting optional `Range`), `deleteObject`, and `getInternalPresignedGetUrl` (using `INTERNAL_S3_CLIENT` for FFmpeg/FFprobe).
3. Create `nestjs-project/src/storage/storage.module.ts` importing `ConfigModule.forFeature(storageConfig)`, providing `INTERNAL_S3_CLIENT` (`STORAGE_INTERNAL_ENDPOINT`) and `PUBLIC_S3_CLIENT` (`STORAGE_PUBLIC_ENDPOINT`) both configured with `forcePathStyle: true` (per `phase-03-videos/TD-02`), and exporting `StorageService`.
4. Register `StorageModule` in `nestjs-project/src/app.module.ts`.

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `StorageModule` | Unit: module compilation with `storageConfig` | `nestjs-project/src/storage/storage.module.spec.ts` |
| `StorageService` & key builders | Unit: key formatting and internal vs. public client routing (mock S3 clients) | `nestjs-project/src/storage/storage.service.spec.ts` |
| `StorageService` | Integration: real MinIO multipart create/presign/PUT/`listParts`/complete/abort, `putObject`, `headObject`, `getObjectStream` (with Range + stream destroy), and internal presigned GET URL | `nestjs-project/src/storage/storage.service.integration-spec.ts` |

**Dependencies:** SI-03.1 (requires MinIO service, initialized buckets, AWS SDK packages, and `storageConfig`)

**Acceptance criteria:**

- `createMultipartUpload` followed by `getPresignedUploadPartUrl` returns a SigV4 PUT URL targeting `STORAGE_PUBLIC_ENDPOINT` that accepts direct HTTP PUT of part bytes, produces an ETag, and surfaces the uploaded part via `listParts` (`partNumber`, `etag`, `size`).
- `completeMultipartUpload` assembles uploaded parts into an object retrievable via `headObject` with exact combined `ContentLength`.
- `abortMultipartUpload` terminates an in-progress multipart upload so subsequent `completeMultipartUpload` calls fail.
- `getObjectStream` with `Range: bytes=0-9` returns exactly the first 10 bytes and cleans up the underlying socket cleanly when destroyed.
- `putObject` writes a JPEG buffer to the `thumbnails` bucket at `<channelId>/<videoId>/thumbnail.jpg` and `getInternalPresignedGetUrl` produces an HTTP GET URL reachable from inside the Docker network (`minio:9000`).

---

### SI-03.3 — Implement QueueModule and Video Processing Queue Contract

**Description:** Create a dedicated `QueueModule` registering BullMQ with Redis and exposing a typed `VideoQueueService` producer for the `video-processing` queue.

**Technical actions:**

1. Create `nestjs-project/src/queue/queue.constants.ts` exporting `VIDEO_PROCESSING_QUEUE = 'video-processing'`, `PROCESS_VIDEO_JOB = 'process-video'`, the `ProcessVideoJobData` interface (`{ videoId, channelId, storageKey, mimeType }` matching `### Events/Messages`), and default job options (`attempts: 3`, `backoff: { type: 'exponential', delay: 5000 }`, `removeOnComplete: { count: 100 }`, `removeOnFail: { count: 500 }`, per `phase-03-videos/TD-01`, `phase-03-videos/TD-07`).
2. Create `nestjs-project/src/queue/video-queue.service.ts` injecting `@InjectQueue(VIDEO_PROCESSING_QUEUE)` and exposing `enqueueVideoProcessing(data: ProcessVideoJobData)` with deterministic `jobId: data.videoId` for queue-level deduplication (per `phase-03-videos/TD-01`, `phase-03-videos/TD-07`).
3. Create `nestjs-project/src/queue/queue.module.ts` configuring `BullModule.forRootAsync` with `queueConfig.KEY` (`REDIS_HOST`, `REDIS_PORT`) and `BullModule.registerQueue({ name: VIDEO_PROCESSING_QUEUE, defaultJobOptions })`, and exporting `VideoQueueService` and `BullModule`.
4. Register `QueueModule` in `nestjs-project/src/app.module.ts`.

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `QueueModule` | Unit: module compilation with `queueConfig` | `nestjs-project/src/queue/queue.module.spec.ts` |
| `VideoQueueService` | Unit: enqueues `process-video` with payload and deterministic `jobId` (mock `Queue`) | `nestjs-project/src/queue/video-queue.service.spec.ts` |
| `VideoQueueService` | Integration: enqueues job into real Compose Redis BullMQ queue and verifies duplicate `jobId` deduplication | `nestjs-project/src/queue/video-queue.service.integration-spec.ts` |

**Dependencies:** SI-03.1 (requires Redis service, `@nestjs/bullmq`/`bullmq` packages, and `queueConfig`)

**Acceptance criteria:**

- `VideoQueueService.enqueueVideoProcessing(payload)` adds a `process-video` job to the `video-processing` queue in Redis with `job.id === payload.videoId` and matching payload fields.
- Calling `enqueueVideoProcessing` twice with the same `videoId` while the job is queued does not create a duplicate job in Redis.
- Enqueued jobs carry `attempts: 3` and exponential backoff (`delay: 5000`) in `job.opts`.
- `QueueModule` compiles cleanly without opening unexpected connections when mocked in unit tests.

---

### SI-03.4 — Create Video Entity, Status Enum, Short Code Utility, and TypeORM Migration

**Description:** Persist videos in PostgreSQL linked to `channels`, define the 4-state processing status lifecycle and 11-character Base64URL short code generator, and expose `ChannelsService.findByUserId`.

**Technical actions:**

1. Create `nestjs-project/src/videos/video-status.enum.ts` defining `VideoStatus` (`DRAFT`, `PROCESSING`, `READY`, `FAILED`, per `phase-03-videos/TD-07`) and `nestjs-project/src/videos/short-code.util.ts` generating 11-character Base64URL codes (66 bits of uniform entropy) via `node:crypto.randomBytes(9).toString('base64url').slice(0, 11)` (per `phase-03-videos/TD-08`).
2. Create `nestjs-project/src/videos/entities/video.entity.ts` matching `### Data Model → #### Video` verbatim (including `bigint` number transformer for `file_size` up to 10GB, `VideoStatus.DRAFT` default, unique `short_code` `varchar(16)`, unique `storage_key`, nullable `thumbnail_key`/`upload_id`/`duration_seconds`/`width`/`height`/`processing_error`, `@ManyToOne(() => Channel, ...)` with `ON DELETE CASCADE`, and indexes on `channel_id` and `(channel_id, status)`).
3. Update `nestjs-project/src/channels/entities/channel.entity.ts` with the inverse `@OneToMany(() => Video, (video) => video.channel)` relation and add `findByUserId(userId: string): Promise<Channel | null>` to `nestjs-project/src/channels/channels.service.ts` (preserving Single Responsibility so `VideosService` resolves channels through `ChannelsService`).
4. Generate TypeORM migration `nestjs-project/src/database/migrations/<timestamp>-CreateVideos.ts` via `npm run migration:generate` inside `nestjs-api` (verifying clean `up()`/`down()` SQL for the `video_status_enum` PostgreSQL type, `videos` table, FK to `channels(id)` with `ON DELETE CASCADE`, and unique/B-tree indexes, per `phase-01-configuracao-base/TD-04`).
5. Verify `Video` discovery in `src/database/data-source.ts`, ensure `cleanAllTables()` in `src/test/create-test-data-source.ts` clears `videos` cleanly without FK violations, and update `src/database/migrations.integration-spec.ts` to verify forward and revert execution of `CreateVideos`.

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `generateShortCode` (`short-code.util.ts`) | Unit: 11-char Base64URL regex `^[A-Za-z0-9_-]{11}$` and uniqueness across batch | `nestjs-project/src/videos/short-code.util.spec.ts` |
| `Video` entity | Integration: defaults (`DRAFT`), 10GB `bigint` `file_size` round-trip, unique constraints (`short_code`, `storage_key`), FK cascade on `channels` | `nestjs-project/src/videos/entities/video.entity.integration-spec.ts` |
| `ChannelsService.findByUserId` | Integration: returns user's channel when present and `null` otherwise | `nestjs-project/src/channels/channels.service.integration-spec.ts` |
| `CreateVideos` migration | Integration: `migration:run` and `migration:revert` cleanly against real PostgreSQL | `nestjs-project/src/database/migrations.integration-spec.ts` |

**Dependencies:** none

**Acceptance criteria:**

- Running `npm run migration:run` inside `nestjs-api` creates `videos` linked to `channels`, and `npm run migration:revert` cleanly drops `videos` and `video_status_enum`.
- Inserting a `Video` with only required fields persists `status = 'DRAFT'`, null optional fields (`thumbnail_key`, `upload_id`, `duration_seconds`, `width`, `height`, `processing_error`), and round-trips `file_size = 10737418240` (10GB) as a JS number without overflow.
- Inserting a duplicate `short_code` or duplicate `storage_key` raises PostgreSQL unique constraint violation (`23505`).
- Deleting a `Channel` cascades and deletes its associated `videos` rows.
- `ChannelsService.findByUserId(userId)` returns the matching `Channel` for an existing user and `null` for an unknown user ID.

---

### SI-03.5 — Implement Multipart Video Upload Lifecycle and Owner Status Endpoints

**Route:** POST /videos/uploads/init, POST /videos/:id/uploads/parts, GET /videos/:id/uploads/parts, POST /videos/:id/uploads/complete, POST /videos/:id/uploads/abort, GET /videos/:id/status
**Test Specs:** see `nestjs-project/specs/videos-uploads.plan.md`
**Authorization:** Authenticated (owner-scoped via channel ownership)

**Description:** Expose non-blocking S3/MinIO multipart upload orchestration (initiate with `DRAFT` pre-registration and unique `short_code`, presign part URLs, list uploaded parts for chunk-level resumability, atomic completion with BullMQ enqueue, and abort) plus owner status polling in `VideosModule`.

**Technical actions:**

1. Add video domain exceptions extending `DomainException` in `nestjs-project/src/videos/exceptions/video.exceptions.ts` covering every `errorCode` in `### Error Catalog` (`CHANNEL_NOT_FOUND`, `VIDEO_NOT_FOUND`, `THUMBNAIL_NOT_FOUND`, `VIDEO_ACCESS_DENIED`, `INVALID_VIDEO_STATUS`, `VIDEO_NOT_READY`, `UPLOAD_COMPLETION_FAILED`, `RANGE_NOT_SATISFIABLE`, `SHORT_CODE_GENERATION_FAILED`, per `phase-02-auth/TD-07`).
2. Create validated request/response DTOs in `nestjs-project/src/videos/dto/` (`initiate-upload.dto.ts`, `presign-part.dto.ts`, `complete-upload.dto.ts`, `video-responses.dto.ts`) enforcing `### API Contracts → #### Validation Rules` (`AMB-2` MIME allowlist, 10GB max `fileSize`, `partNumber` 1..10000, distinct non-empty `parts` with `etag`, per `phase-02-auth/TD-06`).
3. Create `nestjs-project/src/videos/videos.service.ts` implementing `initiateUpload` (`ChannelsService.findByUserId`, `StorageService.createMultipartUpload`, `DRAFT` persistence with `short_code` PostgreSQL `23505` collision retry up to 5 attempts per `phase-03-videos/TD-04`, `phase-03-videos/TD-07`, `phase-03-videos/TD-08`), `presignUploadPart` (owner + `DRAFT` check, public presigned URL per `phase-03-videos/TD-02`), `listUploadParts` (owner + `DRAFT` check, delegates to `StorageService.listParts` for chunk-level resumability per `phase-03-videos/TD-04`), `completeUpload` (idempotent when `PROCESSING`/`READY`, completes S3 multipart upload, verifies object size ≤10GB via `headObject`, atomically updates `DRAFT` → `PROCESSING` clearing `upload_id`, enqueues `process-video` via `VideoQueueService` per `phase-03-videos/TD-01`, `phase-03-videos/TD-04`, `phase-03-videos/TD-07`), `abortUpload` (owner + `DRAFT` check, aborts S3 multipart upload, removes `DRAFT` row), and `getVideoStatus` (owner check).
4. Create `nestjs-project/src/videos/videos.controller.ts` exposing the 6 authenticated endpoints matching `### API Contracts` verbatim with `ParseUUIDPipe`, `@CurrentUser()`, and explicit `@ApiTags('videos')`, `@ApiBearerAuth('access-token')`, `@ApiOperation`, `@ApiParam`, `@ApiBody`, and `@ApiResponse` decorators referencing `ApiErrorEnvelope` (per `openapi-docs-nestjs/TD-01`).
5. Create `nestjs-project/src/videos/videos.module.ts` importing `TypeOrmModule.forFeature([Video])`, `ChannelsModule`, `StorageModule`, and `QueueModule`, and register `VideosModule` in `nestjs-project/src/app.module.ts`.

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideosModule` | Unit: module compilation with configured imports | `nestjs-project/src/videos/videos.module.spec.ts` |
| `VideosService` (upload lifecycle) | Unit: branch logic, ownership checks, status guards, `listUploadParts`, idempotent complete replay, `23505` `short_code` retry exhaustion, 10GB verification (mock repo/storage/queue) | `nestjs-project/src/videos/videos.service.spec.ts` |
| `VideosService` (upload lifecycle) | Integration: real PostgreSQL + real MinIO multipart init/presign/PUT/listParts/complete/abort + real Redis BullMQ job enqueue | `nestjs-project/src/videos/videos.service.integration-spec.ts` |

_Controller and DTO HTTP E2E scenarios are authored externally via `/plan-test-specs` (see `**Test Specs:**`)._

**Dependencies:** SI-03.2 (`StorageService`), SI-03.3 (`VideoQueueService`), SI-03.4 (`Video` entity & `ChannelsService.findByUserId`)

**Acceptance criteria:**

- `POST /videos/uploads/init` with valid Bearer token and allowlisted video metadata (`fileSize` ≤ 10GB) returns `201` with `videoId`, 11-char `shortCode`, `status: "DRAFT"`, `uploadId`, `storageKey`, `partSizeBytes`, and `maxParts`, persisting a `DRAFT` row in `videos`.
- `POST /videos/uploads/init` with an unallowed `mimeType` or `fileSize > 10737418240` returns `400` with validation error; an unauthenticated request returns `401`.
- `POST /videos/:id/uploads/parts` by the owner on a `DRAFT` video returns `200` with `{ partNumber, url, expiresIn }`, and uploading bytes directly to `url` via HTTP PUT returns `200` with an `ETag` without sending video bytes through `nestjs-api`.
- `GET /videos/:id/uploads/parts` by the owner on a `DRAFT` video returns `200` with `{ videoId, uploadId, parts: [{ partNumber, etag, size }] }` reflecting already-uploaded chunks so interrupted uploads can resume from the last completed part.
- `POST /videos/:id/uploads/parts` or `GET /videos/:id/uploads/parts` by a different authenticated user returns `403` with `error: "VIDEO_ACCESS_DENIED"`; on a non-`DRAFT` video returns `409` with `error: "INVALID_VIDEO_STATUS"`.
- `POST /videos/:id/uploads/complete` with valid uploaded `{ partNumber, etag }` entries returns `202` with `status: "PROCESSING"`, updates `videos.status` to `PROCESSING` with `upload_id = null`, and enqueues a `process-video` job on `video-processing` in Redis with `jobId === videoId`.
- Replaying `POST /videos/:id/uploads/complete` on an already `PROCESSING` or `READY` video returns `202` idempotently without throwing or duplicating jobs.
- `POST /videos/:id/uploads/abort` by the owner on a `DRAFT` video returns `204`, aborts the multipart upload in MinIO, and deletes the `DRAFT` row from `videos`; `GET /videos/:id/status` returns `200` for the owner and `403 VIDEO_ACCESS_DENIED` for another user.

---

### SI-03.6 — Implement Standalone Video Processing Worker with FFprobe and FFmpeg

**Description:** Build the isolated NestJS standalone `video-worker` application consuming `process-video` BullMQ jobs to extract duration/dimensions via `ffprobe`, generate a JPEG thumbnail via `ffmpeg` using HTTP Range-seeking over internal presigned URLs, upload the thumbnail to MinIO, and persist `READY` or `FAILED` status.

**Technical actions:**

1. Create `nestjs-project/src/worker/ffmpeg.service.ts` executing system `ffprobe` and `ffmpeg` via `child_process.execFile` (never shell, enforcing `FFMPEG_TIMEOUT_MS` per `phase-03-videos/TD-06`) against an internal presigned GET URL: `probeVideo(url)` parses JSON for `durationSeconds`, `width`, and `height` (classifying unreadable containers or missing video streams as permanent media errors); `generateThumbnail(url, durationSeconds)` captures a JPEG frame (`1280x720` max width / 16:9 aspect-preserving) at `min(5, duration * 0.1)` seconds with `0s` fallback (`AMB-2`, `phase-03-videos/TD-06`).
2. Create `nestjs-project/src/worker/video-processing.processor.ts` decorated with `@Processor(VIDEO_PROCESSING_QUEUE)` extending `WorkerHost` and implementing `OnApplicationBootstrap` (`@nestjs/bullmq` per `phase-03-videos/TD-01`, `phase-03-videos/TD-05`): injects `queueConfig` and sets `this.worker.concurrency = this.queueConfig.workerConcurrency` in `onApplicationBootstrap()` (safe after `onModuleInit`); in `process(job)`, loads `Video` (returning early if missing or already `READY`), fetches an internal presigned GET URL via `StorageService`, runs `FfmpegService.probeVideo` and `generateThumbnail`, uploads the JPEG buffer to `thumbnails` at `<channelId>/<videoId>/thumbnail.jpg` (`phase-03-videos/TD-03`), and updates `videos` to `status = 'READY'` with extracted metadata and `thumbnail_key` (`phase-03-videos/TD-07`).
3. Implement failure classification in `VideoProcessingProcessor`: permanent errors (corrupt media, missing video stream, missing S3 object) persist `status = 'FAILED'` and `processing_error` immediately and throw BullMQ `UnrecoverableError` to skip remaining retries; transient errors (storage/network 5xx, DB/Redis hiccup, process timeout) rethrow standard `Error` for exponential backoff retry, and `@OnWorkerEvent('failed')` persists `status = 'FAILED'` and `processing_error` once retry attempts are exhausted (per `phase-03-videos/TD-07`).
4. Create `nestjs-project/src/worker/worker.module.ts` (standalone DI root loading `ConfigModule`, `TypeOrmModule.forRootAsync`, `TypeOrmModule.forFeature([Video])`, `StorageModule`, `QueueModule`, `FfmpegService`, and `VideoProcessingProcessor` with no HTTP controllers) and `nestjs-project/src/worker.ts` bootstrapping `NestFactory.createApplicationContext(WorkerModule)` with graceful shutdown hooks (`enableShutdownHooks()`, per `phase-03-videos/TD-05`).
5. Add `"start:worker": "node dist/worker"` and `"start:worker:dev": "ts-node -r tsconfig-paths/register src/worker.ts"` scripts in `nestjs-project/package.json` and wire the `video-worker` command in `nestjs-project/compose.yaml`.

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `WorkerModule` | Unit: standalone application context compilation | `nestjs-project/src/worker/worker.module.spec.ts` |
| `FfmpegService` | Unit: `ffprobe` JSON parsing, `min(5, 10%)` seek timestamp + `0s` fallback, permanent vs. transient error classification (mock `execFile`) | `nestjs-project/src/worker/ffmpeg.service.spec.ts` |
| `VideoProcessingProcessor` | Unit: happy path, idempotent skip on `READY`, `UnrecoverableError` on permanent error, transient retry & final-attempt `FAILED` persistence | `nestjs-project/src/worker/video-processing.processor.spec.ts` |
| `VideoProcessingProcessor` + `FfmpegService` | Integration: real `ffmpeg`/`ffprobe` + real MinIO + real PostgreSQL + real Redis BullMQ processing a synthetic MP4 fixture into `READY` (with JPEG thumbnail in `thumbnails`) and a corrupt file into `FAILED` | `nestjs-project/src/worker/video-processing.processor.integration-spec.ts` |

**Dependencies:** SI-03.2 (`StorageService`), SI-03.3 (`QueueModule`), SI-03.4 (`Video` entity)

**Acceptance criteria:**

- Enqueuing a `process-video` job for a valid MP4 object stored in MinIO transitions the `videos` row from `PROCESSING` to `READY` with positive `duration_seconds`, valid `width`/`height`, `processing_error = null`, and a non-empty JPEG object stored in the `thumbnails` bucket at `thumbnail_key`.
- Processing a short video (< 5 seconds) captures the thumbnail using `min(5, duration * 0.1)` seconds (or `0s` fallback) and still produces a valid JPEG image within `1280x720` bounds.
- Enqueuing a `process-video` job for a corrupt/non-video payload transitions the `videos` row to `FAILED` with a non-empty `processing_error` on the first attempt without retrying (`UnrecoverableError`).
- Re-processing a job for a video already in `READY` status exits without error or overwriting existing metadata.
- `docker compose up -d video-worker` runs the standalone worker container cleanly without binding port `3000` and exits cleanly on `SIGTERM`.

---

### SI-03.7 — Implement Video Metadata, Byte-Range Streaming, Download, and Thumbnail Endpoints

**Route:** GET /videos/:shortCode, GET /videos/:shortCode/stream, GET /videos/:shortCode/download, GET /videos/:shortCode/thumbnail
**Test Specs:** see `nestjs-project/specs/videos-playback.plan.md`
**Authorization:** Public (`READY` videos only; `409 VIDEO_NOT_READY` otherwise, per `AMB-1`)

**Description:** Expose public playback and delivery endpoints by unique `short_code` with RFC 9110 HTTP Byte-Range streaming (`206 Partial Content`), attachment download, thumbnail delivery, socket-safe stream cleanup, and updated OpenAPI specification export.

**Technical actions:**

1. Create `nestjs-project/src/videos/range-parser.util.ts` parsing single RFC 9110 byte ranges against `totalSize` and `maxOpenRangeChunkBytes` (`storageConfig.streamChunkBytes`, default `2097152` = 2 MiB per `phase-03-videos/TD-09`): closed `bytes=start-end` clamps `end` to `totalSize - 1`; open-ended `bytes=start-` caps `end = min(start + maxOpenRangeChunkBytes - 1, totalSize - 1)` for bounded streaming chunks; suffix `bytes=-suffix` resolves the final `min(suffix, totalSize)` bytes; malformed, multi-range, or out-of-bounds headers throw `RangeNotSatisfiableException` (`416 RANGE_NOT_SATISFIABLE` with `Content-Range: bytes */<totalSize>`).
2. Extend `nestjs-project/src/videos/videos.service.ts` with `getPublicVideoByShortCode`, `getVideoStream` (enforcing `status === 'READY'` per `AMB-1`, parsing optional `Range`, opening S3 `GetObjectCommand` stream via `StorageService`), `getVideoDownload` (enforcing `READY`, sanitizing `original_filename` for `Content-Disposition: attachment`), and `getVideoThumbnail` (enforcing `READY` and non-null `thumbnail_key`, throwing `THUMBNAIL_NOT_FOUND` when absent) (per `phase-03-videos/TD-08`, `phase-03-videos/TD-09`).
3. Extend `nestjs-project/src/videos/videos.controller.ts` with `@Public()` handlers for `GET /videos/:shortCode`, `GET /videos/:shortCode/stream` (`206 Partial Content` with `Accept-Ranges: bytes`, `Content-Range`, `Content-Length`, `Content-Type` when `Range` is supplied, or `200` when omitted), `GET /videos/:shortCode/download` (`Content-Disposition: attachment`), and `GET /videos/:shortCode/thumbnail` (`image/jpeg`, `Cache-Control: public, max-age=86400`), wiring `res.on('close', () => body.destroy())` on every piped S3 stream to prevent socket exhaustion, plus explicit `@ApiOperation`, `@ApiParam`, `@ApiHeader`, and `@ApiResponse` OpenAPI decorators (per `phase-03-videos/TD-09`, `openapi-docs-nestjs/TD-01`).
4. Support optional extra response headers (e.g., `Content-Range: bytes */<totalSize>` for `416 RANGE_NOT_SATISFIABLE`) in `DomainException` / `DomainExceptionFilter` without altering the `{ statusCode, error, message }` JSON envelope (per `phase-02-auth/TD-07`).
5. Run `npm run openapi:export` inside `nestjs-api` to regenerate `nestjs-project/openapi.json` reflecting all Phase 03 video endpoints and schemas (per `openapi-docs-nestjs/TD-02`).

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `parseByteRange` (`range-parser.util.ts`) | Unit: open/closed/suffix ranges, clamping, and `416` rejection of malformed/multi/out-of-bounds ranges | `nestjs-project/src/videos/range-parser.util.spec.ts` |
| `VideosService` (playback & delivery) | Unit: `404 VIDEO_NOT_FOUND`, `409 VIDEO_NOT_READY` on `DRAFT`/`PROCESSING`/`FAILED`, `404 THUMBNAIL_NOT_FOUND`, `Content-Disposition` filename sanitization (mock repo/storage) | `nestjs-project/src/videos/videos.service.spec.ts` |
| `DomainExceptionFilter` | Unit: emits optional headers (such as `Content-Range` on `416`) alongside `{ statusCode, error, message }` | `nestjs-project/src/common/filters/domain-exception.filter.spec.ts` |
| OpenAPI export | Integration: regenerated `openapi.json` matches live Swagger document including all Phase 03 `/videos/*` endpoints | `nestjs-project/src/openapi-export.integration-spec.ts` |

_HTTP streaming (`206`/`416`), download, thumbnail, and metadata E2E scenarios are authored externally via `/plan-test-specs` (see `**Test Specs:**`)._

**Dependencies:** SI-03.5 (`VideosModule`, `VideosService`, `VideosController`, video exceptions), SI-03.6 (worker populates `READY` metadata and `thumbnail_key`)

**Acceptance criteria:**

- `GET /videos/:shortCode` without authentication returns `200` with video metadata, `durationSeconds`, `width`, `height`, `thumbnailUrl`, `streamUrl`, and `downloadUrl` when `status === 'READY'`.
- `GET /videos/:shortCode/stream` without authentication and with `Range: bytes=0-1023` on a `READY` video returns `206` with `Accept-Ranges: bytes`, `Content-Range: bytes 0-1023/<totalSize>`, `Content-Length: 1024`, and the exact requested 1024 bytes.
- `GET /videos/:shortCode/stream` without a `Range` header on a `READY` video returns `200` with `Accept-Ranges: bytes`, `Content-Length: <totalSize>`, and the full video byte stream.
- `GET /videos/:shortCode/stream` with an out-of-bounds or malformed `Range` header returns `416` with `Content-Range: bytes */<totalSize>` and `error: "RANGE_NOT_SATISFIABLE"`.
- `GET /videos/:shortCode/download` without authentication on a `READY` video returns `200` with `Content-Disposition: attachment; filename="..."` and the complete video bytes.
- `GET /videos/:shortCode/thumbnail` without authentication on a `READY` video returns `200` with `Content-Type: image/jpeg` and valid JPEG bytes.
- Requesting `/videos/:shortCode`, `/stream`, `/download`, or `/thumbnail` for a `DRAFT`, `PROCESSING`, or `FAILED` video returns `409` with `error: "VIDEO_NOT_READY"`, and for an unknown `shortCode` returns `404` with `error: "VIDEO_NOT_FOUND"`.

---

## Technical Specifications

### Data Model

#### Video

Table: `videos`

| Field | Type | Constraints |
|-------|------|-------------|
| id | uuid | PK, generated (`uuid_generate_v4()`) |
| channel_id | uuid | FK → `channels(id)` (`ON DELETE CASCADE`), not null |
| short_code | varchar(16) | unique, not null — 11-char Base64URL via `node:crypto.randomBytes(9)` (`phase-03-videos/TD-08`) |
| title | varchar(200) | not null — defaults from `original_filename` when omitted at initiation |
| original_filename | varchar(255) | not null |
| mime_type | varchar(100) | not null — allowlisted video MIME type (`AMB-2`) |
| file_size | bigint | not null — declared size in bytes (`1`..`10737418240` = 10GB; updated to verified S3 object size on completion) |
| status | enum(`DRAFT`, `PROCESSING`, `READY`, `FAILED`) | not null, default `'DRAFT'` (`phase-03-videos/TD-07`) |
| storage_key | varchar(512) | unique, not null — `<channelId>/<videoId>/original.<ext>` in `videos` bucket (`phase-03-videos/TD-03`) |
| thumbnail_key | varchar(512) | nullable — `<channelId>/<videoId>/thumbnail.jpg` in `thumbnails` bucket (`phase-03-videos/TD-03`, `phase-03-videos/TD-06`) |
| upload_id | varchar(255) | nullable — active S3/MinIO multipart `UploadId` while `DRAFT`; cleared to `null` upon completion (`phase-03-videos/TD-04`) |
| duration_seconds | double precision | nullable — extracted via `ffprobe` (`phase-03-videos/TD-06`) |
| width | integer | nullable — video stream width in pixels extracted via `ffprobe` (`phase-03-videos/TD-06`) |
| height | integer | nullable — video stream height in pixels extracted via `ffprobe` (`phase-03-videos/TD-06`) |
| processing_error | text | nullable — persisted failure reason when `status = 'FAILED'` (`phase-03-videos/TD-07`) |
| created_at | timestamptz | not null, default `now()` |
| updated_at | timestamptz | not null, default `now()` |

**Relations:** `Video` belongs to `Channel` (many-to-one via `channel_id`, `ON DELETE CASCADE`); `Channel` has many `Video` (one-to-many inverse relation added to `Channel`).
**Indexes:** unique index on `short_code`; unique index on `storage_key`; B-tree index on `channel_id`; composite B-tree index on `(channel_id, status)`.
**State transitions (`phase-03-videos/TD-07`):** `DRAFT` → `PROCESSING` (atomic conditional update on upload completion); `PROCESSING` → `READY` (worker succeeds, populates `duration_seconds`, `width`, `height`, `thumbnail_key`); `PROCESSING` → `FAILED` (worker encounters permanent `UnrecoverableError` or exhausts retry attempts, persists `processing_error`). Aborting an incomplete `DRAFT` upload deletes the `DRAFT` row after aborting the S3 multipart upload.

### API Contracts

#### POST /videos/uploads/init (SI-03.5)

**Request headers:**
- Authorization: Bearer `<accessToken>`
- Content-Type: application/json

**Request body:**
- fileName: string, required — original filename, 1..255 characters
- mimeType: string, required — allowlisted video MIME type (`video/mp4`, `video/webm`, `video/quicktime`, `video/x-matroska`)
- fileSize: integer, required — total file size in bytes, min `1`, max `10737418240` (10GB)
- title: string, optional — video title, 1..200 characters (defaults to sanitized `fileName` stem when omitted)

**Response 201:**
- videoId: string (uuid)
- shortCode: string (11-char Base64URL unique identifier)
- status: `'DRAFT'`
- uploadId: string (S3/MinIO multipart `UploadId`)
- storageKey: string (`<channelId>/<videoId>/original.<ext>`)
- partSizeBytes: integer (recommended multipart chunk size in bytes, default `10485760` = 10 MiB; min non-final part size `5242880` = 5 MiB)
- maxParts: integer (`10000`)

**Error responses:**
- 401 Unauthorized: when the Bearer access token is missing, invalid, or expired
- 404 CHANNEL_NOT_FOUND: when the authenticated user has no associated channel
- 400 validation error: when `fileName`, `mimeType`, `fileSize` (including >10GB or disallowed MIME type), or `title` fails validation
- 503 SHORT_CODE_GENERATION_FAILED: when `short_code` unique collision cannot be resolved after max retries

---

#### POST /videos/:id/uploads/parts (SI-03.5)

**Request headers:**
- Authorization: Bearer `<accessToken>`
- Content-Type: application/json

**Request body:**
- partNumber: integer, required — 1-based multipart chunk index (`1`..`10000`)

**Response 200:**
- partNumber: integer
- url: string (presigned S3/MinIO `UploadPart` PUT URL signed against `STORAGE_PUBLIC_ENDPOINT`)
- expiresIn: integer (presigned URL TTL in seconds, default `900`)

**Error responses:**
- 401 Unauthorized: when the Bearer access token is missing, invalid, or expired
- 403 VIDEO_ACCESS_DENIED: when the authenticated user does not own the video's channel
- 404 VIDEO_NOT_FOUND: when no video exists with the given `:id`
- 409 INVALID_VIDEO_STATUS: when the video is not in `DRAFT` status or has no active `upload_id`
- 400 validation error: when `:id` is not a valid UUID or `partNumber` is outside `1..10000`

---

#### GET /videos/:id/uploads/parts (SI-03.5)

**Request headers:**
- Authorization: Bearer `<accessToken>`

**Response 200:**
- videoId: string (uuid)
- uploadId: string (active S3/MinIO multipart `UploadId`)
- parts: array of `{ partNumber: integer, etag: string, size: integer }` (uploaded parts from S3/MinIO `ListPartsCommand`, enabling chunk-level resumability per `phase-03-videos/TD-04`)

**Error responses:**
- 401 Unauthorized: when the Bearer access token is missing, invalid, or expired
- 403 VIDEO_ACCESS_DENIED: when the authenticated user does not own the video's channel
- 404 VIDEO_NOT_FOUND: when no video exists with the given `:id`
- 409 INVALID_VIDEO_STATUS: when the video is not in `DRAFT` status or has no active `upload_id`
- 400 validation error: when `:id` is not a valid UUID

---

#### POST /videos/:id/uploads/complete (SI-03.5)

**Request headers:**
- Authorization: Bearer `<accessToken>`
- Content-Type: application/json

**Request body:**
- parts: array of `{ partNumber: integer (1..10000), etag: string (non-empty) }`, required — min 1 element, distinct part numbers

**Response 202:**
- id: string (uuid)
- shortCode: string (11-char Base64URL)
- status: `'PROCESSING'` (or `'READY'` on idempotent replay when already completed, per `phase-03-videos/TD-07`)

**Error responses:**
- 401 Unauthorized: when the Bearer access token is missing, invalid, or expired
- 403 VIDEO_ACCESS_DENIED: when the authenticated user does not own the video's channel
- 404 VIDEO_NOT_FOUND: when no video exists with the given `:id`
- 409 INVALID_VIDEO_STATUS: when the video is in `FAILED` status or lacks an active `upload_id` while in `DRAFT`
- 400 UPLOAD_COMPLETION_FAILED: when S3/MinIO rejects multipart completion (invalid part/ETag) or assembled object exceeds 10GB
- 400 validation error: when `:id` is not a valid UUID or `parts` fails schema validation

---

#### POST /videos/:id/uploads/abort (SI-03.5)

**Request headers:**
- Authorization: Bearer `<accessToken>`

**Response 204:** No content. Aborts the S3/MinIO multipart upload and removes the `DRAFT` video record.

**Error responses:**
- 401 Unauthorized: when the Bearer access token is missing, invalid, or expired
- 403 VIDEO_ACCESS_DENIED: when the authenticated user does not own the video's channel
- 404 VIDEO_NOT_FOUND: when no video exists with the given `:id`
- 409 INVALID_VIDEO_STATUS: when the video is not in `DRAFT` status
- 400 validation error: when `:id` is not a valid UUID

---

#### GET /videos/:id/status (SI-03.5)

**Request headers:**
- Authorization: Bearer `<accessToken>`

**Response 200:**
- id: string (uuid)
- shortCode: string (11-char Base64URL)
- title: string
- status: `'DRAFT' | 'PROCESSING' | 'READY' | 'FAILED'`
- mimeType: string
- fileSize: integer (bytes)
- durationSeconds: number | null
- width: integer | null
- height: integer | null
- thumbnailUrl: string | null (`/videos/<shortCode>/thumbnail` when `thumbnail_key` is set, else `null`)
- streamUrl: string | null (`/videos/<shortCode>/stream` when `status === 'READY'`, else `null`)
- downloadUrl: string | null (`/videos/<shortCode>/download` when `status === 'READY'`, else `null`)
- processingError: string | null (populated when `status === 'FAILED'`)
- createdAt: string (ISO-8601)
- updatedAt: string (ISO-8601)

**Error responses:**
- 401 Unauthorized: when the Bearer access token is missing, invalid, or expired
- 403 VIDEO_ACCESS_DENIED: when the authenticated user does not own the video's channel
- 404 VIDEO_NOT_FOUND: when no video exists with the given `:id`
- 400 validation error: when `:id` is not a valid UUID

---

#### GET /videos/:shortCode (SI-03.7)

**Response 200:**
- id: string (uuid)
- shortCode: string (11-char Base64URL)
- title: string
- status: `'READY'`
- mimeType: string
- fileSize: integer (bytes)
- durationSeconds: number
- width: integer
- height: integer
- thumbnailUrl: string (`/videos/<shortCode>/thumbnail`)
- streamUrl: string (`/videos/<shortCode>/stream`)
- downloadUrl: string (`/videos/<shortCode>/download`)
- createdAt: string (ISO-8601)

**Error responses:**
- 404 VIDEO_NOT_FOUND: when no video matches `:shortCode`
- 409 VIDEO_NOT_READY: when the video exists but `status !== 'READY'` (`AMB-1`)

---

#### GET /videos/:shortCode/stream (SI-03.7)

**Request headers:**
- Range: string, optional — RFC 9110 single byte-range (`bytes=<start>-<end>`, open-ended `bytes=<start>-` capped at `STREAM_CHUNK_BYTES` default 2 MiB per `phase-03-videos/TD-09`, or suffix `bytes=-<suffix>`)

**Response 206:** (when valid `Range` header is present)
- Headers: `Accept-Ranges: bytes`, `Content-Range: bytes <start>-<end>/<totalSize>`, `Content-Length: <chunkLength>`, `Content-Type: <video.mime_type>`
- Body: binary byte stream proxied from S3/MinIO `GetObjectCommand({ Bucket, Key, Range })`

**Response 200:** (when no `Range` header is present)
- Headers: `Accept-Ranges: bytes`, `Content-Length: <totalSize>`, `Content-Type: <video.mime_type>`
- Body: binary stream proxied from S3/MinIO `GetObjectCommand({ Bucket, Key })`

**Error responses:**
- 404 VIDEO_NOT_FOUND: when no video matches `:shortCode`
- 409 VIDEO_NOT_READY: when the video exists but `status !== 'READY'` (`AMB-1`)
- 416 RANGE_NOT_SATISFIABLE: when `Range` header is malformed or outside `0..(totalSize - 1)` (includes `Content-Range: bytes */<totalSize>`)

---

#### GET /videos/:shortCode/download (SI-03.7)

**Response 200:**
- Headers: `Content-Type: <video.mime_type>`, `Content-Length: <totalSize>`, `Content-Disposition: attachment; filename="<sanitizedOriginalFilename>"`
- Body: binary file stream proxied from S3/MinIO `GetObjectCommand({ Bucket, Key })`

**Error responses:**
- 404 VIDEO_NOT_FOUND: when no video matches `:shortCode`
- 409 VIDEO_NOT_READY: when the video exists but `status !== 'READY'` (`AMB-1`)

---

#### GET /videos/:shortCode/thumbnail (SI-03.7)

**Response 200:**
- Headers: `Content-Type: image/jpeg`, `Content-Length: <thumbSize>`, `Cache-Control: public, max-age=86400`
- Body: JPEG image stream proxied from S3/MinIO `thumbnails` bucket

**Error responses:**
- 404 VIDEO_NOT_FOUND: when no video matches `:shortCode`
- 409 VIDEO_NOT_READY: when the video exists but `status !== 'READY'` (`AMB-1`)
- 404 THUMBNAIL_NOT_FOUND: when the video is `READY` but has no stored thumbnail object

---

#### Validation Rules — Video Upload & Playback

- `fileName`: required string, trimmed, non-empty, max 255 characters; path separators stripped when deriving storage extension or `Content-Disposition` download filename
- `mimeType`: required string, must be one of `video/mp4`, `video/webm`, `video/quicktime`, `video/x-matroska` (`AMB-2`)
- `fileSize`: required integer, min `1`, max `10737418240` (10 GiB, per `phase-03-videos/TD-04`)
- `title`: optional string, trimmed, min 1, max 200 characters
- `partNumber`: required integer, min `1`, max `10000` (S3 multipart limit)
- `parts`: required non-empty array of `{ partNumber: int 1..10000, etag: non-empty string }`; duplicate `partNumber` entries rejected
- `:id`: validated via `ParseUUIDPipe`
- `Range`: optional single byte range `bytes=<start>-<end>` (clamped to `totalSize - 1`), `bytes=<start>-` (capped at `min(start + STREAM_CHUNK_BYTES - 1, totalSize - 1)`, default 2 MiB), or `bytes=-<suffix>`; multi-range requests and out-of-bounds ranges return `416 RANGE_NOT_SATISFIABLE`

### Authorization Matrix

Global `JwtAuthGuard` protects all routes by default (`phase-02-auth/TD-02`). Public playback/delivery endpoints are decorated with `@Public()` and enforce `status === 'READY'` in `VideosService` (`AMB-1`; Phase 04 will layer explicit publication visibility on top). Ownership checks compare `video.channel_id` against the authenticated user's channel (`ChannelsService.findByUserId(user.sub)`).

| Endpoint | Anonymous | Authenticated (non-owner) | Owner |
|----------|-----------|---------------------------|-------|
| POST /videos/uploads/init | ✗ (401) | ✓ (creates in own channel) | ✓ |
| POST /videos/:id/uploads/parts | ✗ (401) | ✗ (403) | ✓ |
| GET /videos/:id/uploads/parts | ✗ (401) | ✗ (403) | ✓ |
| POST /videos/:id/uploads/complete | ✗ (401) | ✗ (403) | ✓ |
| POST /videos/:id/uploads/abort | ✗ (401) | ✗ (403) | ✓ |
| GET /videos/:id/status | ✗ (401) | ✗ (403) | ✓ |
| GET /videos/:shortCode | ✓ (`READY` only; 409 otherwise) | ✓ (`READY` only; 409 otherwise) | ✓ (`READY` only; 409 otherwise) |
| GET /videos/:shortCode/stream | ✓ (`READY` only; 409 otherwise) | ✓ (`READY` only; 409 otherwise) | ✓ (`READY` only; 409 otherwise) |
| GET /videos/:shortCode/download | ✓ (`READY` only; 409 otherwise) | ✓ (`READY` only; 409 otherwise) | ✓ (`READY` only; 409 otherwise) |
| GET /videos/:shortCode/thumbnail | ✓ (`READY` only; 409 otherwise) | ✓ (`READY` only; 409 otherwise) | ✓ (`READY` only; 409 otherwise) |

### Error Catalog

Inherits the `{ statusCode, error, message }` error response envelope established in Phase 02 (`phase-02-auth/TD-07`, `DomainException` + `DomainExceptionFilter`, documented via `ApiErrorEnvelope`).

| errorCode | HTTP | Trigger |
|-----------|------|---------|
| CHANNEL_NOT_FOUND | 404 | Authenticated user attempts to initiate an upload without an associated channel |
| VIDEO_NOT_FOUND | 404 | Video `:id` or `:shortCode` does not exist in `videos` |
| THUMBNAIL_NOT_FOUND | 404 | Video is `READY` but `thumbnail_key` is null or missing in the `thumbnails` bucket |
| VIDEO_ACCESS_DENIED | 403 | Authenticated user attempts to manage or inspect status of a video owned by another channel |
| INVALID_VIDEO_STATUS | 409 | Upload part signing, completion, or abort requested on a video in an incompatible status (e.g., non-`DRAFT` for parts/abort, `FAILED` for complete) |
| VIDEO_NOT_READY | 409 | Public metadata, stream, download, or thumbnail requested for a video whose status is not `READY` (`AMB-1`) |
| UPLOAD_COMPLETION_FAILED | 400 | S3/MinIO rejected `CompleteMultipartUploadCommand` (invalid part/ETag) or assembled object size exceeds 10GB |
| RANGE_NOT_SATISFIABLE | 416 | Malformed, multi-range, or out-of-bounds HTTP `Range` header on `/stream` (response includes `Content-Range: bytes */<totalSize>`) |
| SHORT_CODE_GENERATION_FAILED | 503 | Unique `short_code` generation failed after exhausting PostgreSQL `23505` collision retries (`phase-03-videos/TD-08`) |

### Events/Messages

#### process-video

Queue: `video-processing` (`VIDEO_PROCESSING_QUEUE` on Redis via BullMQ, per `phase-03-videos/TD-01`)

**Payload:**

```json
{
  "videoId": "uuid",
  "channelId": "uuid",
  "storageKey": "<channelId>/<videoId>/original.<ext>",
  "mimeType": "video/mp4"
}
```

**Producer:** `VideosService` (per `phase-03-videos/TD-01`, `phase-03-videos/TD-04`)
**Consumer:** `VideoProcessingProcessor` in standalone `video-worker` NestJS application (per `phase-03-videos/TD-05`)
**Trigger:** Enqueued with deterministic `jobId: videoId` immediately after `POST /videos/:id/uploads/complete` completes the S3/MinIO multipart upload and atomically transitions the video from `DRAFT` to `PROCESSING` (`phase-03-videos/TD-04`, `phase-03-videos/TD-07`).
**Delivery semantics:** `at-least-once` with idempotent consumer guard (returns early if video is already `READY` or deleted). Configured with `attempts: 3`, `backoff: { type: 'exponential', delay: 5000 }`, `removeOnComplete: { count: 100 }`, `removeOnFail: { count: 500 }`, and worker `concurrency` via `WORKER_CONCURRENCY` (default `2`) (`phase-03-videos/TD-01`, `phase-03-videos/TD-07`).
**Worker pipeline (`phase-03-videos/TD-06`, `phase-03-videos/TD-07`, `AMB-2`):**
1. Generate a short-lived internal presigned GET URL (`STORAGE_INTERNAL_ENDPOINT`) for `storageKey` so FFprobe/FFmpeg read via HTTP Range-seeking without downloading 10GB files to ephemeral disk.
2. Execute `ffprobe` via `child_process.execFile` (no shell, timeout `FFMPEG_TIMEOUT_MS`) to extract `duration_seconds`, `width`, and `height` and confirm a valid video stream.
3. Execute `ffmpeg` via `child_process.execFile` (no shell, timeout `FFMPEG_TIMEOUT_MS`) to capture a JPEG thumbnail (`1280x720` max width / 16:9 aspect-preserving) at timestamp `min(5, duration * 0.1)` seconds, falling back to `0` seconds if the primary seek produces empty output.
4. Upload the JPEG buffer to the `thumbnails` bucket at `<channelId>/<videoId>/thumbnail.jpg` (`phase-03-videos/TD-03`).
5. Persist `status = 'READY'`, `duration_seconds`, `width`, `height`, `thumbnail_key`, and `processing_error = null` on `videos`.
6. **Failure classification:** Permanent failures (corrupt/unreadable media, missing video stream, missing S3 object) persist `status = 'FAILED'` + `processing_error` and throw BullMQ `UnrecoverableError` to abort remaining retries immediately. Transient failures (network/5xx storage error, DB/Redis hiccup, timeout) rethrow standard `Error` for exponential backoff retry; when final attempt is exhausted, `@OnWorkerEvent('failed')` / final-attempt handler persists `status = 'FAILED'` + `processing_error`.

---

## Dependency Map

```text
SI-03.1 (root — Infrastructure, Environment Config, and Dependencies)
├── SI-03.2 — depends on SI-03.1 (MinIO, buckets, AWS SDK packages, storageConfig)
└── SI-03.3 — depends on SI-03.1 (Redis, BullMQ packages, queueConfig)

SI-03.4 (root — Video Entity, Status Enum, Short Code Utility, and TypeORM Migration)

SI-03.5 — depends on SI-03.2, SI-03.3, SI-03.4 (StorageService, VideoQueueService, Video entity, ChannelsService.findByUserId)
SI-03.6 — depends on SI-03.2, SI-03.3, SI-03.4 (StorageService, QueueModule, Video entity)
└── SI-03.7 — depends on SI-03.5, SI-03.6 (VideosModule/Controller/Exceptions + worker-populated READY metadata & thumbnail_key)
```

---

## Deliverables

- [x] SI-03.1 — Set Up Infrastructure, Environment Config, and Dependencies
- [x] SI-03.2 — Implement StorageModule with Dual-Endpoint S3/MinIO Client
- [x] SI-03.3 — Implement QueueModule and Video Processing Queue Contract
- [x] SI-03.4 — Create Video Entity, Status Enum, Short Code Utility, and TypeORM Migration
- [x] SI-03.5 — Implement Multipart Video Upload Lifecycle and Owner Status Endpoints
- [x] SI-03.6 — Implement Standalone Video Processing Worker with FFprobe and FFmpeg
- [x] SI-03.7 — Implement Video Metadata, Byte-Range Streaming, Download, and Thumbnail Endpoints

**Full test suites:**

- [x] Backend unit and integration tests pass (`cd nestjs-project && docker compose exec nestjs-api npm test -- --runInBand`)
- [x] E2E tests pass (`cd nestjs-project && docker compose exec nestjs-api npm run test:e2e`)
- [x] Type/compilation checks pass (`cd nestjs-project && docker compose exec nestjs-api npx tsc --noEmit`)
- [x] Project builds successfully (`cd nestjs-project && docker compose exec nestjs-api npm run build`)
- [x] Lint passes (`cd nestjs-project && docker compose exec nestjs-api npm run lint`)
