---
kind: task
name: task-phase-03-hardening
test_specs_aware: true
sources_mtime:
  docs/tasks/task-phase-03-hardening/context.md: "2026-12-23T16:43:37-03:00"
  docs/tasks/task-phase-03-hardening/library-refs.md: "2026-12-23T16:44:25-03:00"
  docs/decisions/technical-decisions-phase-03-hardening.md: "2026-12-23T16:39:15-03:00"
  docs/decisions/technical-decisions-phase-01-configuracao-base.md: "2026-12-18T01:53:58-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-22T02:01:34-03:00"
  docs/decisions/technical-decisions-phase-02-auth.md: "2026-12-16T20:07:37-03:00"
  docs/decisions/technical-decisions-openapi-docs-nestjs.md: "2026-12-16T20:07:37-03:00"
  docs/phases/phase-03-videos/context.md: "2026-12-22T02:01:34-03:00"
  .claude/skills/testing-guide-nestjs-project/SKILL.md: "2026-12-16T20:07:36-03:00"
---

# Task: Phase 03 Hardening

## Objective

Operational hardening, infrastructure resilience, background reconciliation, full-pipeline E2E isolation, and real 10 GiB non-blocking upload proof decisions for StreamTube Phase 03 (Video Upload and Processing).

---

## Step Implementations

### SI-1 — Harden `video-worker` bootstrap entrypoint, container healthcheck, and core infra defaults

**Description:** Make the standalone `video-worker` container resilient to fresh-clone startups (`node_modules` absence and pre-migration boot) while preserving PID 1 signal forwarding (`init: true`, `stop_grace_period: 35s`), adding a non-HTTP heartbeat healthcheck, enforcing Redis `noeviction`, aligning `DB_HOST` default to `db`, and fixing `worker.module` test classification.

**Technical actions:**

1. Create `nestjs-project/scripts/worker-entrypoint.sh` — poll calmly until `./node_modules/.bin/ts-node` exists (never running `npm install` inside `video-worker`, avoiding races on the bind mount with `nestjs-api`) and PostgreSQL reports `to_regclass('public.videos') IS NOT NULL` via a one-shot `node`/`pg` check, then `exec` `./node_modules/.bin/ts-node` so `tini` (`init: true`) forwards `SIGTERM` cleanly within `stop_grace_period: 35s` (`phase-03-hardening/TD-01`, `phase-03-videos/TD-05`).
2. Create `nestjs-project/src/worker/worker-heartbeat.service.ts` and integrate it into `WorkerModule` / `src/worker.ts` — write and periodically refresh `/tmp/worker-health` only after `WorkerModule` (`ApplicationContext`, TypeORM, and BullMQ) finishes bootstrapping, and remove `/tmp/worker-health` on `onApplicationShutdown` without opening any HTTP listener (`phase-03-hardening/TD-01`).
3. Update `nestjs-project/compose.yaml` — wire `video-worker` to `scripts/worker-entrypoint.sh` with `restart: unless-stopped`, preserve `init: true` and `stop_grace_period: 35s`, add a Docker `healthcheck` verifying both a live worker PID and fresh `/tmp/worker-health` timestamp, and add `--maxmemory-policy noeviction` alongside `--appendonly yes` on the `redis` service (`phase-03-hardening/TD-01`, `phase-03-videos/TD-01`).
4. Update `nestjs-project/src/config/env.validation.ts` — align `DB_HOST` default from `'localhost'` to `'db'` per Docker Networking rules (`phase-01-configuracao-base/TD-02`).
5. Rename `nestjs-project/src/worker/worker.module.spec.ts` to `nestjs-project/src/worker/worker.module.integration-spec.ts` (since `WorkerModule` connects to real PostgreSQL `db`) and verify heartbeat provider registration (`phase-03-hardening/TD-01`).

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `WorkerHeartbeatService` | Unit: `/tmp/worker-health` creation, periodic refresh, staleness threshold, and `onApplicationShutdown` removal (mocked fs/timers) | `nestjs-project/src/worker/worker-heartbeat.service.spec.ts` |
| `WorkerModule` | Integration: real `WorkerModule` bootstrap and heartbeat provider registration against Compose `db` and `redis` | `nestjs-project/src/worker/worker.module.integration-spec.ts` |

**Dependencies:** none

**Acceptance criteria:**

- Starting `video-worker` via `docker compose up -d` on a fresh workspace before `npm install` and `migration:run` waits calmly without exiting with code `127`, and starts automatically once `./node_modules/.bin/ts-node` and `public.videos` exist.
- `docker compose ps` reports `video-worker` as `healthy` via its live-PID and `/tmp/worker-health` freshness check with zero listening HTTP ports inside the container.
- Running `docker compose stop video-worker` terminates the worker cleanly within `stop_grace_period: 35s` with exit code `0` and removes `/tmp/worker-health`.
- If the worker heartbeat stops refreshing past the configured staleness threshold, Docker transitions `video-worker` to `unhealthy`.
- `redis` runs with `maxmemory-policy` set to `noeviction` alongside `appendonly yes`, and `env.validation.ts` resolves `DB_HOST` to `db` when unset.

---

### SI-2 — Unify presigned URL reachability via `minio.localhost` and enforce S3 CORS

**Description:** Unify host browser, host CLI script, and in-container test reachability for direct-to-storage presigned URLs under RFC 6761 `http://minio.localhost:9000` with a Docker Compose alias, `MINIO_API_CORS_ALLOW_ORIGIN` verification in `minio-init` and integration tests, and direct host script uploads without `Host`-header spoofing.

**Technical actions:**

