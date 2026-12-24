# task-phase-03-hardening — Progress

**Status:** completed
**SIs:** 9/9 completed

### SI-1 — Harden `video-worker` bootstrap entrypoint, container healthcheck, and core infra defaults
- **Status:** completed
- **Tests:** 7 passing (SI-1: `worker-heartbeat.service.spec.ts`, `worker.module.integration-spec.ts`); full suite: 42/42 suites (328 tests) unit+integration, 5/5 suites (67 tests) e2e, `tsc --noEmit` exit 0, `lint` exit 0
- **Observations:**
  - `src/worker.ts` passes `app.enableShutdownHooks([], { useProcessExit: true })` so `docker compose stop video-worker` exits with code `0` (instead of `143` via NestJS default signal re-raise) after `onApplicationShutdown()` removes `/tmp/worker-health`.
  - `scripts/worker-entrypoint.sh` clears stale `/tmp/worker-health` before wait loops to prevent PID-reuse false-healthy windows after abrupt exits (`SIGKILL`/OOM).
  - Out-of-scope follow-up: `nestjs-project/src/config/database.config.ts:4` still has `process.env.DB_HOST || 'localhost'` when called outside `ConfigModule`/Joi validation (e.g., direct CLI scripts); `env.validation.ts` now defaults `DB_HOST` to `'db'`.
  - Reviewer model `claude-sonnet-5-5-high` hit third-party quota (resets in ~8h57m); independent review executed with configured fallback `gemini-4-neon-high` (`APPROVED` on Round 2).

### SI-2 — Unify presigned URL reachability via `minio.localhost` and enforce S3 CORS
- **Status:** completed
- **Tests:** 4 passing (SI-2: `storage.service.integration-spec.ts`); full suite: 42/42 suites (329 tests) unit+integration, 5/5 suites (67 tests) e2e, `tsc --noEmit` exit 0, `lint` exit 0
- **Observations:**
  - The pinned MinIO image lacks `grep`, and `mc admin config get local api` reports `MINIO_API_CORS_ALLOW_ORIGIN` as the `# MINIO_API_CORS_ALLOW_ORIGIN=...` env override header above the persisted `api` line (`cors_allow_origin=*`); `minio-init` validates the active override using pure POSIX `/bin/sh` (`set -ef` noglob, matching either the env override header or exact `cors_allow_origin=<value>` token).
  - MinIO OPTIONS preflight reflects only the requested `Access-Control-Request-Method`, so `storage.service.integration-spec.ts` asserts `PUT`, `GET`, and `HEAD` preflights individually, verifies disallowed origins receive no `Access-Control-Allow-Origin`, and verifies `PUT` exposes `ETag` in `Access-Control-Expose-Headers`.
  - Local gitignored `nestjs-project/.env` updated with `STORAGE_PUBLIC_ENDPOINT=http://minio.localhost:9000` and `MINIO_API_CORS_ALLOW_ORIGIN=http://localhost:3001,http://127.0.0.1:3001`; `minio` recreated, `minio-init` exited `0`, and `nestjs-api` restarted.
  - Independent review executed with `gemini-4-neon-high` (`APPROVED` on Round 2 after running the full unit+integration suite and applying two defensive minor fixes: `MINIO_HOST_OVERRIDE` trim fallback and `set -ef` in `minio-init`).

### SI-3 — Register `video-maintenance` queue, reconciliation config, and BullMQ v6 job scheduler
- **Status:** completed
- **Tests:** 26 passing (SI-3: 7 suites — `queue.config.spec.ts`, `env.validation.integration-spec.ts`, `queue.module.spec.ts`, `video-maintenance.scheduler.spec.ts`, `video-maintenance.processor.spec.ts`, `video-maintenance.integration-spec.ts`, `worker.module.integration-spec.ts`); full suite: 45/45 suites (340 tests) unit+integration, 5/5 suites (67 tests) e2e, `tsc --noEmit` exit 0, `lint` exit 0
- **Observations:**
  - `VideoMaintenanceProcessor` exposes `protected async handleReconcileVideos(job)` as a temporary hook for `SI-4`, when `VideoReconcilerService.reconcile()` will be wired in.
  - `RECONCILE_ENABLED` follows the repository's `SWAGGER_ENABLED` Joi convention (`Joi.string().valid('true', 'false').default('true')`), parsed via `process.env.RECONCILE_ENABLED !== 'false'` in `queueConfig`; `RECONCILE_INTERVAL_MS` defaults to `300000`.
  - Independent review executed with `gemini-4-neon-high` (`APPROVED` on Round 1, `Findings: None`).

