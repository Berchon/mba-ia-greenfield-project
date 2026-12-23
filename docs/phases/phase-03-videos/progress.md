# phase-03-videos — Progress

**Status:** completed
**SIs:** 7/7 completed

### SI-03.1 — Set Up Infrastructure, Environment Config, and Dependencies
- **Status:** completed
- **Tests:** `env.validation.integration-spec.ts` passing (full suite: 23/23 suites, 149/149 tests; e2e: 3/3 suites, 52/52 tests; `tsc --noEmit` & `lint` exit 0)
- **Observations:**
  - **MinIO multipart cleanup:** MinIO rejects per-bucket `<AbortIncompleteMultipartUpload>` XML lifecycle rules via `mc ilm rule import` (`400 InvalidArgument`). Enforced the 24h equivalent server-wide via `MINIO_API_STALE_UPLOADS_EXPIRY=24h` and `MINIO_API_STALE_UPLOADS_CLEANUP_INTERVAL=6h` in `compose.yaml` (verified by `minio-init`). Recorded the AWS S3/R2 per-bucket lifecycle action in `docs/deployment-notes.md` and added a Stage 4 audit checkbox to `.agents/workflow/ACCEPTANCE_CHECKLIST.md`.
  - **MinIO image provenance:** Official `minio/minio`, `minio/mc`, and `quay.io/minio/*` repositories are no longer reachable (`denied` / `no such manifest`). Both `minio` and `minio-init` pin the third-party mirror `ghcr.io/coollabsio/minio:RELEASE.2025-10-15T17-29-55Z@sha256:69b55a1c1c5dc285ce04db96689f5b2102317fc77a50680a1874ca6efd1c87f9` by immutable digest for local dev/testing (production guidance logged in `docs/deployment-notes.md`).
  - **BullMQ version drift:** `npm install` resolved `bullmq@^6.9.0` alongside `@nestjs/bullmq@^12.1.0` (which lists `^6.0.0` in `peerDependencies` and uses `6.9.0` in `devDependencies`), whereas `library-refs.md` lists `bullmq ^5.x`. Kept `^6.9.0`; verify v6 APIs via Context7 and update `library-refs.md` when implementing `SI-03.3` and `SI-03.6`.
  - **Public endpoint fallback:** `STORAGE_PUBLIC_ENDPOINT` is optional in `env.validation.ts` and falls back to `STORAGE_INTERNAL_ENDPOINT` inside `storage.config.ts` (matching the spec's effective behavior and covered by `env.validation.integration-spec.ts`).

### SI-03.2 — Implement StorageModule with Dual-Endpoint S3/MinIO Client
- **Status:** completed
- **Tests:** `storage.module.spec.ts`, `storage.service.spec.ts`, `storage.service.integration-spec.ts` passing (3/3 suites, 19/19 tests; full suite: 26/26 suites, 168/168 tests; e2e: 3/3 suites, 52/52 tests; `tsc --noEmit` & `lint` exit 0)
- **Observations:**
  - **Reviewer minor note (`getObjectStream` error type):** `StorageService.getObjectStream` throws a plain `Error` if `response.Body` is not a Node.js `Readable`. Kept as-is intentionally so the infrastructure `StorageModule` stays decoupled from domain exceptions; `VideosService` will map errors to `DomainException` in `SI-03.7`.
  - **Reviewer minor note (`storage.config.ts` non-null assertions):** `STORAGE_ACCESS_KEY!` and `STORAGE_SECRET_KEY!` rely on `env.validation.ts` Joi `.required()` checks from `SI-03.1`. Left untouched (out of scope for `SI-03.2`).
  - **Reviewer minor note (`storage.service.integration-spec.ts` cleanup):** Keys are pushed to `createdObjects` before uploading and deleted in `afterAll` with `.catch(() => undefined)` intentionally so partially created objects are still cleaned up without masking test failures; the Range stream destroy check (`streamToDestroy.body.destroy()`) is verified in the integration spec.

### SI-03.3 — Implement QueueModule and Video Processing Queue Contract
- **Status:** completed
- **Tests:** `queue.module.spec.ts`, `video-queue.service.spec.ts`, `video-queue.service.integration-spec.ts` passing (3/3 suites, 3/3 tests; full suite: 29/29 suites, 171/171 tests; e2e: 3/3 suites, 52/52 tests; `tsc --noEmit` & `lint` exit 0)
- **Observations:**
  - **BullMQ v6 + `ioredis`:** `bullmq@^6.9.0` treats `ioredis` as an optional dependency; installed `ioredis` explicitly in `nestjs-project/package.json` so `connection: { host, port }` connects to Redis.
  - **Jest ESM compatibility:** `@nestjs/bullmq@12.1.0` and `@nestjs/bull-shared@12.1.0` ship ESM (`"type": "module"`). Node `v25.6.0` loads them natively at runtime, while Jest requires `transformIgnorePatterns: ["/node_modules/(?!(@nestjs/bullmq|@nestjs/bull-shared)/)"]` in both `nestjs-project/package.json` and `nestjs-project/test/jest-e2e.json`.
  - **Library docs update:** Updated `docs/phases/phase-03-videos/library-refs.md` from `bullmq ^5.x` to `^6.x` after verifying `jobId`, `delay`, `attempts`, `backoff`, `removeOnComplete`, and `removeOnFail` via Context7.
  - **Production Redis note:** Added a `## Message Queue (Redis / BullMQ)` reminder to `docs/deployment-notes.md` for production auth, TLS, and `db` index configuration (local `QueueModule` remains minimal with `REDIS_HOST` and `REDIS_PORT`).

### SI-03.4 — Create Video Entity, Status Enum, Short Code Utility, and TypeORM Migration
- **Status:** completed
- **Tests:** `short-code.util.spec.ts`, `video.entity.integration-spec.ts`, `channels.service.integration-spec.ts`, `migrations.integration-spec.ts` passing (4/4 suites, 14/14 tests; full suite: 31/31 suites, 180/180 tests; e2e: 3/3 suites, 52/52 tests; `tsc --noEmit` & `lint` exit 0)
- **Observations:**
  - **Temporary `AppModule` entity registration:** Added `entities: [Video]` alongside `autoLoadEntities: true` in `nestjs-project/src/app.module.ts` so `AppModule` and `auth.e2e-spec.ts` boot with `Channel`'s `@OneToMany(() => Video, ...)` relation before `VideosModule` exists. Remove `entities: [Video]` in `SI-03.5` when `VideosModule` registers `TypeOrmModule.forFeature([Video])`.
  - **Test `ALL_ENTITIES` propagation:** Added `Video` to the `ALL_ENTITIES` array in 10 existing test files that include `Channel` (required by TypeORM for the inverse `@OneToMany` metadata) and added `DELETE FROM "videos"` before `DELETE FROM "channels"` in `cleanAllTables()`.
  - **Reviewer minor note (`bigint` transformer range):** `bigintNumberTransformer.to` in `video.entity.ts` passes values through without range validation; input bounds (`1`..`10737418240`) will be enforced by the `SI-03.5` DTO.
  - **Independent reviewer verdict:** `APPROVED` (`claude-sonnet-5-5-medium`, 0 `BLOCKING`, 0 `MAJOR`, 2 `MINOR`).

### SI-03.5 — Implement Multipart Video Upload Lifecycle and Owner Status Endpoints
- **Status:** completed
- **Tests:** `videos.module.spec.ts`, `videos.service.spec.ts`, `videos.service.integration-spec.ts`, `storage.service.spec.ts`, `storage.service.integration-spec.ts` passing (5/5 suites, 64/64 tests; full suite: 34/34 suites, 226/226 tests; e2e: 3/3 suites, 52/52 tests; `tsc --noEmit` & `lint` exit 0)
- **Observations:**
  - **Removed temporary `AppModule` entity registration:** Dropped `entities: [Video]` from `nestjs-project/src/app.module.ts` now that `VideosModule` registers `TypeOrmModule.forFeature([Video])` with `autoLoadEntities: true`.
  - **Cross-SI `StorageModule` checksum fix:** Added `requestChecksumCalculation: 'WHEN_REQUIRED'` to `createS3Client` in `nestjs-project/src/storage/storage.module.ts` (confirmed via Context7 for AWS SDK v3 `3.1196.0`) so presigned `UploadPartCommand` URLs omit empty-body `x-amz-checksum-crc32` / `x-amz-sdk-checksum-algorithm` params that real AWS S3 rejects with `BadDigest`. Verified in both `storage.service.integration-spec.ts` and `videos.service.integration-spec.ts`.
  - **Throttling overrides:** Global `ThrottlerGuard` (`10 req/min` in `auth.module.ts`) would break 10 GiB uploads (~1,024 parts). Added `@Throttle` overrides on `presignUploadPart` (`1200/min`), `listUploadParts` (`120/min`), and `getVideoStatus` (`120/min`). `initiateUpload`, `completeUpload`, and `abortUpload` remain on the global `10/min` per-IP limit (monitor for users behind shared NAT).
  - **Resilience & concurrency hardening:** Re-enqueues `process-video` on `PROCESSING` replay (deduplicated by `jobId: video.id`) to prevent stuck `PROCESSING` rows after transient Redis failures; classifies S3 completion errors so only 4xx client rejections (excluding `401`/`403`) return `400 UPLOAD_COMPLETION_FAILED` while 5xx/auth/network/`headObject` failures log and rethrow; falls back to `headObject` on `NoSuchUpload` during `completeUpload`; in `abortUpload`, executes conditional `DELETE ... WHERE status = 'DRAFT'` *before* best-effort `deleteObject` on `NoSuchUpload` so a losing abort never deletes a winning `completeUpload`'s live object; replaced silent `.catch(() => undefined)` swallows with `try/catch` + `logger.warn`; rejects control characters (including NUL and CR/LF) in `fileName`.
  - **Deferred notes for `SI-03.7` / backlog:**
    - `openapi:export` runs under `ts-node` without the Swagger CLI plugin and `src/metadata.ts` is an empty stub (pre-existing repo issue already affecting `RegisterDto`); address before/during `SI-03.7` OpenAPI regeneration so request DTO schemas are emitted properly.
    - Extract `sanitizeBaseFileName` / `deriveVideoExtension` / `deriveTitleFromFileName` from `videos.service.ts` into a shared util when `SI-03.7` needs `Content-Disposition` sanitization (also apply RFC 6266 encoding).
    - Express default `100 KB` JSON body limit rejects `completeUpload` payloads above ~1,550 parts (e.g., 10 GiB at 5 MiB part size = 2,048 parts); consider raising limit or documenting minimum part size.
    - Optional hardening: sum `listParts` sizes prior to `completeMultipartUpload`; exclude `408`/`429`/`NoSuchBucket` from `isClientS3CompletionError`; assert `delete`-before-`deleteObject` call order in `abortUpload` unit test; reconcile `TD-07` prose ("abort/re-upload `FAILED`") with the `DRAFT`-only `abortUpload` contract; consider a janitor for stale `DRAFT` rows whose 24h multipart upload expired.
  - **Independent reviewer verdicts:** Initial review (`claude-sonnet-5-5-high`) returned `APPROVED` (`0 BLOCKING / 0 MAJOR / 0 MINOR`) after resolving `MAJOR-1` + `MINOR-1/2/4/5`. Deep-context re-audit (`claude-sonnet-5-5-high`, full docs + `SI-03.1`–`SI-03.7`) returned `CHANGES_REQUESTED` (`0 BLOCKING / 4 MAJOR / 9 MINOR`), all `MAJOR`s (`M1`–`M4`) and `MINOR-1/2/3/7` resolved (plus abort-vs-complete delete race caught before Round 2), final Round 2 verdict: `APPROVED` (`0 BLOCKING / 0 MAJOR / 3 MINOR` non-blocking notes listed above).

### SI-03.6 — Implement Standalone Video Processing Worker with FFprobe and FFmpeg
- **Status:** completed
- **Tests:** `worker.module.spec.ts`, `ffmpeg.service.spec.ts`, `video-processing.processor.spec.ts`, `video-processing.processor.integration-spec.ts` passing (4/4 suites, 28/28 tests; full suite: 38/38 suites, 254/254 tests; e2e: 3/3 suites, 52/52 tests; `tsc --noEmit`, `build`, & `lint` exit 0)
- **Observations:**
  - **Queue prefix isolation (`BULLMQ_PREFIX`):** Added optional `BULLMQ_PREFIX` (default `'bull'`) in `queue.config.ts`, `env.validation.ts`, and `queue.module.ts` so `video-processing.processor.integration-spec.ts`, `video-queue.service.integration-spec.ts`, and `videos.service.integration-spec.ts` each run under a unique `bull-test-*` namespace with `queue.obliterate({ force: true })` teardown — zero test jobs leak to the live `video-worker` container and zero `bull-test-*` keys remain in Redis.
  - **Graceful shutdown & Docker lifecycle:** Wired `video-worker` in `compose.yaml` with `init: true`, `stop_grace_period: 35s` (above `FFMPEG_TIMEOUT_MS=30000`), and direct `ts-node` exec form so `SIGTERM` triggers NestJS shutdown hooks cleanly in `0.2s` without binding port `3000`; rebuilt `nestjs-api` image from `Dockerfile.dev` so `ffmpeg`/`ffprobe` are present in both containers.
  - **Error classification rationale (`ENOENT`/`EACCES`):** Treated spawn/permission errors (`ENOENT`, `EACCES`) as `TransientMediaError` intentionally — binary/node misconfiguration is an infrastructure fault rather than corrupt media, allowing retry across healthy workers and still persisting `FAILED` if all 3 attempts fail.
  - **Reviewer minor notes (non-blocking):** `worker.module.spec.ts` connects to real Compose PostgreSQL when compiling `WorkerModule` (matching the plan filename and existing module compilation specs); `nestjs-project/CLAUDE.md` worker documentation deferred to Stage 4 (Closing); optional polish items logged (`queue.config.ts` `.trim()` on `BULLMQ_PREFIX`, extra `env.validation` cases for custom/blank prefix, closing worker before `obliterate()`, and probing thumbnail dimensions on the `<5s` test).
  - **Independent reviewer verdicts:** Round 1 (`claude-sonnet-5-5-high`) returned `APPROVED` (`0 BLOCKING / 0 MAJOR / 5 MINOR`). After resolving `MINOR-2` (`BULLMQ_PREFIX` isolation) and `MINOR-3` (`stop_grace_period: 35s`), Round 2 (`gemini-4-neon-high`, isolated read-only `reviewer` subagent due to third-party 5h quota limit on Claude) returned `APPROVED` (`0 BLOCKING / 0 MAJOR / 3 MINOR`).

### SI-03.7 — Implement Video Metadata, Byte-Range Streaming, Download, and Thumbnail Endpoints
- **Status:** completed
- **Tests:** `range-parser.util.spec.ts`, `stream-response.util.spec.ts`, `domain-exception.filter.spec.ts`, `videos.service.spec.ts`, `openapi-export.integration-spec.ts`, `videos-playback.e2e-spec.ts` passing (full suite: 40/40 suites, 314/314 tests; e2e: 4/4 suites, 59/59 tests; `tsc --noEmit`, `build`, & `lint` exit 0)
- **Observations:**
  - **Shared utilities extracted:** Extracted `sanitizeBaseFileName`, `deriveVideoExtension`, `deriveTitleFromFileName`, and RFC 6266/5987 `buildContentDispositionAttachment` into `nestjs-project/src/videos/video-filename.util.ts`; extracted stream piping, `res.on('close')` socket cleanup, and pre-header error header-stripping into `nestjs-project/src/videos/stream-response.util.ts` (keeping `VideosController` thin and testable without controller unit tests).
  - **E2E sequential execution:** Added `--runInBand` to `test:e2e` in `nestjs-project/package.json` (matching `nestjs-project/CLAUDE.md`) so `auth.e2e-spec.ts` and `videos-playback.e2e-spec.ts` do not run `cleanAllTables` concurrently against the shared PostgreSQL instance.
  - **OpenAPI export parity:** Added explicit `@ApiProperty` / `@ApiPropertyOptional` decorators (reusing `videos.constants.ts` bounds) on `InitiateUploadDto`, `PresignPartDto`, and `CompleteUploadDto` so `npm run openapi:export` under `ts-node` emits populated Phase 03 schemas in `nestjs-project/openapi.json`; `openapi-export.integration-spec.ts` now asserts all 10 `/videos/*` endpoints, populated schemas, and exact parity with the committed `openapi.json`.
  - **Independent reviewer verdicts (`Gemini Neon (High)`, read-only):** Round 1 returned `CHANGES_REQUESTED` (`0 BLOCKING / 1 MAJOR / 3 MINOR`) identifying stale media/cache headers on pre-header stream errors (`MAJOR-1`) and pure non-Latin filename fallback coverage (`MINOR-2`). Both resolved (`stream-response.util.ts` + `stream-response.util.spec.ts` + non-Latin unit test); Round 2 returned `APPROVED` (`0 BLOCKING / 0 MAJOR / 2 MINOR` non-blocking notes: pragmatic `@ApiProperty` until CLI metadata is wired into `openapi:export`, and nullable `durationSeconds`/`width`/`height` matching the TypeORM entity under `strictNullChecks`).

### Stage 4 — Closing
- **Status:** completed (pending final independent review and human merge approval)
- **Documentation & Governance:**
  - Updated root `CLAUDE.md` and `nestjs-project/CLAUDE.md` to document implemented Phase 03 modules (`storage`, `queue`, `videos`, `worker`), all 10 `/videos/*` endpoints, environment variables, Docker Compose services (`redis`, `minio`, `minio-init`, `video-worker`), and Jest ESM / `BULLMQ_PREFIX` isolation notes (`AGENTS.md` and `GEMINI.md` symlinks verified intact across root, `nestjs-project/`, and `next-frontend/`).
  - Updated `docs/deployment-notes.md` with browser-facing `STORAGE_PUBLIC_ENDPOINT` & bucket CORS policy, Redis `noeviction`/persistence, reverse-proxy `1 MB` JSON body limit matching `main.ts`'s `1mb` Express JSON parser, standalone `video-worker` deployment/graceful shutdown, and stale `DRAFT` row cleanup guidance.
  - Updated `docs/diagrams/software-arch.mermaid` (`Message Queue`: `TBD` → `Redis / BullMQ`) and fixed shell-safe quoting of `MAIL_FROM` in `nestjs-project/.env.example`.
  - Verified Antigravity sync: `python3 .agents/scripts/sync-from-claude.py --check` exited `0` (`IN SYNC: 17 rules and 6 pipeline agents match .claude/.`).
- **Post-Closing Hardening & E2E Completion:**
  - Hardened S3 completion error classification in `VideosService` to exclude `408`, `429`, `NoSuchBucket`, and AWS S3 `RequestTimeout` from `400 UPLOAD_COMPLETION_FAILED` mapping; asserted DB `delete`-before-S3 `deleteObject` call order in `abortUpload` unit tests; trimmed `BULLMQ_PREFIX` in `queue.config.ts` with dedicated unit (`queue.config.spec.ts`) and validation tests; hardened `video-processing.processor.integration-spec.ts` to close `processor.worker` before `queue.obliterate({ force: true })` and assert non-upscaled `640x360` thumbnail dimensions on `<5s` videos; raised Express JSON body limit to `1mb` in `src/main.ts`.
  - Implemented `nestjs-project/test/videos-uploads.e2e-spec.ts` covering all 8 scenarios (`1.1`–`4.1`) from `nestjs-project/specs/videos-uploads.plan.md` against real Compose PostgreSQL, MinIO, and Redis (`BULLMQ_PREFIX` isolated with `queue.obliterate({ force: true })`).
- **Docker & Definition of Done (inside `nestjs-api` container):**
  - `docker compose -f nestjs-project/compose.yaml ps -a`: `db`, `redis`, `minio`, `mailpit` Up (`healthy`); `minio-init` Exited (`0`); `nestjs-api` and `video-worker` Up (worker bound to `"video-processing"` with concurrency `2`).
  - Readiness probes: `pg_isready` (`accepting connections`), `redis-cli ping` (`PONG`), `mc ready local` (`The cluster 'local' is ready`); `redis-cli KEYS "bull-test-*"` empty (zero leaked test keys).
  - `npm test -- --runInBand`: 41/41 suites passed, 322/322 tests passed.
  - `npm run test:e2e`: 5/5 suites passed, 67/67 tests passed (`auth`, `videos-uploads`, `videos-playback`, `swagger`, `app`).
  - `npx tsc --noEmit`: exit `0`.
  - `npm run build`: exit `0`.
  - `npm run lint`: exit `0`.
- **Acceptance Checklist Audit:** All items in `.agents/workflow/ACCEPTANCE_CHECKLIST.md` Part A (Universal Phase Criteria & Disqualification Checks) and Part B (Phase 03 `INSTRUCTIONS.md` Criteria & Disqualification Checks) verified passing against repository artifacts, code, Compose services, live migrations, OpenAPI export, and Git Flow (`main` untouched at `8459b2f`).