1. Update `nestjs-project/compose.yaml` — attach the `minio.localhost` Compose network alias to the `minio` service and configure `MINIO_API_CORS_ALLOW_ORIGIN` explicitly on `minio` with zero extra containers (`phase-03-hardening/TD-02`, `phase-03-videos/TD-02`).
2. Update `minio-init` in `nestjs-project/compose.yaml` — verify `cors_allow_origin` via `mc admin config get local api` alongside existing `videos`/`thumbnails` bucket creation and `stale_uploads_expiry=24h` checks (`phase-03-hardening/TD-02`, `phase-03-videos/TD-03`).
3. Update `nestjs-project/.env.example` (and local `.env` convention) — keep `STORAGE_INTERNAL_ENDPOINT=http://minio:9000`, set `STORAGE_PUBLIC_ENDPOINT=http://minio.localhost:9000`, and declare `MINIO_API_CORS_ALLOW_ORIGIN` (`phase-03-hardening/TD-02`).
4. Update `scripts/manual-flows/lib/http.ts` — upload directly to `minio.localhost` presigned URLs without `Host`-header spoofing, retaining fallback handling only for explicit `minio` overrides or legacy Linux NSS environments (`phase-03-hardening/TD-02`).
5. Extend `nestjs-project/src/storage/storage.service.integration-spec.ts` — verify presigned upload part URLs signed with `http://minio.localhost:9000` accept real SigV4 `PUT` requests from inside `nestjs-api` and return HTTP CORS preflight/response headers (`Access-Control-Allow-Origin`, `PUT`/`GET`/`HEAD`, and `Access-Control-Expose-Headers` containing `ETag`) (`phase-03-hardening/TD-02`, `phase-03-videos/TD-02`).

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `StorageService` | Integration: real SigV4 `PUT` to `http://minio.localhost:9000` presigned URL and HTTP CORS preflight/response `ETag` verification against MinIO | `nestjs-project/src/storage/storage.service.integration-spec.ts` |

**Dependencies:** none

**Acceptance criteria:**

- `minio-init` exits with code `0` after ensuring `videos` and `thumbnails` buckets exist, confirming `stale_uploads_expiry=24h`, and verifying `cors_allow_origin` via `mc admin config get local api`.
- `POST /videos/:id/uploads/parts` returns a presigned upload URL targeting `http://minio.localhost:9000/...` when `STORAGE_PUBLIC_ENDPOINT=http://minio.localhost:9000`.
- A direct HTTP `PUT` to the `http://minio.localhost:9000/...` presigned URL succeeds with `200 OK` and a non-empty `ETag` header from both inside `nestjs-api` and the host machine without `Host`-header spoofing.
- Cross-origin preflight (`OPTIONS`) and upload (`PUT`) requests against `http://minio.localhost:9000` return `Access-Control-Allow-Origin`, allow `PUT`/`GET`/`HEAD`, and include `ETag` in `Access-Control-Expose-Headers`.
- `scripts/manual-flows/lib/http.ts` completes presigned uploads directly to `http://minio.localhost:9000` while retaining fallback routing only for explicit `minio` host overrides.

---

### SI-3 — Register `video-maintenance` queue, reconciliation config, and BullMQ v6 job scheduler

**Description:** Add typed reconciliation configuration with exact decided defaults, register the dedicated `video-maintenance` BullMQ queue, and wire idempotent BullMQ v6 `upsertJobScheduler()` registration plus `VideoMaintenanceProcessor` (`concurrency: 1`) exclusively inside `WorkerModule`.

**Technical actions:**

1. Extend `nestjs-project/src/config/queue.config.ts`, `nestjs-project/src/config/env.validation.ts`, and `nestjs-project/.env.example` — add Joi-validated reconciliation settings (`RECONCILE_ENABLED` default `true`, `RECONCILE_INTERVAL_MS`, `RECONCILE_DRAFT_TTL_HOURS` default `24`, `RECONCILE_PROCESSING_STALE_MINUTES` default `15`, `RECONCILE_BATCH_SIZE` default `50`) following the `registerAs()` config convention (`phase-03-hardening/TD-03`, `phase-03-hardening/TD-04`, `phase-03-hardening/TD-05`, `phase-01-configuracao-base/TD-01`, `phase-01-configuracao-base/TD-02`, `phase-01-configuracao-base/TD-03`).
2. Update `nestjs-project/src/queue/queue.constants.ts` and `nestjs-project/src/queue/queue.module.ts` — define `VIDEO_MAINTENANCE_QUEUE` (`'video-maintenance'`), `VIDEO_RECONCILE_SCHEDULER_ID` (`'video-reconcile'`), and `RECONCILE_VIDEOS_JOB` (`'reconcile-videos'`), register `VIDEO_MAINTENANCE_QUEUE` alongside `VIDEO_PROCESSING_QUEUE` via `BullModule.registerQueue`, and keep `BullModule.forRootAsync` `prefix` wired to `queueConfig.prefix` (per `### Events/Messages → reconcile-videos`, `phase-03-hardening/TD-03`, `phase-03-hardening/TD-05`, `phase-03-videos/TD-01`).
3. Create `nestjs-project/src/worker/video-maintenance.scheduler.ts` (`OnModuleInit`) — when `RECONCILE_ENABLED` is `true`, call `maintenanceQueue.upsertJobScheduler('video-reconcile', { every: intervalMs }, { name: 'reconcile-videos', data: {}, opts: { attempts: 1, removeOnComplete: 20, removeOnFail: 50 } })` without setting `jobId`, `delay`, `deduplication`, or `repeat` in `JobTemplate.opts`; skip registration when `RECONCILE_ENABLED=false` (per `### Events/Messages → reconcile-videos`, `phase-03-hardening/TD-03`, `phase-03-hardening/TD-05`).
4. Create `nestjs-project/src/worker/video-maintenance.processor.ts` (`@Processor(VIDEO_MAINTENANCE_QUEUE, { concurrency: 1 })` extending `WorkerHost`) — consume `reconcile-videos` ticks isolated from `video-processing` worker concurrency and delegate to the reconciliation handler (`phase-03-hardening/TD-03`).
5. Register `VideoMaintenanceScheduler` and `VideoMaintenanceProcessor` in `WorkerModule` only (never in `AppModule`) so `nestjs-api` stays completely decoupled from maintenance scheduling (`phase-03-hardening/TD-03`).

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `queueConfig` | Unit: defaults (`RECONCILE_ENABLED=true`, `RECONCILE_DRAFT_TTL_HOURS=24`, `RECONCILE_PROCESSING_STALE_MINUTES=15`, `RECONCILE_BATCH_SIZE=50`) and numeric/boolean parsing | `nestjs-project/src/config/queue.config.spec.ts` |
| `env.validation` | Integration: Joi validation defaults and bounds for `DB_HOST=db` and all `RECONCILE_*` env vars | `nestjs-project/src/config/env.validation.integration-spec.ts` |
| `VideoMaintenanceScheduler` | Unit: calls `upsertJobScheduler` with v6 template options when enabled and skips when `RECONCILE_ENABLED=false` | `nestjs-project/src/worker/video-maintenance.scheduler.spec.ts` |
| `VideoMaintenanceProcessor` | Unit: dispatches `reconcile-videos` jobs and ignores unexpected job names | `nestjs-project/src/worker/video-maintenance.processor.spec.ts` |
| `VideoMaintenanceScheduler` / `QueueModule` | Integration: verifies `getJobScheduler('video-reconcile')` exists in Redis under an isolated `BULLMQ_PREFIX` and deduplicates across repeated boots | `nestjs-project/src/worker/video-maintenance.integration-spec.ts` |

