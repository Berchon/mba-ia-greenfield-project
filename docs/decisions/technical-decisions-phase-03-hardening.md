---
scope_type: ad-hoc
related_phases: [3]
status: decided
date: 2026-12-23
scope_description: "Operational hardening, infrastructure resilience, background reconciliation, full-pipeline E2E isolation, and real 10 GiB non-blocking upload proof decisions for StreamTube Phase 03 (Video Upload and Processing)."
---

# Technical Decisions — Phase 03 Hardening & Operational Resilience

_Subprojects in scope:_

- `nestjs-project/` — primary subproject in scope. Owns Docker Compose worker/storage resilience (`compose.yaml`, worker bootstrap entrypoint, MinIO network alias & CORS), the scheduled video reconciliation pipeline (`video-maintenance` queue, `VideoReconcilerService`, `VideoMaintenanceProcessor`), and the expanded unit/integration/E2E test suites (`TD-01` through `TD-05`).
- `next-frontend/` — **no open decision in this document.** Phase 03 hardening makes no code changes to `next-frontend/`. The `Cross-layer` decision (`TD-02`) defines the unified `minio.localhost` presigned URL endpoint and MinIO CORS `ETag` exposure contract so future browser direct-to-storage uploads in Phases 04–05 work without host/container workarounds.
- Repository-wide tooling (`scripts/manual-flows/`, root `Makefile`, documentation) — covered by `TD-06` (`Scope: Repo-wide`) for the real 10 GiB non-blocking upload proof script and verification workflow.

> Cross-doc anchors (already decided — do NOT reopen):
> - **Phase 03 Video Upload & Processing (`phase-03-videos/TD-01..TD-09`):** BullMQ + Redis (`@nestjs/bullmq ^12.1.0`, `bullmq ^6.9.0`), AWS SDK v3 dual-endpoint `StorageModule` (`@aws-sdk/client-s3 ^3.1196.0`), dedicated `videos`/`thumbnails` buckets with 24h stale multipart expiry, S3 multipart presigned-part upload protocol (up to 10 GiB), standalone NestJS `video-worker` Compose service (`src/worker.ts`, `init: true`, `stop_grace_period: 35s`), system `ffmpeg`/`ffprobe` via `execFile` over internal presigned GET URLs, 4-state `DRAFT → PROCESSING → READY | FAILED` lifecycle, 11-char Base64URL `short_code`, and API-proxied RFC 9110 Byte-Range (`206 Partial Content`) streaming and attachment download (`TD-09`).
> - **Configuration, Auth, Errors & OpenAPI (`phase-01-configuracao-base/TD-01..TD-04`, `phase-02-auth/TD-02,TD-06..TD-08`, `openapi-docs-nestjs/TD-01..TD-03`):** `@nestjs/config` + Joi (`env.validation.ts`), `registerAs()` domain configs, TypeORM (`^0.3.28`) migrations with `synchronize: false`, global `JwtAuthGuard` + `@Public()`, `DomainException` envelope, `@nestjs/throttler`, and `buildSwaggerDocument(app)` + exported `nestjs-project/openapi.json`.
> - **Fixed Architecture & Governance Constraints (`CLAUDE.md`, `nestjs-project/CLAUDE.md`, `INSTRUCTIONS.md`):** Docker container-to-container networking uses Compose service names (never `localhost`/`127.0.0.1`); tests follow strict `*.spec.ts` / `*.integration-spec.ts` / `*.e2e-spec.ts` suffix boundaries; no 10 GiB file bytes pass through the NestJS API on upload.

> Settled non-TD hardening deliverables (resolved directly by existing docs/rules — no open trade-off to decide here):
> - Add `--maxmemory-policy noeviction` alongside `--appendonly yes` on the `redis` service in `nestjs-project/compose.yaml` (sole policy supported by BullMQ official docs).
> - Align `DB_HOST` default in `nestjs-project/src/config/env.validation.ts` from `'localhost'` to `'db'` (mandated by root `CLAUDE.md` Docker Networking rule).
> - Rename `src/videos/videos.module.spec.ts` and `src/worker/worker.module.spec.ts` to `*.integration-spec.ts` (mandated by `nestjs-project/CLAUDE.md` Test Type Selection rules).
> - Expand deterministic unit/integration/HTTP-hardening test suites (`storage.config`, `video-reconciler`, `video-maintenance.processor`, `video-filename.util`, `video.exceptions`, video DTO 10 GiB boundaries, real `ffmpeg.service` `lavfi` integration + presigned URL redaction, range/stream edge cases, `test/videos-hardening.e2e-spec.ts`, and `test/swagger.e2e-spec.ts` alignment with `buildSwaggerDocument(app)` + `/videos` OpenAPI assertions) following `.claude/skills/testing-guide-nestjs-project/`.
> - Synchronize `README.md`, `CLAUDE.md`, `nestjs-project/CLAUDE.md`, `docs/deployment-notes.md` (including the `phase-03-videos/TD-09` API proxy vs. presigned GET/CDN scaling trade-off and MinIO vs. AWS S3 CORS differences), `openapi.json`, and `.claude/skills/testing-guide-nestjs-project/` if stale.

