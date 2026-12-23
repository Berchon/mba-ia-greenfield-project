# task-phase-03-hardening — Progress

**Status:** in_progress
**SIs:** 1/9 completed

### SI-1 — Harden `video-worker` bootstrap entrypoint, container healthcheck, and core infra defaults
- **Status:** completed
- **Tests:** 7 passing (SI-1: `worker-heartbeat.service.spec.ts`, `worker.module.integration-spec.ts`); full suite: 42/42 suites (328 tests) unit+integration, 5/5 suites (67 tests) e2e, `tsc --noEmit` exit 0, `lint` exit 0
- **Observations:**
  - `src/worker.ts` passes `app.enableShutdownHooks([], { useProcessExit: true })` so `docker compose stop video-worker` exits with code `0` (instead of `143` via NestJS default signal re-raise) after `onApplicationShutdown()` removes `/tmp/worker-health`.
  - `scripts/worker-entrypoint.sh` clears stale `/tmp/worker-health` before wait loops to prevent PID-reuse false-healthy windows after abrupt exits (`SIGKILL`/OOM).
  - Out-of-scope follow-up: `nestjs-project/src/config/database.config.ts:4` still has `process.env.DB_HOST || 'localhost'` when called outside `ConfigModule`/Joi validation (e.g., direct CLI scripts); `env.validation.ts` now defaults `DB_HOST` to `'db'`.
  - Reviewer model `claude-sonnet-5-5-high` hit third-party quota (resets in ~8h57m); independent review executed with configured fallback `gemini-4-neon-high` (`APPROVED` on Round 2).

### SI-2 — Unify presigned URL reachability via `minio.localhost` and enforce S3 CORS
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-3 — Register `video-maintenance` queue, reconciliation config, and BullMQ v6 job scheduler
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-4 — Implement `VideoReconcilerService` with advisory lock, abandoned `DRAFT` cleanup, and stuck-`PROCESSING` recovery
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-5 — Add full-pipeline video E2E suite with in-process `WorkerModule` and `BULLMQ_PREFIX` isolation
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-6 — Build real 10 GiB non-blocking upload proof script and Makefile target
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-7 — Rename `videos.module` integration test and expand unit tests for storage config, video utilities, exceptions, and 10 GiB DTO boundaries
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-8 — Add real `FfmpegService` integration tests, range/stream edge-case coverage, HTTP-hardening E2E, and OpenAPI E2E alignment
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-9 — Synchronize repository documentation, deployment notes, and testing guide
- **Status:** pending
- **Tests:** pending
- **Observations:** none