**Dependencies:** SI-1 (`WorkerModule` lifecycle and readiness are established before adding maintenance scheduler and processor providers)

**Acceptance criteria:**

- Booting `WorkerModule` with `RECONCILE_ENABLED=true` registers exactly one BullMQ job scheduler keyed `video-reconcile` on `video-maintenance` targeting `reconcile-videos` with `attempts: 1`, `removeOnComplete: 20`, and `removeOnFail: 50`.
- Restarting or booting multiple `WorkerModule` instances against the same Redis namespace preserves exactly one `video-reconcile` job scheduler without duplicating schedules.
- Booting `WorkerModule` with `RECONCILE_ENABLED=false` registers no `video-reconcile` job scheduler in Redis.
- Booting `AppModule` does not instantiate `VideoMaintenanceScheduler` or `VideoMaintenanceProcessor` and does not consume jobs from `video-maintenance`.
- Overriding `BULLMQ_PREFIX` isolates all `video-maintenance` scheduler and job keys in Redis from the default `bull` namespace, and default reconciliation config values resolve to `RECONCILE_ENABLED=true`, `RECONCILE_DRAFT_TTL_HOURS=24`, `RECONCILE_PROCESSING_STALE_MINUTES=15`, and `RECONCILE_BATCH_SIZE=50`.

---

### SI-4 — Implement `VideoReconcilerService` with advisory lock, abandoned `DRAFT` cleanup, and stuck-`PROCESSING` recovery

**Description:** Implement crash-safe background reconciliation in `VideoReconcilerService` using a PostgreSQL session advisory lock on a dedicated `QueryRunner`, bounded `RECONCILE_BATCH_SIZE` (`50`) sweeps, race-safe conditional SQL, and BullMQ `video-processing` job inspection to clean expired `DRAFT` records (`RECONCILE_DRAFT_TTL_HOURS`, default `24`) and heal stuck `PROCESSING` rows (`RECONCILE_PROCESSING_STALE_MINUTES`, default `15`).

**Technical actions:**