### SI-4 — Implement `VideoReconcilerService` with advisory lock, abandoned `DRAFT` cleanup, and stuck-`PROCESSING` recovery
- **Status:** completed
- **Tests:** 29 passing (SI-4: 5 suites — `video-reconciler.service.spec.ts`, `video-reconciler.service.integration-spec.ts`, `video-maintenance.processor.spec.ts`, `video-maintenance.integration-spec.ts`, `worker.module.integration-spec.ts`); full suite: 47/47 suites (362 tests) unit+integration, 5/5 suites (67 tests) e2e, `tsc --noEmit` exit 0, `lint` exit 0
- **Observations:**
  - `VideoReconcilerService` acquires PostgreSQL session advisory lock `3040001` via a dedicated `QueryRunner` (`connect()` / `pg_try_advisory_lock` / `pg_advisory_unlock` / `release()` in nested `finally` blocks) with no open transaction across S3 or Redis I/O.
  - Replaced the temporary `SI-3` `handleReconcileVideos` hook in `VideoMaintenanceProcessor` with direct delegation to `VideoReconcilerService.reconcile()`.
  - Independent review executed with `gemini-4-neon-high` (`APPROVED` on Round 1, `Findings: None`).

### SI-5 — Add full-pipeline video E2E suite with in-process `WorkerModule` and `BULLMQ_PREFIX` isolation
- **Status:** completed
- **Tests:** 5 passing (SI-5: `test/videos-pipeline.e2e-spec.ts`, 4.69 s); full suite: 6/6 suites (72 tests) e2e, 47/47 suites (362 tests) unit+integration, `tsc --noEmit` exit 0, `lint` exit 0
- **Observations:**
  - Zero-mock end-to-end suite: user email confirmation runs against real Compose Mailpit (`src/test/mailpit.ts`) rather than spying on `MailService`, alongside real PostgreSQL, Redis, MinIO (`http://minio.localhost:9000`), and system `ffmpeg`/`ffprobe`.
  - Landscape (6s `1600x900`) and vertical/short (2s `1080x1920`) >5 MiB MP4 fixtures are synthesized on-the-fly with CBR fast-start `libx264`, uploaded across two multipart chunks with mid-upload `GET /videos/:id/uploads/parts` resume and part-boundary `206` Range verification.
  - Independent review executed with `gemini-4-neon-high` (`APPROVED` on Round 1; 1 non-blocking minor note about `app.close()` ordering if a teardown assertion ever throws).

### SI-6 — Build real 10 GiB non-blocking upload proof script and Makefile target
- **Status:** completed
- **Tests:** 9 passing (SI-6: `node --test scripts/manual-flows/lib/padded-mp4.test.ts`); live proofs: `PROOF_SIZE_BYTES=12582912 make flow-video-large` (11/11 steps, 8.2s), `PROOF_SIMULATE_FAILURE_AFTER_PART=1` mid-upload cleanup verification (zero residue, non-zero exit), default 10 GiB `make flow-video-large` (11/11 steps, 26.4s, 160 × 64 MiB parts, 529.5 MiB/s, `httpProbes=48` / 0 failures / p95 5.9ms / max 15.0ms, `nestjs-api` RSS delta +5.9 MiB, host peak RSS 113.6 MiB, real `video-worker` `READY` in 516ms, zero residue)
- **Observations:**
  - `generateFastStartBaseMp4` muxes the tiny ~102 KiB H.264 fast-start head in RAM-backed `/dev/shm` (0 bytes written to host disk, falling back to `nestjs-api` container `/tmp` if `/dev/shm` or host `ffmpeg` is unavailable) and verifies `moov` precedes `mdat` with no `size=0` open-ended boxes before appending the 16-byte 64-bit `free` box header.
  - `resolveAdaptivePartSizeBytes` defaults to `64 MiB` for large uploads (`160` parts at `10 GiB`) and automatically adapts to `5 MiB` for reduced smoke sizes (`5 MiB < PROOF_SIZE_BYTES <= 64 MiB`) so mid-upload `GET /videos/:id/uploads/parts` resume is always exercised.
  - Independent review executed with `gemini-4-neon-high` (`APPROVED` on Round 1, `Findings: None`).

