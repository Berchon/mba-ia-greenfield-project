# CLAUDE.md

## Environment Startup Verification

**Default behavior:** starting the environment means starting **only infrastructure services** (database, mail, etc.) — **never** start the NestJS application server unless the user explicitly asks to run/serve the project (e.g., "rode o projeto", "suba o servidor", "run the app").

After starting infrastructure, always confirm the containers are up before proceeding:

```bash
docker compose ps   # all services must show status "running"
```

Then verify each infrastructure service is actually ready to accept connections — not just running:

- **PostgreSQL:** `docker compose exec db pg_isready -U streamtube` — expect `accepting connections`
- **Redis:** `docker compose exec redis redis-cli ping` — expect `PONG`
- **MinIO:** `docker compose exec minio mc ready local` — expect exit code `0` (`minio-init` exits `0` after creating `videos` and `thumbnails` buckets and verifying `stale_uploads_expiry=24h` and `cors_allow_origin`)
- **Video Worker:** `docker compose ps video-worker` — expect status `healthy` (heartbeat written to `/tmp/worker-health`)

Note: `video-worker` starts automatically via `docker compose up -d` as a standalone NestJS BullMQ consumer (no HTTP port bound), while `nestjs-api` stays idle (`tail -f /dev/null`) until the dev server is started explicitly. Only start the NestJS dev server (`npm run start:dev`) when the user **explicitly** asks to run the application — never as part of "start the environment".

## Development Environment

This project runs inside Docker. Always use the container for development:

```bash
# Create local .env from example (first time only; or run `make env` from repository root)
cp .env.example .env

# Start containers (infrastructure + video-worker + idle nestjs-api shell)
docker compose up -d

# Install dependencies (first time only)
docker compose exec nestjs-api npm install

# Run database migrations
docker compose exec nestjs-api npm run migration:run

# Run the dev server (watch mode)
docker compose exec nestjs-api npm run start:dev
```

Services (`nestjs-project/compose.yaml`):
- `nestjs-api` — NestJS API container (`Dockerfile.dev` with `node:25.6.0-slim` + `ffmpeg`/`ffprobe`), port `3000`
- `video-worker` — Standalone NestJS BullMQ worker (`src/worker.ts` via `scripts/worker-entrypoint.sh`, `init: true`, `stop_grace_period: 35s`, `cpus: ${VIDEO_WORKER_CPUS:-2}`, `mem_limit: ${VIDEO_WORKER_MEMORY:-2g}`, healthcheck polling `/tmp/worker-health`), no exposed port
- `db` — PostgreSQL 17, port `5432`, database `streamtube`, user/password `streamtube`
- `redis` — Redis 7 Alpine (`--appendonly yes --maxmemory-policy noeviction`), port `6379`
- `minio` — S3-compatible object storage (pinned `ghcr.io/coollabsio/minio` digest, `MINIO_API_STALE_UPLOADS_EXPIRY=24h`, `MINIO_API_CORS_ALLOW_ORIGIN`, network alias `minio.localhost`), API port `9000`, console port `9001`
- `minio-init` — One-shot init container creating `videos` and `thumbnails` buckets and verifying 24h stale upload expiry and active `cors_allow_origin`
- `mailpit` — Local SMTP server and web UI, SMTP port `1025`, web UI port `8025`

All verification and teardown commands run on the **host machine**:

```bash
# Verify NestJS is running (expect 200 + "Hello World!")
curl http://localhost:3000
make flow-video-large   # run from repository root: real 10 GiB non-blocking upload proof

# Verify infrastructure readiness
docker compose exec db pg_isready -U streamtube
docker compose exec redis redis-cli ping
docker compose exec minio mc ready local

# Check container logs
docker compose logs nestjs-api
docker compose logs video-worker
docker compose logs db

# Tear down the entire environment
docker compose down
```

## Commands

**Strict rule:** every `npm`, `npx`, `node`, `tsc`, and test command runs **inside the container**, never on the host. Running on the host causes env-var divergence (`DB_HOST` resolves to `localhost` instead of the Compose service), uses a different Node version, and produces results that do not reflect what runs in CI/prod.