1. Create `nestjs-project/src/worker/video-reconciler.service.ts` (`VideoReconcilerService`) — acquire a PostgreSQL session advisory lock via `dataSource.createQueryRunner()` → `connect()` → `SELECT pg_try_advisory_lock($1) AS acquired` (returning immediately when not acquired) and release via `SELECT pg_advisory_unlock($1)` + `queryRunner.release()` in `finally`, keeping no open DB transaction across external S3 or Redis I/O (per `### Events/Messages → reconcile-videos`, `phase-03-hardening/TD-04`).
2. Implement the bounded expired-`DRAFT` sweep (`LIMIT RECONCILE_BATCH_SIZE`, default `50`; `status = 'DRAFT' AND created_at < NOW() - RECONCILE_DRAFT_TTL_HOURS`, default `24h`) — invoke best-effort `abortMultipartUpload` via `StorageService` (ignoring `NoSuchUpload` and logging transient errors without halting the batch), then execute conditional `DELETE FROM videos WHERE id = :id AND status = 'DRAFT'` so concurrent `POST /videos/:id/uploads/complete` transitions are never clobbered (per `### Events/Messages → reconcile-videos`, `phase-03-hardening/TD-04`).
3. Implement the bounded stuck-`PROCESSING` sweep (`LIMIT RECONCILE_BATCH_SIZE`, default `50`; `status = 'PROCESSING' AND updated_at < NOW() - RECONCILE_PROCESSING_STALE_MINUTES`, default `15m`) — inspect `videoProcessingQueue.getJob(video.id)` and `await job.getState()`: leave `'active'`, `'waiting'`, `'delayed'`, `'prioritized'`, `'waiting-children'`, and `'paused'` untouched; remove stale `'completed'` jobs (`await job.remove()`) before re-enqueuing `process-video` with `jobId: video.id` (same re-enqueue for `!job` / `'unknown'`); and conditionally transition orphaned `'failed'` rows (`UPDATE ... SET status = 'FAILED', processing_error = :sanitizedReason WHERE id = :id AND status = 'PROCESSING'`) (per `### Events/Messages → reconcile-videos` & `process-video`, `phase-03-hardening/TD-04`, `phase-03-videos/TD-01`).
4. Wire `VideoMaintenanceProcessor` to invoke `VideoReconcilerService.reconcile()` on `reconcile-videos` jobs and register `VideoReconcilerService` in `WorkerModule` (`phase-03-hardening/TD-03`, `phase-03-hardening/TD-04`).
5. Add unit and integration tests covering advisory lock exclusion/release, conditional SQL race safety, best-effort S3 multipart abort (`NoSuchUpload` tolerance and transient error resilience), and every BullMQ job state branch on stuck `PROCESSING` rows (`phase-03-hardening/TD-04`).

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideoReconcilerService` | Unit: advisory lock skip/release on error, `DRAFT` abort (`NoSuchUpload`/transient error) + conditional delete branches, stuck `PROCESSING` job-state branches (`active`/`waiting`/`delayed`/`missing`/`completed`/`failed`) | `nestjs-project/src/worker/video-reconciler.service.spec.ts` |
| `VideoReconcilerService` | Integration: real PostgreSQL `pg_try_advisory_lock` contention, `RECONCILE_DRAFT_TTL_HOURS` cleanup with real MinIO multipart abort + conditional SQL race guard, and `RECONCILE_PROCESSING_STALE_MINUTES` healing against an isolated BullMQ queue | `nestjs-project/src/worker/video-reconciler.service.integration-spec.ts` |

**Dependencies:** SI-3 (`video-maintenance` queue, processor, and reconciliation config must exist before wiring `VideoReconcilerService`)

**Acceptance criteria:**

- When another PostgreSQL session already holds the reconciliation advisory lock, running reconciliation exits immediately without modifying any `videos` row, S3 upload, or BullMQ job, and releases its `QueryRunner` connection.
- After reconciliation finishes (or throws an unhandled error), the PostgreSQL session advisory lock is unlocked so a subsequent run acquires it immediately.
- A `DRAFT` video whose `created_at` is older than `RECONCILE_DRAFT_TTL_HOURS` (default `24`) has its S3 multipart upload aborted (tolerating `NoSuchUpload`) and its `videos` row deleted, while a newer `DRAFT` video remains untouched.
- When a `DRAFT` video transitions to `PROCESSING` concurrently before the conditional delete executes, the row is preserved and not deleted.
- A `PROCESSING` video whose `updated_at` is older than `RECONCILE_PROCESSING_STALE_MINUTES` (default `15`) and whose `video-processing` job is `'active'`, `'waiting'`, `'delayed'`, `'prioritized'`, `'waiting-children'`, or `'paused'` remains `PROCESSING` with no duplicate job enqueued.
- A stale `PROCESSING` video with no `video-processing` job or a stale `'completed'` job has any stale `'completed'` job removed and a fresh `process-video` job enqueued with `jobId: video.id`.
- A stale `PROCESSING` video with an orphaned `'failed'` job transitions conditionally to `FAILED` with a sanitized non-empty `processing_error`, while rows that already became `READY` are never overwritten.

---

### SI-5 — Add full-pipeline video E2E suite with in-process `WorkerModule` and `BULLMQ_PREFIX` isolation

**Description:** Deliver a deterministic, isolated, zero-mock end-to-end test suite inside `npm run test:e2e` that boots `AppModule` and `WorkerModule` in-process sharing a per-suite unique `BULLMQ_PREFIX` with `RECONCILE_ENABLED=false` against real Compose PostgreSQL, Redis, MinIO, and system `ffmpeg`/`ffprobe`.

**Technical actions:**

1. Create `nestjs-project/test/videos-pipeline.e2e-spec.ts` — generate a per-suite unique `BULLMQ_PREFIX` (`bull-e2e-<id>`), set `RECONCILE_ENABLED=false`, and boot both the HTTP `NestApplication` (`AppModule`) and standalone `WorkerModule` context sharing that isolated prefix against real Compose PostgreSQL, Redis, and MinIO (per `### Events/Messages → process-video`, `phase-03-hardening/TD-05`, `phase-03-hardening/TD-03`).
2. Add zero-mock happy-path upload/processing scenarios — synthesize real landscape and vertical/short MP4 fixtures via system `ffmpeg`, execute >5 MiB multi-part upload with `GET /videos/:id/uploads/parts` resume and direct HTTP `PUT` to `http://minio.localhost:9000` presigned URLs, finalize via `POST /videos/:id/uploads/complete`, poll `GET /videos/:id/status` until `READY`, and verify `GET /videos/:shortCode`, `GET /videos/:shortCode/stream` (`206 Partial Content`), `GET /videos/:shortCode/download`, and `GET /videos/:shortCode/thumbnail` (`image/jpeg`) (`phase-03-hardening/TD-05`, `phase-03-hardening/TD-02`).
3. Add zero-mock failure and ownership isolation scenarios — upload corrupt non-video bytes through the real multipart flow verifying `FAILED` with sanitized `processingError` and `409` on public delivery endpoints, plus verify multi-channel isolation across two authenticated users (`phase-03-hardening/TD-05`, `phase-03-videos/TD-07`).
4. Implement strict cleanup teardown — close `WorkerModule` first, destroy isolated `video-processing` and `video-maintenance` queues via `queue.obliterate({ force: true })`, remove test MinIO objects/thumbnails, delete seeded DB rows, close the HTTP application, and restore modified environment variables so zero jobs leak to the live `video-worker` container (`phase-03-hardening/TD-05`).

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| Full video pipeline (`AppModule` + `WorkerModule` + MinIO + Redis + FFmpeg) | E2E: >5 MiB multi-part resume, landscape & vertical/short processing, corrupt-media `FAILED`, multi-channel isolation, byte-range stream/download/thumbnail, and `BULLMQ_PREFIX` isolation | `nestjs-project/test/videos-pipeline.e2e-spec.ts` |

**Dependencies:** SI-2, SI-3 (`SI-2` enables in-container HTTP `PUT` to `http://minio.localhost:9000` presigned URLs; `SI-3` provides `RECONCILE_ENABLED=false` and `video-maintenance` prefix isolation)

**Acceptance criteria:**

- Uploading a >5 MiB multi-part MP4 with `GET /videos/:id/uploads/parts` resume and direct `PUT` to `http://minio.localhost:9000` transitions both landscape and vertical/short videos `DRAFT` → `PROCESSING` → `READY`, populates accurate `durationSeconds`, `width`, and `height`, and serves valid `206` stream bytes, full download bytes, and aspect-preserving JPEG thumbnails.
- Uploading corrupt non-video bytes through the real multipart flow transitions the video to `FAILED` with a sanitized `processingError`, and `GET /videos/:shortCode` returns `409`.
- Requests from a second authenticated user against another channel's video upload/status endpoints (`parts`, `complete`, `abort`, `status`) return `403`, preserving strict multi-channel isolation.
- During isolated pipeline execution, zero jobs are written to the default `bull` Redis namespace consumed by the live `video-worker` container and no `video-reconcile` scheduler is registered under the temporary `BULLMQ_PREFIX`.
- After isolated pipeline teardown completes, zero Redis keys under the temporary `BULLMQ_PREFIX`, zero test objects in MinIO `videos`/`thumbnails` buckets, and zero seeded test DB rows remain.

---

### SI-6 — Build real 10 GiB non-blocking upload proof script and Makefile target