---

## TD-01: Video Worker Fresh-Clone Bootstrap & Container Healthcheck Strategy

**Scope:** Backend

**Capability:** Transversal — covers: "Serviço de processamento em segundo plano (filas)", "Processamento automático do vídeo após upload (extração de duração e metadados)", "Geração automática de thumbnail a partir de um frame do vídeo"

**Context:** On a fresh clone, the standard setup flow runs `docker compose up -d` before `docker compose exec nestjs-api npm install` and `npm run migration:run`. Because `video-worker` currently invokes `./node_modules/.bin/ts-node` directly with no `restart` policy and no `healthcheck`, it exits permanently with code `127` before dependencies exist — and even after `npm install`, starting before `migration:run` can hit a missing `videos` table. Meanwhile, `video-worker` is a standalone NestJS `ApplicationContext` (`src/worker.ts`) with no HTTP port (`phase-03-videos/TD-05`) and must preserve `init: true` and `stop_grace_period: 35s` so `SIGTERM` reaches Node cleanly during in-flight FFmpeg runs.

**Options:**

### Option A: Resilient Bootstrap Entrypoint Script (`exec` into `ts-node`) + `restart: unless-stopped` + Non-HTTP Heartbeat Healthcheck
- Adds a lightweight shell entrypoint (e.g., `nestjs-project/scripts/worker-entrypoint.sh`) invoked by `video-worker` with `restart: unless-stopped`. The script polls calmly until `./node_modules/.bin/ts-node` is present and PostgreSQL reports `to_regclass('public.videos') IS NOT NULL` (via a one-shot `node`/`pg` check), then `exec`s `ts-node` so `tini` (`init: true`) still forwards `SIGTERM` directly to the Node worker within `stop_grace_period: 35s`. Once `WorkerModule` finishes bootstrapping, `src/worker.ts` writes and periodically refreshes a `/tmp/worker-health` heartbeat file (removed on `onApplicationShutdown`), and Docker's `healthcheck` verifies both a live worker PID and a fresh heartbeat timestamp without opening any HTTP port.
- **Pros:** Zero crash-loop noise or exit `127` on fresh clones; works seamlessly with the documented `docker compose up -d → npm install → migration:run` workflow and `make infra`/`make up`. Preserves `phase-03-videos/TD-05`'s portless `ApplicationContext` design and `SIGTERM` shutdown semantics. Healthcheck verifies actual NestJS/TypeORM/BullMQ readiness and live event-loop health rather than a superficial process check.
- **Cons:** Introduces a small shell entrypoint script and ~20 lines of heartbeat lifecycle code in `src/worker.ts`. During initial fresh-clone setup before `npm install` + `migration:run`, `video-worker` remains `starting`/`unhealthy` until setup finishes (automatically flipping to `healthy` once ready).

### Option B: Bake `node_modules` into `Dockerfile.dev` (Anonymous Volume) + `restart: on-failure` + `pgrep` Healthcheck
- Copies `package*.json` and runs `npm ci` inside `Dockerfile.dev`, mounts an anonymous `/home/node/app/node_modules` volume in `compose.yaml` to isolate container packages from the host bind mount, relies on `restart: on-failure` to retry until migrations exist, and uses `pgrep -f worker.ts` for the container healthcheck.
- **Pros:** `ts-node` is available immediately on first `docker compose up -d` without an entrypoint script.
- **Cons:** Anonymous `node_modules` volumes desync from the host tree (breaking host IDE TypeScript resolution and requiring `docker compose up -V --build` after dependency updates), contradicts the documented `docker compose exec nestjs-api npm install` workflow, generates noisy crash-loop logs prior to `migration:run`, and `pgrep` reports false-healthy if the worker hangs or loses Redis/DB connectivity.

### Option C: Gate `video-worker` Behind a Docker Compose `profile` + Embedded HTTP `/health` Server
- Places `video-worker` under `profiles: ["worker"]` so fresh clones only start it manually after `npm install` and `migration:run`, and embeds a minimal `node:http` `/health` server inside `src/worker.ts` for `curl`-based Docker healthchecks.
- **Pros:** Eliminates startup ordering concerns on fresh clones and uses standard HTTP probing for healthchecks.
- **Cons:** Violates `INSTRUCTIONS.md` and `ACCEPTANCE_CHECKLIST.md` expectations that a plain `docker compose up -d` launches storage, queue, and video worker together. Exposing an HTTP port inside `video-worker` weakens the portless standalone `ApplicationContext` boundary established in `phase-03-videos/TD-05`.

**Recommendation:** **Option A (Resilient bootstrap entrypoint with `exec` + `restart: unless-stopped` + non-HTTP heartbeat healthcheck)** — Solves fresh-clone exit `127` and pre-migration startup cleanly without breaking the existing bind-mounted `npm install` DX, preserves `init: true` and `stop_grace_period: 35s` signal forwarding, and verifies real worker readiness without adding an HTTP listener.