### Container-only commands (always prefix with `docker compose exec nestjs-api`)

```bash
npm run start:dev                        # Dev server with hot-reload
npm run build                            # Compile to dist/
npm run start:prod                       # Run compiled API build
npm run start:worker:dev                 # Run standalone video worker via ts-node
npm run start:worker                     # Run compiled video worker (node dist/worker)

npm run migration:run                    # Run pending TypeORM migrations
npm run migration:revert                 # Revert last TypeORM migration
npm run openapi:export                   # Export OpenAPI specification to openapi.json

npm test                                 # Unit + integration tests (configured with --runInBand)
npm run test:watch                       # Tests in watch mode
npm run test:cov                         # Coverage report
npm run test:integration                 # Integration tests only (--runInBand)
npm run test:e2e                         # End-to-end tests (configured with --runInBand)

npx tsc --noEmit                         # Type-check (required before declaring a task done)
npm run lint                             # ESLint with auto-fix
npm run format                           # Prettier formatting
```

### Host-only commands (Docker / connectivity probes)

```bash
docker compose ps
docker compose logs nestjs-api
docker compose logs video-worker
docker compose exec db pg_isready -U streamtube
docker compose exec redis redis-cli ping
docker compose exec minio mc ready local
curl http://localhost:3000
make flow-video-large   # run from repository root: real 10 GiB non-blocking upload proof
```

### Test execution

Integration and e2e suites share a single test database. They **must** be run with `--runInBand`:

```bash
docker compose exec nestjs-api npm test           # already configured with --runInBand
docker compose exec nestjs-api npm run test:e2e   # already configured with --runInBand
```

Parallel execution causes FK violations, deadlocks, and cross-suite contamination because suites truncate or seed shared tables concurrently.

During active development, run only the tests related to the file being changed (`npm test -- path/to/file.spec.ts`). Before declaring a task done, run the full suite — see the global `CLAUDE.md` → "Definition of Done (Technical)".

## Long-running Processes

Commands that never exit (dev server, watch modes) must be run in background in the Bash tool — otherwise the agent blocks indefinitely waiting for the process to return.

This applies to: `start:dev`, `start:prod`, `test:watch`, and any other persistent process.

## Test Type Selection

Choose the suffix by what the test really does, not by where the code under test lives. The suffix is a contract that drives Jest config (`testRegex`, parallelism), CI steps, and reader expectations.

| Suffix                  | Purpose                                                              | DB / external I/O | Location                     |
|-------------------------|----------------------------------------------------------------------|-------------------|------------------------------|
| `*.spec.ts`             | **Unit** — pure logic, all collaborators mocked                      | Forbidden         | Next to the source file      |
| `*.integration-spec.ts` | **Integration** — exercises real DB, real repositories, real modules | Required          | Next to the source file      |
| `*.e2e-spec.ts`         | **End-to-end** — full HTTP cycle via `supertest`                     | Required          | `nestjs-project/test/`       |

A test that constructs a `TypeOrmModule.forRoot`, opens a connection, or hits the `db` service **must** be `*.integration-spec.ts`, never `*.spec.ts`. A test that boots the full Nest application and makes HTTP calls **must** be `*.e2e-spec.ts`.

Conventions for **how to write** each kind of test (mocking patterns, AAA structure, override strategies for global guards, etc.) live in `.claude/rules/nestjs-testing.md` and load when you edit a test file.

## Jest Configuration

These settings are required in `package.json` (jest config) and `test/jest-e2e.json` for the project's tests to work correctly:

- `setupFiles: ["dotenv/config"]` — without this, `.env` is not loaded inside the Jest process. `DB_HOST`, `REDIS_HOST`, `STORAGE_INTERNAL_ENDPOINT`, `JWT_SECRET`, etc. fall back to undefined or to the host's `localhost`, breaking container-to-container DNS.
- `testRegex: '.*\\.(spec|integration-spec)\\.ts$'` — covers both unit (`*.spec.ts`) and integration (`*.integration-spec.ts`) suffixes.
- `transformIgnorePatterns: ["/node_modules/(?!(@nestjs/bullmq|@nestjs/bull-shared)/)"]` — required because `@nestjs/bullmq@12` and `@nestjs/bull-shared@12` ship ESM (`"type": "module"`).
- **BullMQ queue isolation in tests:** integration/E2E tests that enqueue/consume BullMQ jobs override `BULLMQ_PREFIX` with a unique `bull-test-*` namespace, set `RECONCILE_ENABLED=false` when booting `WorkerModule` outside scheduler tests, and clean up with `queue.obliterate({ force: true })` so test jobs never leak to the live `video-worker` container.
- **Hardened Phase 03 test layout:** real-DB/MinIO/FFmpeg tests use `*.integration-spec.ts` (including `videos.module.integration-spec.ts`, `storage.service.integration-spec.ts`, `ffmpeg.service.integration-spec.ts`, `video-reconciler.service.integration-spec.ts`, `video-maintenance.integration-spec.ts`, `worker.module.integration-spec.ts`); full-pipeline video processing and HTTP/CORS/OpenAPI hardening live in `test/videos-pipeline.e2e-spec.ts`, `test/videos-hardening.e2e-spec.ts`, and `test/swagger.e2e-spec.ts`.

Do not add new test-file suffixes; if a new test type is needed, update the regex deliberately.

## Environment File Conventions

`.env` is parsed by both Docker Compose and `dotenv` — values containing shell-special characters (`<`, `>`, `|`, `&`, spaces) **must be quoted** or rewritten:

```dotenv
# Wrong — the unquoted angle brackets are shell redirection syntax and break parsing
MAIL_FROM=StreamTube <noreply@streamtube.local>

# Right — quote the value
MAIL_FROM="StreamTube <noreply@streamtube.local>"
```

Whenever possible, prefer storing only the bare address in `.env` and composing display names in code (e.g., in `mail.config.ts`) so the file stays shell-safe.

## Build Assets

`tsc` (and therefore `nest build`) only emits compiled `.ts` files to `dist/`. Any non-TypeScript runtime asset — Handlebars templates (`.hbs`), JSON fixtures, static config files, etc. — must be declared in `nest-cli.json` under `compilerOptions.assets` (with `watchAssets: true` for dev). Without that, the file exists in `src/` but is missing in `dist/` and runtime fails only after build.

## Architecture

NestJS 11 with standard modular structure. Source lives in `src/`, compiled output in `dist/`.

- **HTTP API (`src/main.ts` + `AppModule`):** imports `AuthModule`, `QueueModule`, `StorageModule`, and `VideosModule` (with `UsersModule`, `ChannelsModule`, and `MailModule` composed via domain dependencies). Global `JwtAuthGuard` (opt-out via `@Public()`), global `ThrottlerGuard` (`10 req/min` default, overridden via `@Throttle()` on high-frequency video endpoints), global `ValidationPipe` (`whitelist`, `forbidNonWhitelisted`, `transform`), and global `DomainExceptionFilter` + `ValidationExceptionFilter`.
- **Standalone Video Worker (`src/worker.ts` + `WorkerModule`):** runs as a separate NestJS `ApplicationContext` (`video-worker` Compose service, no HTTP listener, `app.enableShutdownHooks([], { useProcessExit: true })`) importing `ConfigModule`, `TypeOrmModule` (`User`, `Channel`, `Video`), `StorageModule`, and `QueueModule`, providing `FfmpegService`, `VideoProcessingProcessor`, `WorkerHeartbeatService`, `VideoMaintenanceScheduler`, `VideoMaintenanceProcessor`, and `VideoReconcilerService`.
- Controllers handle HTTP routing; Services hold business logic; both are scoped to their module.

## Videos, Storage, Queue & Worker (Phase 03)

### Modules & Responsibilities