**Description:** Empirically prove Phase 03's 10 GiB non-blocking upload, `listParts` resume, bounded API RSS, Range-seeking worker processing, and playback/download requirements end-to-end against real Compose services using an on-the-fly padded fast-start ISO BMFF MP4 inside the host manual-flow harness (`scripts/manual-flows/` + root `Makefile`).

**Technical actions:**

1. Create `scripts/manual-flows/lib/padded-mp4.ts` — generate a valid fast-start ISO BMFF MP4 head (`ffmpeg -movflags +faststart`, `moov` before `mdat`) and append a spec-compliant 64-bit extended-size `free` box (`size = 1`, type `free`, `largesize = remainingBytes`) streamed from a single reusable zero-filled `Buffer` so logical length equals `PROOF_SIZE_BYTES` (default `10_737_418_240` bytes = 10 GiB) with <150 MiB host RAM and 0 bytes of temp fixture written to host disk (`phase-03-hardening/TD-06`).
2. Create `scripts/manual-flows/05-video-large-upload-proof.ts` — authenticate against `nestjs-api`, call `POST /videos/uploads/init`, upload configurable multipart chunks (e.g., 64–100 MiB) directly to `http://minio.localhost:9000`, pause mid-upload to verify `GET /videos/:id/uploads/parts` resume, concurrently probe `nestjs-api` HTTP latency (`GET /`) and container RSS (`docker stats`), finalize via `POST /videos/:id/uploads/complete`, wait for real `video-worker` `READY`, and verify `GET /videos/:shortCode/stream` (`206 Partial Content`), `GET /videos/:shortCode/download` (`Content-Length` equal to `PROOF_SIZE_BYTES`, e.g., `10737418240`), and `GET /videos/:shortCode/thumbnail` (`image/jpeg`) (`phase-03-hardening/TD-06`, `phase-03-hardening/TD-02`, `phase-03-videos/TD-04`, `phase-03-videos/TD-06`, `phase-03-videos/TD-09`).
3. Implement guaranteed `finally` cleanup in `scripts/manual-flows/05-video-large-upload-proof.ts` — abort any unfinished multipart upload and delete the uploaded multi-gigabyte MinIO video/thumbnail objects and temporary proof DB fixture on both success and failure (`phase-03-hardening/TD-06`).
4. Add root `Makefile` target `flow-video-large` invoking `@node scripts/manual-flows/05-video-large-upload-proof.ts` and add unit tests in `scripts/manual-flows/lib/padded-mp4.test.ts` runnable via `node --test` (`phase-03-hardening/TD-06`).

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `padded-mp4.ts` | Unit (`node --test`): 64-bit ISO BMFF `free` box header/largesize math, exact chunked byte total for arbitrary `PROOF_SIZE_BYTES`, and reusable zero-buffer slicing | `scripts/manual-flows/lib/padded-mp4.test.ts` |

**Dependencies:** SI-1, SI-2 (`SI-1` ensures a healthy `video-worker` to process the 10 GiB fast-start MP4 via Range-seeking `ffprobe`/`ffmpeg`; `SI-2` provides unified `http://minio.localhost:9000` presigned URL reachability)

**Acceptance criteria:**

- Running `make flow-video-large` with a reduced `PROOF_SIZE_BYTES` smoke override and with the default `10_737_418_240` bytes (10 GiB) completes `init` → direct-to-MinIO multipart `PUT` → mid-upload `GET /videos/:id/uploads/parts` resume → `complete` → real `video-worker` `READY` without writing a 10 GiB file to host disk.
- During active multi-gigabyte uploads, concurrent `GET /` probes against `nestjs-api` remain responsive and `docker stats` samples confirm `nestjs-api` container RSS stays bounded (confirming upload bytes bypass the API).
- Real `video-worker` `ffprobe`/`ffmpeg` processes the padded fast-start 10 GiB MP4 via Range-seeking, populating `durationSeconds`, `width`, `height`, and a non-empty JPEG thumbnail, while `GET /videos/:shortCode/stream` returns `206 Partial Content` and `GET /videos/:shortCode/download` returns `Content-Length` equal to `PROOF_SIZE_BYTES` (`10737418240` at 10 GiB).
- Generating a padded MP4 slice sequence from `padded-mp4.ts` for any configured `PROOF_SIZE_BYTES` above the base fast-start MP4 size yields exact byte length equal to `PROOF_SIZE_BYTES` with a valid 64-bit `free` box header and O(1) buffer memory.
- On both normal completion and mid-upload failure/interruption, the `finally` cleanup aborts any active multipart upload and deletes created MinIO objects and proof records, leaving zero multi-gigabyte residue in storage.

---

### SI-7 — Rename `videos.module` integration test and expand unit tests for storage config, video utilities, exceptions, and 10 GiB DTO boundaries

**Description:** Align `videos.module` test classification with `nestjs-project/CLAUDE.md` and close unit-test coverage gaps across `storage.config.ts`, `video-filename.util.ts`, `video.exceptions.ts`, and `initiate-upload.dto.ts` (including exact 10 GiB boundaries).

**Technical actions:**