### SI-7 — Rename `videos.module` integration test and expand unit tests for storage config, video utilities, exceptions, and 10 GiB DTO boundaries
- **Status:** completed
- **Tests:** 43 passing (SI-7: 5 suites — `videos.module.integration-spec.ts`, `storage.config.spec.ts`, `video-filename.util.spec.ts`, `video.exceptions.spec.ts`, `initiate-upload.dto.spec.ts`); full suite: 51/51 suites (404 tests) unit+integration, `tsc --noEmit` exit 0, `lint` exit 0
- **Observations:**
  - Zero Phase 03 real-DB specs remain under `*.spec.ts`; pre-existing Phase 01/02 files `auth.module.spec.ts`, `channels.module.spec.ts`, and `users.module.spec.ts` still import `createTestDataSource` (out of SI-7 scope, tracked as follow-up).
  - Updated `STORAGE_PUBLIC_ENDPOINT` inside `videos.module.integration-spec.ts` to `http://minio.localhost:9000` to align with `SI-2`.
  - Independent review executed with `gemini-4-neon-medium` (`APPROVED` on Round 1, `Findings: None`).

### SI-8 — Add real `FfmpegService` integration tests, range/stream edge-case coverage, HTTP-hardening E2E, and OpenAPI E2E alignment
- **Status:** completed
- **Tests:** 59 passing (SI-8: 5 suites — `ffmpeg.service.integration-spec.ts`, `range-parser.util.spec.ts`, `stream-response.util.spec.ts`, `videos-hardening.e2e-spec.ts`, `swagger.e2e-spec.ts`); full suite: 52/52 suites (424 tests) unit+integration, 7/7 suites (79 tests) e2e, `openapi:export` exit 0 (zero drift), `tsc --noEmit` exit 0, `lint` exit 0
- **Observations:**
  - `ffmpeg.service.integration-spec.ts` exercises real container `ffprobe`/`ffmpeg` and real MinIO internal presigned GET URLs (`lavfi` landscape `1600x900` → `1280x720`, vertical `1080x1920` → `405x720`, small `640x360` without upscaling, corrupt bytes with `?[redacted]` query credential stripping, and HTTP 404).
  - `swagger.e2e-spec.ts` now uses `buildSwaggerDocument(app)` directly, verifies all 10 `/videos/*` OpenAPI operations/status codes/schemas (including `ApiErrorEnvelope`), and asserts strict equality with `nestjs-project/openapi.json`.
  - Independent review executed with `gemini-4-neon-high` (`APPROVED` on Round 1; 2 non-blocking minor notes on `videos-hardening.e2e-spec.ts` wildcard `MINIO_API_CORS_ALLOW_ORIGIN=*` handling and optional `afterAll` table cleanup).

