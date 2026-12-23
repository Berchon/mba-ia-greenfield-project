# phase-03-videos — Progress

**Status:** in_progress
**SIs:** 4/7 completed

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
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-03.6 — Implement Standalone Video Processing Worker with FFprobe and FFmpeg
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-03.7 — Implement Video Metadata, Byte-Range Streaming, Download, and Thumbnail Endpoints
- **Status:** pending
- **Tests:** pending
- **Observations:** none