1. Rename `nestjs-project/src/videos/videos.module.spec.ts` to `nestjs-project/src/videos/videos.module.integration-spec.ts` per `nestjs-project/CLAUDE.md` Test Type Selection rules (`phase-03-videos/TD-04`).
2. Create `nestjs-project/src/config/storage.config.spec.ts` — test default values, `STORAGE_PUBLIC_ENDPOINT` fallback to `STORAGE_INTERNAL_ENDPOINT`, numeric coercion, and bucket/chunk defaults (`phase-01-configuracao-base/TD-01`, `phase-01-configuracao-base/TD-03`, `phase-03-videos/TD-02`).
3. Create `nestjs-project/src/videos/video-filename.util.spec.ts` — test RFC 6266/5987 `Content-Disposition` filename sanitization, Unicode percent-encoding, control-character stripping, and fallback naming (`phase-03-videos/TD-09`).
4. Create `nestjs-project/src/videos/exceptions/video.exceptions.spec.ts` — test HTTP status codes, domain `error` codes, and message formatting across all video domain exceptions (`phase-03-videos/TD-07`, `phase-02-auth/TD-07`).
5. Create `nestjs-project/src/videos/dto/initiate-upload.dto.spec.ts` — validate `class-validator` rules at exact boundaries (`fileSize = 1`, `fileSize = 10_737_418_240`, `fileSize = 10_737_418_241`, `fileSize = 0`, allowed vs. disallowed MIME types, and title/filename constraints) (`phase-03-videos/TD-04`, `phase-02-auth/TD-06`).

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideosModule` | Integration: real `VideosModule` compilation and DI wiring against Compose services | `nestjs-project/src/videos/videos.module.integration-spec.ts` |
| `storageConfig` | Unit: defaults, `STORAGE_PUBLIC_ENDPOINT` fallback, and numeric coercion | `nestjs-project/src/config/storage.config.spec.ts` |
| `video-filename.util` | Unit: RFC 6266/5987 filename sanitization, Unicode encoding, and fallback behavior | `nestjs-project/src/videos/video-filename.util.spec.ts` |
| `video.exceptions` | Unit: HTTP status and domain error code mapping for all video exceptions | `nestjs-project/src/videos/exceptions/video.exceptions.spec.ts` |
| `InitiateUploadDto` | Unit: 10 GiB exact boundary, MIME allowlist, and field validation rules | `nestjs-project/src/videos/dto/initiate-upload.dto.spec.ts` |

**Dependencies:** SI-2 (`storage.config` defaults and integration wiring reflect the `minio.localhost` storage configuration)

**Acceptance criteria:**

- `VideosModule` compiles and resolves all dependencies against Compose PostgreSQL, Redis, and MinIO under the `*.integration-spec.ts` suffix with zero real-DB specs remaining under `*.spec.ts`.
- `storageConfig` falls back cleanly to `STORAGE_INTERNAL_ENDPOINT` when `STORAGE_PUBLIC_ENDPOINT` is omitted and preserves `http://minio.localhost:9000` when configured.
- `video-filename.util` produces valid ASCII fallback and UTF-8 `filename*=` headers free of header-injection characters for ASCII, Unicode, punctuation, and empty titles.
- Every video domain exception maps deterministically to its expected HTTP status and `{ statusCode, error, message }` envelope fields.
- `InitiateUploadDto` accepts `fileSize` up to `10_737_418_240` bytes with allowed MIME types (`video/mp4`, `video/webm`, `video/quicktime`, `video/x-matroska`) and rejects `10_737_418_241` bytes, non-positive sizes, and unsupported MIME types.

---

### SI-8 — Add real `FfmpegService` integration tests, range/stream edge-case coverage, HTTP-hardening E2E, and OpenAPI E2E alignment

**Description:** Exercise real container `ffmpeg`/`ffprobe` (`lavfi` fixtures + presigned URL redaction), expand range/stream edge-case tests, add dedicated HTTP-hardening E2E coverage, align `swagger.e2e-spec.ts` with `buildSwaggerDocument(app)` + `/videos` OpenAPI assertions, and re-export `openapi.json`.

**Technical actions:**

1. Create `nestjs-project/src/worker/ffmpeg.service.integration-spec.ts` — run real container `ffprobe`/`ffmpeg` against `lavfi`-generated landscape, vertical/short, and corrupt inputs, verifying extracted metadata, aspect-preserving JPEG thumbnail bounds (`<= 1280x720`), and presigned URL query/credential redaction in error outputs (`phase-03-videos/TD-06`).
2. Expand `nestjs-project/src/videos/range-parser.util.spec.ts` and `nestjs-project/src/videos/stream-response.util.spec.ts` — cover RFC 9110 boundary/suffix/open-ended/unsatisfiable/multi-range parsing edge cases and premature client-disconnect stream destruction (`phase-03-videos/TD-09`).
3. Create `nestjs-project/test/videos-hardening.e2e-spec.ts` — verify HTTP-layer hardening end-to-end: 10 GiB DTO limits, disallowed MIME/part numbers, auth/ownership guards, rate-limit overrides, CORS headers on presigned storage, and domain error envelope compliance (`phase-03-hardening/TD-02`, `phase-03-videos/TD-04`, `phase-02-auth/TD-07`, `phase-02-auth/TD-08`).
4. Update `nestjs-project/test/swagger.e2e-spec.ts` — align document generation with `buildSwaggerDocument(app)` and assert `/videos/*` OpenAPI paths, status codes, and schemas (`openapi-docs-nestjs/TD-01`, `openapi-docs-nestjs/TD-02`, `openapi-docs-nestjs/TD-03`).
5. Run `docker compose exec nestjs-api npm run openapi:export` to keep `nestjs-project/openapi.json` synchronized with the API contract (`openapi-docs-nestjs/TD-02`).

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `FfmpegService` | Integration: real `lavfi` probing/thumbnail generation and presigned URL redaction | `nestjs-project/src/worker/ffmpeg.service.integration-spec.ts` |
| `range-parser.util` | Unit: RFC 9110 boundary, suffix, unsatisfiable, and multi-range edge cases | `nestjs-project/src/videos/range-parser.util.spec.ts` |
| `stream-response.util` | Unit: stream piping, error propagation, and client-disconnect cleanup | `nestjs-project/src/videos/stream-response.util.spec.ts` |
| Video HTTP hardening | E2E: 10 GiB limits, MIME/part bounds, ownership/auth guards, and error envelopes | `nestjs-project/test/videos-hardening.e2e-spec.ts` |
| OpenAPI / Swagger | E2E: `buildSwaggerDocument(app)` alignment and `/videos/*` OpenAPI contract assertions | `nestjs-project/test/swagger.e2e-spec.ts` |

**Dependencies:** SI-2 (`videos-hardening.e2e-spec.ts` exercises unified `minio.localhost` and CORS behavior)

**Acceptance criteria:**

- `FfmpegService` extracts accurate duration and dimensions and generates a valid `<= 1280x720` JPEG thumbnail from real `lavfi` landscape and vertical/short clips, while redacting presigned URL query signatures from any emitted errors on failure.
- `range-parser.util` and `stream-response.util` handle boundary offsets, unsatisfiable `416` ranges, multi-range rejections, and abrupt client disconnects without leaking stream handles.
- `POST /videos/uploads/init`, `POST /videos/:id/uploads/parts`, and playback endpoints enforce 10 GiB limits, MIME allowlists, part range `1..10000`, ownership checks, and standard `{ statusCode, error, message }` error envelopes.
- `buildSwaggerDocument(app)` and exported `nestjs-project/openapi.json` document every `/videos/*` endpoint, status code, and DTO schema consistently.
- `nestjs-project/openapi.json` matches the live output of `npm run openapi:export` with zero drift.