**Decision:** Option A (Resilient bootstrap entrypoint with `exec` + `restart: unless-stopped` + non-HTTP heartbeat healthcheck)

---

## TD-02: Unified Host & Container Presigned URL Reachability (`minio.localhost`) & Local MinIO CORS

**Scope:** Cross-layer

**Capability:** Transversal — covers: "Serviço de armazenamento de arquivos (vídeos e thumbnails)", "Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance"

**Context:** `phase-03-videos/TD-02` established dual S3 clients (`STORAGE_INTERNAL_ENDPOINT` for server-to-storage calls and `STORAGE_PUBLIC_ENDPOINT` for client-facing presigned upload part URLs). Currently `.env.example` sets both to `http://minio:9000`, which works inside Docker containers (E2E tests) but is unresolvable from host browsers and forces `scripts/manual-flows/lib/http.ts` to spoof the `Host` header against `127.0.0.1:9000`. Conversely, setting `http://localhost:9000` breaks in-container E2E tests because `localhost` inside `nestjs-api` refers to the API container itself. Additionally, browser direct-to-storage multipart uploads (Phases 04–05 `next-frontend/`) require CORS allowing `PUT`, `GET`, `HEAD` and exposing `ETag` so JavaScript can collect part ETags for `POST /videos/:id/uploads/complete`. Note that per official MinIO docs (`minio/minio` `docs/minio-limits.md`), our pinned MinIO server (`RELEASE.2025-10-15T17-29-55Z`) does **not** implement the S3 `PutBucketCors` XML API; instead, MinIO serves CORS server-wide via `MINIO_API_CORS_ALLOW_ORIGIN` and exposes `ETag` (plus `Content-Range`, `Accept-Ranges`, `Date`, `X-Amz-*`) in its built-in CORS middleware. This is `Cross-layer` because both backend signing/Compose networking and future frontend browser upload requests share the same endpoint and CORS contract. Builds on `phase-03-videos/TD-02` and `TD-04`.

**Options:**

### Option A: RFC 6761 `http://minio.localhost:9000` (`STORAGE_PUBLIC_ENDPOINT`) + Compose Network Alias `minio.localhost` + Server-Wide MinIO CORS Verified in `minio-init`
- Keeps `STORAGE_INTERNAL_ENDPOINT=http://minio:9000` for container-internal API/worker I/O and configures `STORAGE_PUBLIC_ENDPOINT=http://minio.localhost:9000` in `.env.example`. Adds a Docker Compose network alias `minio.localhost` on the `minio` service so all containers resolve `minio.localhost` to the `minio` container over the Compose bridge network, while host browsers and host Node scripts resolve `*.localhost` natively to `127.0.0.1` per RFC 6761 (zero `/etc/hosts` edits on modern OSes). Updates `scripts/manual-flows/lib/http.ts` to upload directly to `minio.localhost` (keeping fallback handling only for explicit `minio` overrides or legacy Linux NSS). Configures `MINIO_API_CORS_ALLOW_ORIGIN` explicitly on the `minio` Compose service, verifies `cors_allow_origin` in `minio-init` via `mc admin config get local api`, and verifies actual CORS preflight/response headers (`Access-Control-Allow-Origin`, `PUT`/`GET`/`HEAD`, `Access-Control-Expose-Headers` containing `ETag`) in automated integration/E2E tests.
- **Pros:** Single `STORAGE_PUBLIC_ENDPOINT` works identically from host browsers (`next-frontend`), host Node scripts (`scripts/manual-flows/`), and inside Docker containers (`nestjs-api` E2E tests) with valid AWS SigV4 `Host` signatures and zero host-header spoofing. Respects Docker Compose networking rules (no `localhost`/`127.0.0.1` container calls) and MinIO's actual server-wide CORS model while keeping `docs/deployment-notes.md` explicit about production AWS S3/R2 per-bucket `PutBucketCors` XML rules.
- **Cons:** Very old Linux hosts lacking `systemd-resolved`/`nss-myhostname` RFC 6761 support may require a one-line `/etc/hosts` entry (`127.0.0.1 minio.localhost`), which should be documented in `README.md`. Server-wide MinIO CORS applies globally to all local buckets rather than per-bucket XML rules (acceptable for local dev; production S3 uses per-bucket CORS).