### SI-9 — Synchronize repository documentation, deployment notes, and testing guide
- **Status:** completed
- **Tests:** no tests (documentation synchronization only; `python3 .agents/scripts/sync-from-claude.py --check` → `IN SYNC: 17 rules and 6 pipeline agents match .claude/.`)
- **Observations:**
  - Updated `README.md`, `CLAUDE.md`, `nestjs-project/CLAUDE.md`, `docs/deployment-notes.md`, and `.claude/skills/testing-guide-nestjs-project/SKILL.md` to match the hardened Phase 03 infrastructure, `video-maintenance` queue, `VideoReconcilerService`, `RECONCILE_*` defaults, `minio.localhost` + `MINIO_API_CORS_ALLOW_ORIGIN`, Redis `noeviction`, `video-worker` healthcheck, `make flow-video-large`, and BullMQ/FFmpeg test isolation patterns.
  - Independent review executed with `Gemini Helium (High)` (`APPROVED` on Round 2 after resolving Round 1 findings: `VideoMaintenanceScheduler` upserts or skips registration rather than removing, distinguished scheduler ID `video-reconcile` from job name `reconcile-videos`, and clarified endpoint provenance between `.env.example`, Joi defaults, and `compose.yaml`).
  - Pre-existing unrelated `README.md` sections (e.g., older Phase 02 directory tree and integration-test prose) were noted by the reviewer as optional `MINOR` items and kept out of SI-9 scope.

### Stage 4 — Closing
- **Status:** completed
- **Docker & Definition of Done (inside `nestjs-api` container):**
  - `npm test -- --runInBand`: 52/52 suites passed, 424/424 tests passed (`16.608 s`).
  - `npm run test:e2e`: 7/7 suites passed, 79/79 tests passed (`14.442 s` — `auth`, `videos-pipeline`, `videos-uploads`, `videos-hardening`, `videos-playback`, `swagger`, `app`).
  - `npx tsc --noEmit`: exit `0`.
  - `npm run lint`: exit `0`.
  - `npm run build`: exit `0`.
  - `npm run openapi:export`: exit `0` with zero working-tree drift against `nestjs-project/openapi.json`.
  - Host helper test (`node --test scripts/manual-flows/lib/padded-mp4.test.ts`): 9/9 tests passed.
- **Container Healthchecks & Runtime Verification:**
  - `docker compose -f nestjs-project/compose.yaml ps -a`: `db`, `redis`, `minio`, `mailpit`, and `video-worker` (restarted on final code) all `Up (healthy)`; `minio-init` `Exited (0)`; `nestjs-api` `Up`.
  - Readiness & config probes: `pg_isready -U streamtube` (`accepting connections`), `redis-cli PING` (`PONG`), `redis-cli CONFIG GET maxmemory-policy` (`noeviction`), `redis-cli CONFIG GET appendonly` (`yes`), `mc ready local` (`The cluster 'local' is ready`), and `/tmp/worker-health` fresh PID/timestamp heartbeat active.
  - Restarted `video-worker` cleanly processed `SIGTERM`, registered job scheduler `"video-reconcile"` on `"video-maintenance"` every `300000ms`, bound `"video-processing"` with concurrency `2`, and created `bull:video-maintenance:repeat:video-reconcile` in Redis.
- **Governance, Sync & Acceptance Checklist Audit:**
  - `python3 .agents/scripts/sync-from-claude.py --check`: exit `0` (`IN SYNC: 17 rules and 6 pipeline agents match .claude/.`).
  - Verified `AGENTS.md` and `GEMINI.md` symlinks point to `CLAUDE.md` at repo root, `nestjs-project/`, and `next-frontend/`.
  - Audited `.agents/workflow/ACCEPTANCE_CHECKLIST.md` Part A (Universal Phase Criteria & Disqualification Checks) and Part B (Phase 03 `INSTRUCTIONS.md` Criteria & Disqualification Checks): all criteria verified passing; Git Flow clean (`main` untouched at `8459b2f`; `feature/phase-03-hardening` branched from `dev` `e10714a` with 9 atomic SI commits).
- **Non-blocking Follow-up Notes:**
  - Local dev Redis retains lightweight `bull-test-*:video-maintenance:*` metadata/repeat keys from test suites that only obliterate `video-processing` (zero `video-processing` leakage and zero impact on the live `bull:*` namespace).
  - Pre-existing Phase 01/02 items logged in SI-1/SI-7/SI-9 (`database.config.ts:4` fallback outside Joi validation, `auth/channels/users.module.spec.ts` suffix, and unrelated older `README.md` sections) remain out of scope for `task-phase-03-hardening`.