---

### SI-9 — Synchronize repository documentation, deployment notes, and testing guide

**Description:** Update project documentation (`README.md`, `CLAUDE.md`, `nestjs-project/CLAUDE.md`, `docs/deployment-notes.md`) and audit `.claude/skills/testing-guide-nestjs-project/SKILL.md` so operational runbooks, CORS/scaling trade-offs, and test conventions match the hardened Phase 03 system.

**Technical actions:**

1. Update `README.md` — document the unified `http://minio.localhost:9000` configuration, the legacy Linux `/etc/hosts` fallback (`127.0.0.1 minio.localhost`), `video-worker` healthcheck verification, and `make flow-video-large` usage (`phase-03-hardening/TD-01`, `phase-03-hardening/TD-02`, `phase-03-hardening/TD-06`).
2. Update `CLAUDE.md` and `nestjs-project/CLAUDE.md` — document the `video-maintenance` queue, `VideoReconcilerService`, reconciliation env vars (`RECONCILE_ENABLED`, `RECONCILE_INTERVAL_MS`, `RECONCILE_DRAFT_TTL_HOURS`, `RECONCILE_PROCESSING_STALE_MINUTES`, `RECONCILE_BATCH_SIZE`), `minio.localhost` + `MINIO_API_CORS_ALLOW_ORIGIN`, Redis `--maxmemory-policy noeviction`, `video-worker` healthcheck, and `flow-video-large` proof workflow (`phase-03-hardening/TD-01`, `phase-03-hardening/TD-02`, `phase-03-hardening/TD-03`, `phase-03-hardening/TD-04`, `phase-03-hardening/TD-05`, `phase-03-hardening/TD-06`).
3. Update `docs/deployment-notes.md` — document production AWS S3/R2 per-bucket `PutBucketCors` XML rules vs. local MinIO server-wide `MINIO_API_CORS_ALLOW_ORIGIN`, the `phase-03-videos/TD-09` API-proxied streaming vs. presigned GET/CDN scaling trade-off, Redis `noeviction` requirements, and reconciliation tuning (`phase-03-hardening/TD-02`, `phase-03-hardening/TD-03`, `phase-03-hardening/TD-04`, `phase-03-videos/TD-09`).
4. Audit `.claude/skills/testing-guide-nestjs-project/SKILL.md` for staleness against the hardened module/worker/BullMQ testing patterns and update if needed, confirming `python3 .agents/scripts/sync-from-claude.py --check` passes (`phase-03-hardening/TD-05`).

**Tests:** _(empty — documentation synchronization only; verified by OpenAPI export and sync checks)_

**Dependencies:** SI-1, SI-2, SI-4, SI-5, SI-6, SI-8 (documentation reflects all finalized hardening features, env vars, proof commands, and OpenAPI contract)

**Acceptance criteria:**

- `README.md` documents `http://minio.localhost:9000`, the legacy Linux `127.0.0.1 minio.localhost` `/etc/hosts` fallback, `video-worker` healthcheck checks, and `make flow-video-large`.
- `CLAUDE.md` and `nestjs-project/CLAUDE.md` accurately list `video-maintenance`, `VideoReconcilerService`, all `RECONCILE_*` env vars with defaults, `MINIO_API_CORS_ALLOW_ORIGIN`, Redis `noeviction`, and updated test classifications.
- `docs/deployment-notes.md` documents both production AWS S3/R2 per-bucket `PutBucketCors` XML rules vs. local MinIO CORS behavior and the `phase-03-videos/TD-09` API proxy vs. presigned GET/CDN scaling trade-off.
- `.claude/skills/testing-guide-nestjs-project/SKILL.md` aligns with current backend testing conventions and `python3 .agents/scripts/sync-from-claude.py --check` reports `IN SYNC`.

---

## Technical Specifications

### Events/Messages

#### reconcile-videos

**Queue:** `video-maintenance` (`VIDEO_MAINTENANCE_QUEUE`), namespaced by `BULLMQ_PREFIX` (default `bull`) (per `phase-03-hardening/TD-03`, `phase-03-hardening/TD-05`)
**Job Scheduler:** `video-reconcile` registered via BullMQ v6 `upsertJobScheduler('video-reconcile', { every: intervalMs }, { name: 'reconcile-videos', data: {}, opts: { attempts: 1, removeOnComplete: 20, removeOnFail: 50 } })` (no `jobId`, `delay`, `deduplication`, or `repeat` in `JobTemplate.opts`) (per `phase-03-hardening/TD-03`)

**Payload:**

```json
{}
```

**Producer:** `WorkerModule` scheduler bootstrap (`VideoMaintenanceScheduler`, `OnModuleInit`, gated by `RECONCILE_ENABLED` default `true`, per `phase-03-hardening/TD-03` and `phase-03-hardening/TD-05`)
**Consumer:** `VideoMaintenanceProcessor` (`@Processor(VIDEO_MAINTENANCE_QUEUE, { concurrency: 1 })`, delegating to `VideoReconcilerService`, per `phase-03-hardening/TD-03`)
**Trigger:** Periodic BullMQ v6 Job Scheduler interval (`RECONCILE_INTERVAL_MS`); disabled in E2E runs via `RECONCILE_ENABLED=false` (per `phase-03-hardening/TD-03`, `phase-03-hardening/TD-05`)
**Delivery semantics:** Best-effort periodic tick with single-runner mutual exclusion via PostgreSQL session-level `pg_try_advisory_lock` / `pg_advisory_unlock` on a dedicated `QueryRunner` (`connect()` and `release()` in `finally`, with no open transaction held across external S3/Redis I/O), bounded batch `LIMIT RECONCILE_BATCH_SIZE` (default `50`), conditional SQL transitions race-safe against live API traffic, and BullMQ `video-processing` job state inspection (`getJob(video.id)` / `getState()`) (per `phase-03-hardening/TD-04`):
- **Expired `DRAFT` sweep (`RECONCILE_DRAFT_TTL_HOURS`, default `24`):** selects up to `RECONCILE_BATCH_SIZE` rows where `status = 'DRAFT' AND created_at < NOW() - RECONCILE_DRAFT_TTL_HOURS`, calls best-effort `abortMultipartUpload` in S3/MinIO (ignoring `NoSuchUpload`, logging transient errors without halting the batch), and executes conditional `DELETE FROM videos WHERE id = :id AND status = 'DRAFT'`.
- **Stuck `PROCESSING` sweep (`RECONCILE_PROCESSING_STALE_MINUTES`, default `15`):** selects up to `RECONCILE_BATCH_SIZE` rows where `status = 'PROCESSING' AND updated_at < NOW() - RECONCILE_PROCESSING_STALE_MINUTES` and inspects `videoProcessingQueue.getJob(video.id)` + `await job.getState()`:
  - `'active' | 'waiting' | 'delayed' | 'prioritized' | 'waiting-children' | 'paused'`: leave untouched.
  - Missing (`!job` or `'unknown'`) or stale `'completed'`: remove any stale `'completed'` job (`await job.remove()`) first so `jobId: video.id` does not deduplicate, then re-enqueue `process-video` with `jobId: video.id`.
  - Orphaned `'failed'`: conditionally transition the stuck `PROCESSING` row (`UPDATE ... SET status = 'FAILED', processing_error = :sanitizedReason WHERE id = :id AND status = 'PROCESSING'`).