- **`StorageModule` (`src/storage/`):** AWS SDK v3 (`@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`) with dual S3 clients (`INTERNAL_S3_CLIENT` for container-to-MinIO API/worker operations; `PUBLIC_S3_CLIENT` for client-facing presigned upload part URLs), `forcePathStyle: true`, and `requestChecksumCalculation: 'WHEN_REQUIRED'`. Bucket/key conventions: `videos` bucket (`<channelId>/<videoId>/original.<ext>`) and `thumbnails` bucket (`<channelId>/<videoId>/thumbnail.jpg`).
- **`QueueModule` (`src/queue/`):** BullMQ on Redis (`@nestjs/bullmq`, `bullmq`, `ioredis`), registering two queues: `video-processing` (`process-video` jobs with `ProcessVideoJobData: { videoId, channelId, storageKey, mimeType }`, deduplicated via `jobId: videoId`, 3 attempts with 5s exponential backoff) and `video-maintenance` (`reconcile-videos` jobs driven by the BullMQ v6 `video-reconcile` job scheduler), both scoped by configurable `BULLMQ_PREFIX`.
- **`VideosModule` (`src/videos/`):** `Video` entity (`videos` table via `1797986153857-CreateVideos.ts`, linked to `channels` with `ON DELETE CASCADE`), `VideoStatus` enum (`DRAFT` → `PROCESSING` → `READY` | `FAILED`), 11-char Base64URL `short_code` (`short-code.util.ts`), RFC 9110 range parser (`range-parser.util.ts`), RFC 6266/5987 filename util (`video-filename.util.ts`), and safe stream piping/cleanup util (`stream-response.util.ts`). Max upload size: `10_737_418_240` bytes (10 GiB), max 10,000 parts; allowed MIME types: `video/mp4`, `video/webm`, `video/quicktime`, `video/x-matroska`.
- **`WorkerModule` (`src/worker/` + `src/worker.ts`):** `VideoProcessingProcessor` consumes `video-processing` jobs with `WORKER_CONCURRENCY`, fetches an internal presigned GET URL, runs system `ffprobe` and `ffmpeg` via `FfmpegService` (`execFile`, timeout `FFMPEG_TIMEOUT_MS`, restricted via `-protocol_whitelist http,https,tcp,tls` and `-format_whitelist mov,mp4,m4a,3gp,3g2,mj2,matroska,webm` to prevent SSRF via disguised playlists/concat scripts), uploads a JPEG thumbnail (`<= 1280x720`, preserving aspect ratio, at `min(5s, 10% duration)` with `0s` fallback), and updates the video to `READY` (or `FAILED` with sanitized `processing_error` immediately on `PermanentMediaError`/missing object or after exhausting retries on transient failures). `WorkerHeartbeatService` maintains `/tmp/worker-health` for the Compose healthcheck. `VideoMaintenanceScheduler` upserts the BullMQ v6 `video-reconcile` job scheduler (job name `reconcile-videos`) on startup, or skips registration when `RECONCILE_ENABLED=false`; `VideoMaintenanceProcessor` (`concurrency: 1`) delegates to `VideoReconcilerService`, which acquires PostgreSQL session advisory lock `3040001` via a dedicated `QueryRunner` to abort/delete abandoned `DRAFT` uploads and re-enqueue or fail stuck `PROCESSING` records.

### Video Endpoints (`/videos`)