### Option B: Host-Only `http://localhost:9000` (`STORAGE_PUBLIC_ENDPOINT`) + Per-Test Container Overrides
- Sets `STORAGE_PUBLIC_ENDPOINT=http://localhost:9000` in `.env.example` for host/browser reachability, and forces every in-container Jest E2E/integration spec to override `STORAGE_PUBLIC_ENDPOINT=http://minio:9000` before booting `AppModule`.
- **Pros:** Works on every host OS regardless of RFC 6761 `*.localhost` DNS support without `/etc/hosts` fallback notes.
- **Cons:** Reintroduces `localhost` into backend `.env.example` (clashing with the repo's Docker Networking discipline), makes container-side `curl`/debugging against presigned URLs fail out of the box, and splits test configuration from runtime `.env` configuration.

### Option C: Dedicated Reverse-Proxy Container (Nginx / Caddy) in Front of MinIO
- Adds a reverse-proxy container in `nestjs-project/compose.yaml` to terminate storage HTTP traffic on a shared alias and inject custom per-bucket CORS headers (`Access-Control-Allow-Methods: PUT, GET, HEAD`, `Access-Control-Expose-Headers: ETag`).
- **Pros:** Provides exact per-bucket custom CORS header control identical to AWS S3 XML rules in local dev.
- **Cons:** Adds an extra container, extra config file, and an extra network proxy hop in the 10 GiB upload data path, duplicating CORS support that MinIO already provides natively via `MINIO_API_CORS_ALLOW_ORIGIN`.

**Recommendation:** **Option A (RFC 6761 `http://minio.localhost:9000` with Compose alias `minio.localhost` + explicit `MINIO_API_CORS_ALLOW_ORIGIN` verified in `minio-init` and tests)** — Unifies host browser, host CLI script, and in-container test reachability under a single SigV4-valid endpoint with zero extra containers and native `ETag` CORS exposure aligned with MinIO's actual S3 compatibility surface.

**Decision:** Option A (RFC 6761 `http://minio.localhost:9000` + Compose alias `minio.localhost` + `MINIO_API_CORS_ALLOW_ORIGIN` verified in `minio-init` and tests)

---

## TD-03: Background Video Reconciliation Scheduling & Execution Hosting

**Scope:** Backend

**Capability:** Transversal — covers: "Serviço de processamento em segundo plano (filas)", "Pré-cadastro automático do vídeo como rascunho ao iniciar o upload", "Processamento automático do vídeo após upload (extração de duração e metadados)"

**Context:** Two background failure modes currently leave PostgreSQL out of sync with Object Storage and BullMQ: (1) abandoned `DRAFT` uploads whose incomplete multipart parts expire in MinIO/S3 after 24h (`MINIO_API_STALE_UPLOADS_EXPIRY=24h`) leave orphaned `DRAFT` rows in `videos`; and (2) a process crash or Redis transient error between PostgreSQL's `DRAFT → PROCESSING` commit and `videoQueueService.enqueueVideoProcessing()` (dual-write window in `VideosService.completeUpload`), or a crash before `onFailed` persists `FAILED`, can strand a row permanently in `PROCESSING`. A periodic reconciler/sweeper is needed to heal both states without degrading `nestjs-api` or adding unmanaged timers to Jest tests. Builds on `phase-03-videos/TD-01` and `TD-05`.

**Options:**

### Option A: Dedicated `video-maintenance` BullMQ Queue with BullMQ v6 `upsertJobScheduler()` Hosted in `WorkerModule`
- Registers a second queue `VIDEO_MAINTENANCE_QUEUE` (`video-maintenance`) in `QueueModule`, upserts a single idempotent BullMQ v6 Job Scheduler (`queue.upsertJobScheduler('video-reconcile', { every: intervalMs }, { name: 'reconcile-videos', ... })`) on `WorkerModule` bootstrap (gated by a config toggle such as `RECONCILE_ENABLED`, defaulting to `true` in runtime and disableable in tests), and processes ticks via a dedicated `VideoMaintenanceProcessor` (`@Processor(VIDEO_MAINTENANCE_QUEUE)`, `concurrency: 1`) delegating to `VideoReconcilerService`.
- **Pros:** Zero new npm dependencies — reuses installed `bullmq ^6.9.0` and `@nestjs/bullmq ^12.1.0` directly. `upsertJobScheduler` is natively deduplicated in Redis across N worker replicas, isolates maintenance traffic from `video-processing` worker concurrency, honors `BULLMQ_PREFIX` for clean test isolation, and keeps background sweep load completely off `nestjs-api`.
- **Cons:** Requires Redis to be up to trigger scheduled maintenance ticks (acceptable because `PROCESSING` reconciliation also inspects BullMQ in Redis). Adds a second queue token in `QueueModule` that module-level tests must account for cleanly.

### Option B: In-Process `@nestjs/schedule` (`@Interval` / `@Cron`) Inside `WorkerModule` or `AppModule`
- Installs `@nestjs/schedule` (and `cron`) and triggers `VideoReconcilerService.reconcile()` via an in-process timer decorator.
- **Pros:** Fires `DRAFT` cleanup ticks even if Redis is temporarily unavailable; minimal NestJS boilerplate.
- **Cons:** Adds a new runtime dependency (`@nestjs/schedule`), creates N independent timers across N replicas (relying entirely on DB locks to drop duplicate triggers), lacks BullMQ job observability/history/retries, and introduces Node timer handles that frequently leak open handles in Jest suites unless guarded.

### Option C: External Cron Container (`crontab` / `ofelia`) Invoking a Standalone CLI Entrypoint
- Adds a separate scheduler container in `nestjs-project/compose.yaml` that periodically spawns a fresh Node process (`src/reconcile.ts`) to run one reconciliation pass and exit.
- **Pros:** Zero idle memory between sweeps and complete process isolation from video processing jobs.
- **Cons:** Adds another Compose service outside `docs/diagrams/software-arch.mermaid` and incurs full NestJS + TypeORM + S3 + Redis cold-start overhead on every sweep interval.

**Recommendation:** **Option A (Dedicated `video-maintenance` BullMQ queue with BullMQ v6 `upsertJobScheduler()` hosted in `WorkerModule`)** — Leverages the existing BullMQ + Redis + standalone `video-worker` architecture with zero new dependencies, native cross-replica schedule deduplication, clean `BULLMQ_PREFIX` test isolation, and zero impact on `nestjs-api`.

**Decision:** Option A (Dedicated `video-maintenance` BullMQ queue with BullMQ v6 `upsertJobScheduler()` hosted in `WorkerModule`)
**Libraries:** `@nestjs/bullmq`, `bullmq`

---

## TD-04: Reconciliation Concurrency Coordination, Safety Thresholds & Stuck-`PROCESSING` Recovery Semantics

**Scope:** Backend

**Capability:** Transversal — covers: "Serviço de processamento em segundo plano (filas)", "Pré-cadastro automático do vídeo como rascunho ao iniciar o upload", "Processamento automático do vídeo após upload (extração de duração e metadados)"

**Context:** Even with a single BullMQ Job Scheduler (`TD-03`), multiple worker replicas, manual triggers, or overlapping slow S3 runs could execute reconciliation concurrently, while overly aggressive queries could race with active `completeUpload` calls or interfere with live test fixtures. The reconciler needs a safe locking strategy, bounded batch processing, and deterministic recovery rules for both expired `DRAFT` rows and stuck `PROCESSING` rows. Depends on `TD-03` and builds on `phase-03-videos/TD-03`, `TD-04`, and `TD-07`.

**Options:**

### Option A: PostgreSQL Session Advisory Lock (`pg_try_advisory_lock` on Dedicated `QueryRunner`) + Bounded Batch `LIMIT` + BullMQ `jobId` State Inspection
- Acquires a non-blocking session advisory lock via `dataSource.createQueryRunner()` (`connect()` → `SELECT pg_try_advisory_lock($1)` → run bounded sweeps → `finally { pg_advisory_unlock($1); release(); }`), skipping the tick immediately if another instance holds the lock. Because the lock is bound to the PostgreSQL session, a sudden worker crash releases it automatically on disconnect.
- **Expired `DRAFT` sweep:** Queries up to `RECONCILE_BATCH_SIZE` (default `50`) rows with `status = 'DRAFT' AND created_at < NOW() - RECONCILE_DRAFT_TTL_HOURS` (default `24h`, matching `MINIO_API_STALE_UPLOADS_EXPIRY=24h`), calls best-effort `abortMultipartUpload` (ignoring `NoSuchUpload`, logging transient errors without halting the batch), and runs conditional `DELETE FROM videos WHERE id = :id AND status = 'DRAFT'` so a concurrent `completeUpload` transition is never clobbered.
- **Stuck `PROCESSING` sweep:** Queries up to `RECONCILE_BATCH_SIZE` rows with `status = 'PROCESSING' AND updated_at < NOW() - RECONCILE_PROCESSING_STALE_MINUTES` (default `15m`, well above `FFMPEG_TIMEOUT_MS` retries and test fixtures), inspects `videoProcessingQueue.getJob(video.id)` + `job.getState()`: leaves `active`/`waiting`/`delayed`/`prioritized`/`waiting-children` untouched; re-enqueues `process-video` (`jobId: video.id`) when the job is missing (or stale `completed` after removing the stale job) to heal dual-write crashes; and conditionally terminalizes (`UPDATE ... SET status = 'FAILED', processing_error = :sanitizedReason WHERE id = :id AND status = 'PROCESSING'`) when the job is orphaned in `failed` state.
- **Pros:** Crash-safe lock release with zero TTL expiry or watchdog complexity; avoids holding open DB transactions across S3/Redis network calls; bounded batch `LIMIT` prevents memory/I/O spikes; conditional SQL `WHERE status = ...` guards prevent races with live API uploads; configurable thresholds (`RECONCILE_INTERVAL_MS`, `RECONCILE_DRAFT_TTL_HOURS`, `RECONCILE_PROCESSING_STALE_MINUTES`, `RECONCILE_BATCH_SIZE`) allow deterministic integration testing without waiting 24 hours.
- **Cons:** Holds one pooled PostgreSQL connection via `QueryRunner` for the duration of the sweep (mitigated by bounded `LIMIT` and explicit `finally { release() }`). Relies on `jobId === video.id` invariant established in `VideoQueueService`.

### Option B: Redis TTL Lock (`SET key value NX PX`) + Unbounded Full-Table Scan
- Coordinates concurrent sweeps with a Redis key + TTL and loads all expired `DRAFT` and stuck `PROCESSING` rows in one pass.
- **Pros:** Does not hold a PostgreSQL connection while issuing S3 `abortMultipartUpload` calls.
- **Cons:** TTL-based Redis locks risk split-brain overlap if a large S3 abort batch outlives the TTL (requiring lock-renewal timers) or stall recovery until TTL expiry after a worker crash. Unbounded scans risk memory pressure and long lock durations under backlog.

### Option C: Transactional Row Locking (`SELECT ... FOR UPDATE SKIP LOCKED`) Across S3 & Redis Calls
- Wraps each reconciliation batch inside a PostgreSQL transaction using `FOR UPDATE SKIP LOCKED`, calling MinIO `abortMultipartUpload` and BullMQ `getJob`/`add` before committing.
- **Pros:** Permits horizontal parallelism across replicas without a global singleton lock.
- **Cons:** Holding PostgreSQL transactions open across external S3 and Redis network I/O is a well-known PostgreSQL anti-pattern that causes connection pool exhaustion, MVCC vacuum bloat, and row-lock contention/deadlocks against concurrent `POST /videos/:id/uploads/complete` or `abort` requests.

**Recommendation:** **Option A (PostgreSQL session advisory lock on a dedicated `QueryRunner` + bounded batch `LIMIT` + conditional state transitions + BullMQ `jobId` inspection)** — Guarantees crash-safe single-runner mutual exclusion without TTL split-brain or idle-in-transaction anti-patterns, stays race-safe against live API traffic, and cleanly heals both 24h abandoned `DRAFT` records and dual-write stuck `PROCESSING` rows.

**Decision:** Option A (PostgreSQL `pg_try_advisory_lock` on dedicated `QueryRunner` + bounded batch `LIMIT` + conditional SQL + BullMQ `jobId` inspection)
**Libraries:** `typeorm`, `bullmq`

---

## TD-05: Full-Pipeline Video E2E Orchestration & BullMQ Queue Isolation Strategy

**Scope:** Backend

**Capability:** Transversal — covers: "Serviço de armazenamento de arquivos (vídeos e thumbnails)", "Serviço de processamento em segundo plano (filas)", "Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance", "Processamento automático do vídeo após upload (extração de duração e metadados)", "Geração automática de thumbnail a partir de um frame do vídeo", "Reprodução via streaming (sem necessidade de download completo)", "Download do vídeo pelo usuário"

**Context:** Existing E2E specs (`test/videos-uploads.e2e-spec.ts` and `test/videos-playback.e2e-spec.ts`) test upload endpoints and pre-seeded `READY` playback endpoints separately, leaving the live HTTP-upload → MinIO → BullMQ → `VideoProcessingProcessor` → `ffmpeg`/`ffprobe` → `READY`/`FAILED` → HTTP Range/download/thumbnail chain unverified in automated `npm run test:e2e`. Adding `test/videos-pipeline.e2e-spec.ts` requires deciding how the worker process and Redis queue are orchestrated during Jest E2E runs without interfering with the live `video-worker` Compose container or introducing flakiness. Builds on `phase-03-videos/TD-01`, `TD-05`, `TD-06`, `TD-09`, and `TD-03`.

**Options:**

### Option A: In-Process `AppModule` + `WorkerModule` Sharing a Unique `BULLMQ_PREFIX` (`bull-e2e-<id>`) Against Real Compose Postgres, MinIO, Redis & FFmpeg
- Boots both the NestJS HTTP app (`AppModule` via `supertest`) and the standalone worker context (`WorkerModule` via `Test.createTestingModule`) in the same Jest E2E suite with a per-suite unique `BULLMQ_PREFIX` override and `RECONCILE_ENABLED=false` (preventing background maintenance timer interference). Tests execute real multipart uploads (including >5 MiB multi-part resume via `GET /uploads/parts`), real BullMQ dispatch, real `ffprobe`/`ffmpeg` processing (landscape, vertical/short clip, corrupt file → `FAILED`, multi-channel isolation), and real `206 Partial Content` / download / thumbnail responses, then close the worker and call `queue.obliterate({ force: true })` + delete test S3 objects and DB rows in `afterAll`.
- **Pros:** Exercises 100% real Compose PostgreSQL, MinIO, Redis, and container `ffmpeg`/`ffprobe` with zero mocks of real infrastructure (satisfying `ACCEPTANCE_CHECKLIST.md`). Complete queue isolation from the live `video-worker` container prevents cross-contamination and keeps `npm run test:e2e` deterministic even in CI environments where only infra containers run.
- **Cons:** Runs API and worker in one Jest Node process during the pipeline spec (requiring disciplined `afterAll` teardown of worker, queues, S3 objects, and restored `process.env.BULLMQ_PREFIX`); cross-container process separation is verified separately via `make flow-video-happy` / `flow-video-large`.

### Option B: Drive the External Live `video-worker` Compose Container via the Default `bull` Prefix
- Boots only `AppModule` in Jest E2E with the default `BULLMQ_PREFIX=bull` and polls `GET /videos/:id/status` until the external `video-worker` container finishes processing each uploaded test fixture.
- **Pros:** Exercises true cross-container process boundaries inside `npm run test:e2e`.
- **Cons:** Couples Jest E2E determinism to an external container's runtime state, mixes test jobs with live/manual jobs in the default `bull` namespace (preventing safe `queue.obliterate`), and makes testing worker config overrides or isolated failure scenarios fragile.

### Option C: Mock BullMQ / `FfmpegService` in E2E and Rely Solely on Unit/Integration Tests for Worker Processing
- Stubs `VideoQueueService` or `FfmpegService` in E2E tests and simulates `READY`/`FAILED` status transitions via direct SQL updates.
- **Pros:** Faster E2E runtime with no FFmpeg execution during `npm run test:e2e`.
- **Cons:** Leaves the real API → MinIO → Redis → Worker → FFmpeg → Playback integration path untested in automated E2E and conflicts with `ACCEPTANCE_CHECKLIST.md` ("without mocking services that can run against real Compose infrastructure").

**Recommendation:** **Option A (In-process `AppModule` + `WorkerModule` with per-suite `BULLMQ_PREFIX` isolation and `RECONCILE_ENABLED=false` against real Compose services)** — Delivers deterministic, isolated, zero-mock end-to-end verification of the entire video pipeline inside `npm run test:e2e`, complementing the live cross-container manual flow scripts.

**Decision:** Option A (In-process `AppModule` + `WorkerModule` with per-suite `BULLMQ_PREFIX` isolation and `RECONCILE_ENABLED=false` against real Compose services)

---

## TD-06: Real 10 GiB Non-Blocking Upload Proof Methodology

**Scope:** Repo-wide

**Capability:** Transversal — covers: "Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance", "Processamento automático do vídeo após upload (extração de duração e metadados)", "Reprodução via streaming (sem necessidade de download completo)", "Download do vídeo pelo usuário"

**Context:** `INSTRUCTIONS.md` and `docs/project-plan.md` make non-blocking upload of videos up to **10 GiB (`10,737,418,240` bytes)** a core acceptance criterion (and blocking the API with a 10 GiB payload is an automatic disqualification). Automated E2E tests validate the 10 GiB DTO/service boundary (`MAX_VIDEO_FILE_SIZE_BYTES`) and multi-part resume (>5 MiB), but cannot routinely transfer 10 GiB on every `npm run test:e2e` run. We need a repeatable, configurable manual proof script (`scripts/manual-flows/05-video-large-upload-proof.ts` + root `Makefile` target `flow-video-large`) that empirically proves a real 10 GiB direct-to-storage upload, `listParts` resume, bounded API RSS memory, concurrent API responsiveness, real `video-worker` processing, playback/download headers, and full cleanup — without requiring 20+ GiB of host disk or hours of video encoding. Builds on `phase-03-videos/TD-04`, `TD-06`, `TD-09`, and `TD-02`.

**Options:**

### Option A: On-the-Fly Padded ISO BMFF MP4 Stream (Fast-Start MP4 Head + 64-Bit `free` Box Padding) with Reusable Zero Buffer, Configurable Size (`PROOF_SIZE_BYTES`, Default 10 GiB), Concurrent API/RSS Probes & Automatic Cleanup
- Generates a valid small fast-start MP4 clip (`ffmpeg -movflags +faststart`, `moov` before `mdat`) in memory, appends a spec-compliant ISO BMFF 64-bit extended-size `free` box header (`size=1`, type=`free`, `largesize=remainingBytes`) so the logical MP4 length equals `PROOF_SIZE_BYTES` (default `10_737_418_240` bytes = 10 GiB, overridable via env for fast smoke runs). Part 1 carries the MP4 head + `free` header + zero padding; parts 2..N stream from a single reusable zero-filled `Buffer` (configurable part size, e.g., 64–100 MiB, keeping host script RAM <150 MiB and writing **0 bytes** of temp fixture to host disk). Mid-upload, the script pauses to verify `GET /videos/:id/uploads/parts` resume; throughout the transfer, it concurrently probes `nestjs-api` HTTP latency (`GET /`) and samples API container RSS (`docker stats`), then calls `POST /complete`, waits for real `video-worker` `ffprobe` + thumbnail generation (proving `TD-06` Range-seeking processes a 10 GiB object in seconds), verifies `206 Partial Content` streaming + `GET /download` headers (`Content-Length: 10737418240`), and deletes the 10 GiB MinIO object + DB fixture in `finally`.
- **Pros:** Transfers and assembles a genuine 10 GiB (`10,737,418,240`-byte) valid MP4 object in MinIO (`HeadObject` + PostgreSQL `bigint` `file_size` + `ffprobe` + `ffmpeg` thumbnail + `206` stream all run against real 10 GiB data) in minutes with zero host temp file, bounded host RAM, and empirical API RSS/latency telemetry. Configurable `PROOF_SIZE_BYTES` also enables rapid smoke testing in CI/dev.
- **Cons:** Trailing bytes after the playable clip are zero-filled padding inside a valid ISO BMFF `free` box rather than high-entropy encoded frames (accurately proving network/storage multipart throughput, API non-blocking, and Range-seeking, though not transcoding speed, which is out of Phase 03 scope). Temporarily uses ~10.5 GiB inside Docker's `minio_data` volume until the `finally` cleanup removes the object.

### Option B: Pre-Encode a Real 10 GiB Video File on Host Disk via `ffmpeg` and Stream From Disk
- Uses `ffmpeg` to generate a real 10 GiB high-bitrate MP4 file on the host filesystem, then reads and uploads part slices from disk.
- **Pros:** Every byte of the 10 GiB payload is real encoded video frames.
- **Cons:** Requires >20 GiB of free disk space (10 GiB host fixture + 10 GiB MinIO object), spends tens of minutes of heavy CPU encoding before the upload test even begins, and adds no meaningful Phase 03 validation over Option A because Phase 03 performs header probing and single-frame thumbnail extraction, not full-file transcoding.

### Option C: Synthetic / Small-File Extrapolation (Upload 50 MiB and Rely on Unit Tests for 10 GiB)
- Exercises the manual multipart flow with a 50 MiB file and relies on DTO/service unit tests to assert `MAX_VIDEO_FILE_SIZE_BYTES = 10_737_418_240`.
- **Pros:** Completes in a few seconds with negligible disk usage.
- **Cons:** Never empirically proves real 10 GiB S3 multipart assembly (`>100` parts), PostgreSQL `bigint` persistence at 10 GiB, sustained API RSS/latency stability under multi-minute concurrent transfer, or `ffprobe` HTTP Range-seeking on a true 10 GiB object.

**Recommendation:** **Option A (On-the-fly padded fast-start ISO BMFF MP4 with 64-bit `free` box, reusable zero buffer, configurable `PROOF_SIZE_BYTES` defaulting to 10 GiB, concurrent API RSS/latency probes, and guaranteed `finally` cleanup)** — Empirically proves every Phase 03 10 GiB non-blocking requirement end-to-end against real Compose services in minutes without wasting 10 GiB of host disk or CPU encoding time.

**Decision:** Option A (On-the-fly padded fast-start ISO BMFF MP4 with 64-bit `free` box, reusable zero buffer, configurable `PROOF_SIZE_BYTES` defaulting to 10 GiB, API RSS/latency probes, and `finally` cleanup)

---

## Decisions Summary

| ID | Scope | Decision | Recommendation | Choice |
|----|-------|----------|---------------|--------|
| TD-01 | Backend | Video Worker Fresh-Clone Bootstrap & Container Healthcheck Strategy | A (Resilient `exec` entrypoint + `restart: unless-stopped` + non-HTTP heartbeat healthcheck) | Option A (Resilient `exec` entrypoint + `restart: unless-stopped` + heartbeat healthcheck) |
| TD-02 | Cross-layer | Unified Host & Container Presigned URL Reachability (`minio.localhost`) & Local MinIO CORS | A (RFC 6761 `http://minio.localhost:9000` + Compose alias + `MINIO_API_CORS_ALLOW_ORIGIN` verified in `minio-init`/tests) | Option A (RFC 6761 `http://minio.localhost:9000` + Compose alias + MinIO CORS) |
| TD-03 | Backend | Background Video Reconciliation Scheduling & Execution Hosting | A (Dedicated `video-maintenance` BullMQ queue + BullMQ v6 `upsertJobScheduler()` in `WorkerModule`) | Option A (`video-maintenance` BullMQ queue + `upsertJobScheduler()` in `WorkerModule`) |
| TD-04 | Backend | Reconciliation Concurrency Coordination, Safety Thresholds & Stuck-`PROCESSING` Recovery Semantics | A (PostgreSQL `pg_try_advisory_lock` on dedicated `QueryRunner` + batch `LIMIT` + conditional SQL + BullMQ `jobId` inspection) | Option A (PG `pg_try_advisory_lock` on `QueryRunner` + batch `LIMIT` + BullMQ `jobId` inspection) |
| TD-05 | Backend | Full-Pipeline Video E2E Orchestration & BullMQ Queue Isolation Strategy | A (In-process `AppModule` + `WorkerModule` with per-suite `BULLMQ_PREFIX` isolation & `RECONCILE_ENABLED=false`) | Option A (In-process `AppModule` + `WorkerModule` with unique `BULLMQ_PREFIX`) |
| TD-06 | Repo-wide | Real 10 GiB Non-Blocking Upload Proof Methodology | A (On-the-fly fast-start ISO BMFF MP4 + 64-bit `free` box padding, reusable zero buffer, configurable 10 GiB default, API RSS/latency probes & cleanup) | Option A (On-the-fly fast-start ISO BMFF MP4 + 64-bit `free` box + API RSS/latency probes) |