---

#### process-video

**Queue:** `video-processing` (`VIDEO_PROCESSING_QUEUE`), namespaced by `BULLMQ_PREFIX` (default `bull`) (inherited per `phase-03-videos/TD-01`, extended for per-suite isolation per `phase-03-hardening/TD-05`)

**Payload:**

```json
{ "videoId": "uuid", "channelId": "uuid", "storageKey": "string", "mimeType": "string" }
```

**Producer:** `VideosService` on `POST /videos/:id/uploads/complete` (inherited per `phase-03-videos/TD-04`) and `VideoReconcilerService` when recovering stuck `PROCESSING` rows with missing or stale `'completed'` jobs (per `phase-03-hardening/TD-04`)
**Consumer:** `VideoProcessingProcessor` (`@Processor(VIDEO_PROCESSING_QUEUE, { concurrency: WORKER_CONCURRENCY })`) in standalone `video-worker`, or in-process `WorkerModule` sharing a per-suite unique `BULLMQ_PREFIX` during E2E tests (per `phase-03-videos/TD-05`, `phase-03-hardening/TD-05`)
**Trigger:** Upload completion (`POST /videos/:id/uploads/complete`) or stuck-`PROCESSING` reconciliation recovery (per `phase-03-videos/TD-04`, `phase-03-hardening/TD-04`)
**Delivery semantics:** At-least-once with `jobId: video.id` deduplication, 3 attempts with exponential backoff, per-suite `BULLMQ_PREFIX` namespace isolation, and clean E2E teardown via `queue.obliterate({ force: true })` after closing the worker (per `phase-03-videos/TD-01`, `phase-03-hardening/TD-04`, `phase-03-hardening/TD-05`)

---

## Dependency Map

SI-1 (root) — Harden `video-worker` bootstrap entrypoint, container healthcheck, and core infra defaults
├── SI-3 — depends on SI-1 (`WorkerModule` lifecycle and readiness before adding maintenance queue and scheduler)
│   ├── SI-4 — depends on SI-3 (`video-maintenance` queue, processor, and config before `VideoReconcilerService`)
│   │   └── SI-9 — depends on SI-1, SI-2, SI-4, SI-5, SI-6, SI-8 (documentation sync after all hardening code and OpenAPI updates)
│   └── SI-5 — depends on SI-2, SI-3 (`minio.localhost` PUT reachability + `RECONCILE_ENABLED=false` and prefix isolation)
└── SI-6 — depends on SI-1, SI-2 (healthy `video-worker` + `minio.localhost` presigned URL reachability)
SI-2 (root, independent) — Unify presigned URL reachability via `minio.localhost` and enforce S3 CORS (also required by SI-5, SI-6, SI-7, SI-8, and SI-9)
├── SI-7 — depends on SI-2 (storage config defaults and `VideosModule` integration alignment)
└── SI-8 — depends on SI-2 (HTTP-hardening E2E exercises `minio.localhost` CORS and OpenAPI export)

---

## Deliverables

- [ ] SI-1 — Harden `video-worker` bootstrap entrypoint, container healthcheck, and core infra defaults
- [ ] SI-2 — Unify presigned URL reachability via `minio.localhost` and enforce S3 CORS
- [ ] SI-3 — Register `video-maintenance` queue, reconciliation config, and BullMQ v6 job scheduler
- [ ] SI-4 — Implement `VideoReconcilerService` with advisory lock, abandoned `DRAFT` cleanup, and stuck-`PROCESSING` recovery
- [ ] SI-5 — Add full-pipeline video E2E suite with in-process `WorkerModule` and `BULLMQ_PREFIX` isolation
- [ ] SI-6 — Build real 10 GiB non-blocking upload proof script and Makefile target
- [ ] SI-7 — Rename `videos.module` integration test and expand unit tests for storage config, video utilities, exceptions, and 10 GiB DTO boundaries
- [ ] SI-8 — Add real `FfmpegService` integration tests, range/stream edge-case coverage, HTTP-hardening E2E, and OpenAPI E2E alignment
- [ ] SI-9 — Synchronize repository documentation, deployment notes, and testing guide

**Full test suites:**

- [ ] Backend unit & integration tests pass (`cd nestjs-project && docker compose exec nestjs-api npm test -- --runInBand`)
- [ ] Backend E2E tests pass (`cd nestjs-project && docker compose exec nestjs-api npm run test:e2e`)
- [ ] Type checks pass (`cd nestjs-project && docker compose exec nestjs-api npx tsc --noEmit`)
- [ ] Lint passes (`cd nestjs-project && docker compose exec nestjs-api npm run lint`)
- [ ] Project builds successfully (`cd nestjs-project && docker compose exec nestjs-api npm run build`)
- [ ] Manual-flow padded-MP4 helper tests pass (`node --test scripts/manual-flows/lib/padded-mp4.test.ts`)