| Method & Path | Auth | Status | Throttle | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| `POST /videos/uploads/init` | JWT | `201` | Global (`10/min`) | Pre-register `DRAFT` video + initiate S3 multipart upload |
| `POST /videos/:id/uploads/parts` | JWT (owner) | `200` | `1200/min` | Generate presigned PUT URL for part `1..10000` |
| `GET /videos/:id/uploads/parts` | JWT (owner) | `200` | `120/min` | List uploaded parts from storage to resume upload |
| `POST /videos/:id/uploads/complete` | JWT (owner) | `202` | Global (`10/min`) | Assemble multipart upload, set `PROCESSING`, enqueue `process-video` (idempotent on `PROCESSING`/`READY`) |
| `POST /videos/:id/uploads/abort` | JWT (owner) | `204` | Global (`10/min`) | Abort active multipart upload and delete `DRAFT` record |
| `GET /videos/:id/status` | JWT (owner) | `200` | `120/min` | Get owner lifecycle status, metadata, `processingError`, and URLs |
| `GET /videos/:shortCode` | `@Public()` | `200` | `120/min` | Get public metadata and delivery URLs (`READY` videos only; `409` otherwise) |
| `GET /videos/:shortCode/stream` | `@Public()` | `206` / `200` / `416` | `600/min` | Stream `READY` video via RFC 9110 single byte-range (capped by `STREAM_CHUNK_BYTES`) |
| `GET /videos/:shortCode/download` | `@Public()` | `200` | `60/min` | Stream full `READY` video with `Content-Disposition: attachment` |
| `GET /videos/:shortCode/thumbnail` | `@Public()` | `200` | `300/min` | Stream JPEG thumbnail (`Cache-Control: public, max-age=86400`) |

### Phase 03 Environment Variables

Validated via Joi in `src/config/env.validation.ts` (standard local examples in `nestjs-project/.env.example`):

- **Object Storage (`src/config/storage.config.ts`):**
  - `STORAGE_INTERNAL_ENDPOINT` (default `http://minio:9000`)
  - `STORAGE_PUBLIC_ENDPOINT` (optional; falls back to `STORAGE_INTERNAL_ENDPOINT`; `.env.example` sets `http://minio.localhost:9000` so host and containers share the same SigV4 endpoint)
  - `MINIO_API_CORS_ALLOW_ORIGIN` (Compose-level MinIO server-wide CORS allowlist, default `http://localhost:3001,http://127.0.0.1:3001`; not validated by NestJS Joi)
  - `STORAGE_ACCESS_KEY` (required), `STORAGE_SECRET_KEY` (required)
  - `STORAGE_REGION` (default `us-east-1`)
  - `STORAGE_VIDEOS_BUCKET` (default `videos`), `STORAGE_THUMBNAILS_BUCKET` (default `thumbnails`)
  - `STORAGE_PRESIGN_TTL_SECONDS` (default `900`)
  - `STORAGE_PART_SIZE_BYTES` (min `5242880`, default `10485760`)
  - `STREAM_CHUNK_BYTES` (default `2097152`)
- **Queue & Worker (`src/config/queue.config.ts`):**
  - `REDIS_HOST` (default `redis`), `REDIS_PORT` (default `6379`)
  - `BULLMQ_PREFIX` (optional, default `bull`; omitted from `.env.example`, primarily overridden in integration tests for queue isolation)
  - `WORKER_CONCURRENCY` (default `2`)
  - `FFMPEG_TIMEOUT_MS` (default `30000`)
  - `RECONCILE_ENABLED` (default `'true'`; `'true'` | `'false'` string per `SWAGGER_ENABLED` convention)
  - `RECONCILE_INTERVAL_MS` (default `300000`)
  - `RECONCILE_DRAFT_TTL_HOURS` (default `24`)
  - `RECONCILE_PROCESSING_STALE_MINUTES` (default `15`)
  - `RECONCILE_BATCH_SIZE` (default `50`)

## Code Conventions

- **TypeScript:** `nodenext` module resolution, `ES2023` target, `strictNullChecks` on, `noImplicitAny` off
- **Decorators:** `emitDecoratorMetadata` + `experimentalDecorators` enabled — required for NestJS DI
- **Prettier:** single quotes, trailing commas everywhere
- **ESLint:** `no-explicit-any` allowed; `no-floating-promises` and `no-unsafe-argument` are warnings

## REST Conventions

This is a RESTful API. All endpoints must follow standard REST conventions — correct HTTP methods, proper status codes, plural resource nouns, and consistent URL structure. Details are enforced via rules on controller files.
