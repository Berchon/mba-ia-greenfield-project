# Deployment Notes — Production Infrastructure Checklist

Living operational notes for differences between local Docker Compose development and production deployments. Add items here as infrastructure requirements emerge during implementation, and audit this file during Phase Closing (Stage 4).

---

## Object Storage (S3-Compatible)

- **Abort incomplete multipart uploads (`videos` bucket — Phase 03 / `SI-03.1`, `TD-03`):**
  - Local Docker Compose uses MinIO's server-wide settings (`MINIO_API_STALE_UPLOADS_EXPIRY=24h` and `MINIO_API_STALE_UPLOADS_CLEANUP_INTERVAL=6h`) because MinIO rejects S3 `<AbortIncompleteMultipartUpload>` XML lifecycle rules via `mc ilm rule import` (`400 InvalidArgument`).
  - **Production action (AWS S3, Cloudflare R2, etc.):** configure a per-bucket lifecycle rule on the `videos` bucket with `AbortIncompleteMultipartUpload` (`DaysAfterInitiation: 1`) via IaC (Terraform/CloudFormation) or the provider console so abandoned multipart uploads (up to 10 GB) do not leak storage.

- **Local MinIO image provenance (Phase 03 / `SI-03.1`, `TD-02`):**
  - Official `minio/minio`, `minio/mc`, and `quay.io/minio/*` community tags are no longer reachable (`denied` / `no such manifest`). Local Docker Compose pins `ghcr.io/coollabsio/minio:RELEASE.2025-10-15T17-29-55Z@sha256:69b55a1c1c5dc285ce04db96689f5b2102317fc77a50680a1874ca6efd1c87f9` by immutable digest (bundling `minio`, `mc`, and `sh`).
  - **Production action:** do **not** run a frozen community MinIO mirror in production. Use managed S3-compatible storage (AWS S3, Cloudflare R2, etc.) or an actively maintained open-source S3-compatible server (e.g., SeaweedFS, RustFS, or Garage).

- **Browser-facing `STORAGE_PUBLIC_ENDPOINT` & bucket CORS policy (Phase 03 / `SI-03.2`, `SI-03.5`, `TD-02`, `TD-04`; updated in `task-phase-03-hardening/TD-02`):**
  - Local dev sets `STORAGE_INTERNAL_ENDPOINT=http://minio:9000` and `STORAGE_PUBLIC_ENDPOINT=http://minio.localhost:9000` in `nestjs-project/.env.example` (with `http://minio:9000` as the Joi default for the internal endpoint), while `compose.yaml` provides the `minio.localhost` network alias so host browsers and containers resolve the exact same SigV4 presigned URL authority. On legacy Linux hosts where `*.localhost` does not resolve to loopback automatically, add `127.0.0.1 minio.localhost` to `/etc/hosts`.
  - MinIO applies CORS **server-wide** via `MINIO_API_CORS_ALLOW_ORIGIN` (Compose default: `http://localhost:3001,http://127.0.0.1:3001`), verified at startup by `minio-init`.
  - **Production action (AWS S3, Cloudflare R2, etc.):** set `STORAGE_PUBLIC_ENDPOINT` to the external HTTPS endpoint reachable by end-user browsers, configure a **per-bucket** `PutBucketCors` XML rule on the `videos` bucket via IaC (Terraform/CloudFormation) allowing `PUT`, `GET`, and `HEAD` from the frontend origin, allowing `Content-Type` / `Range` headers, and exposing `ETag` (plus `Content-Range`, `Content-Length`, `Accept-Ranges` if read directly by browsers) — note that `ETag` is required to assemble `parts: [{ partNumber, etag }]` for `POST /videos/:id/uploads/complete`. Verify whether `forcePathStyle: true` in `StorageModule` matches the target S3 provider's addressing mode.

  ```xml
  <!-- Example AWS S3 PutBucketCors rule for the videos bucket -->
  <CORSConfiguration>
    <CORSRule>
      <AllowedOrigin>https://app.example.com</AllowedOrigin>
      <AllowedMethod>PUT</AllowedMethod>
      <AllowedMethod>GET</AllowedMethod>
      <AllowedMethod>HEAD</AllowedMethod>
      <AllowedHeader>*</AllowedHeader>
      <ExposeHeader>ETag</ExposeHeader>
      <MaxAgeSeconds>3600</MaxAgeSeconds>
    </CORSRule>
  </CORSConfiguration>
  ```

- **API-proxied streaming vs. presigned GET / CDN scaling trade-off (`phase-03-videos/TD-09`):**
  - Current Phase 03 delivery routes `GET /videos/:shortCode/stream`, `/download`, and `/thumbnail` through `nestjs-api` so the API enforces `READY`-only visibility, RFC 9110 single byte-range capping (`STREAM_CHUNK_BYTES`), `Content-Disposition: attachment` filenames, and thumbnail caching headers without exposing internal bucket URLs directly.
  - **Scaling trade-off:** proxying media bytes through Node/Express keeps the local architecture simple and enforces centralized access control, but consumes API egress bandwidth and event-loop sockets at high concurrency. For production scale, consider migrating public `READY` playback and thumbnails to short-lived presigned GET URLs or a CDN (e.g., CloudFront / Cloudflare) backed by private object storage, keeping the API solely on metadata, authorization, and upload orchestration.

---

## Message Queue (Redis / BullMQ)

- **Redis authentication, TLS, and database selection (Phase 03 / `SI-03.3`, `TD-01`):**
  - Local Docker Compose connects `QueueModule` using only `REDIS_HOST` and `REDIS_PORT` (`connection: { host, port }`) with no auth or TLS.
  - **Production action:** managed Redis services typically require authentication (`password`/`username`), TLS (`tls: {}` or `rediss://`), and optionally a dedicated logical `db` index. Extend `queueConfig` and `env.validation.ts` before deploying to production.

- **Redis persistence and eviction policy (Phase 03 / `SI-03.1`, `SI-03.3`, `TD-01`; updated in `task-phase-03-hardening/TD-03`):**
  - Local Docker Compose enables both AOF persistence and `noeviction` (`redis-server --appendonly yes --maxmemory-policy noeviction`).
  - **Production action:** ensure managed Redis is configured with `maxmemory-policy noeviction` and durable persistence (AOF/RDB) so BullMQ never silently evicts active job metadata, repeatable job schedulers, or worker locks under memory pressure.

---

## API & Video Worker Runtime

- **Reverse-proxy JSON body limit for large multipart completions (Phase 03 / `SI-03.5`, `TD-04`):**
  - `nestjs-project/src/main.ts` raises the Express JSON body parser limit to `1mb` (`app.useBodyParser('json', { limit: '1mb' })`) so `POST /videos/:id/uploads/complete` accepts payloads up to `MAX_MULTIPART_PARTS = 10_000` parts (~650 KB), including 10 GiB uploads at the 5 MiB S3 minimum part size (`2,048` parts).
  - **Production action:** ensure any upstream reverse proxy / load balancer / WAF (Nginx, ALB, Cloudflare, etc.) permits at least `1 MB` JSON request bodies on `POST /videos/:id/uploads/complete`.

- **Standalone `video-worker` deployment, healthcheck & graceful shutdown (Phase 03 / `SI-03.6`, `TD-05`, `TD-06`; updated in `task-phase-03-hardening/TD-01`):**
  - Local Docker Compose runs `video-worker` from `Dockerfile.dev` (which installs `ffmpeg` and `ffprobe`) via `scripts/worker-entrypoint.sh` with `init: true`, `stop_grace_period: 35s` (above `FFMPEG_TIMEOUT_MS=30000`), and a container `healthcheck` validating `/tmp/worker-health` (PID liveness and timestamp freshness). `src/worker.ts` calls `app.enableShutdownHooks([], { useProcessExit: true })` so `SIGTERM` exits cleanly with code `0` after removing the heartbeat file.
  - **Production action:** ensure the production worker container image includes `ffmpeg`/`ffprobe`, runs `npm run start:worker` (`node dist/worker`) as a separate scalable workload from `nestjs-api`, configures an equivalent process/heartbeat liveness probe, and sets container termination grace period higher than `FFMPEG_TIMEOUT_MS` so in-flight jobs finish cleanly on `SIGTERM`.

- **Background reconciliation of abandoned `DRAFT` and stuck `PROCESSING` videos (`task-phase-03-hardening/TD-03`, `TD-04`):**
  - `VideoMaintenanceScheduler` registers the BullMQ v6 `video-reconcile` job scheduler (job name `reconcile-videos`) on the `video-maintenance` queue, or skips registration when `RECONCILE_ENABLED=false`. `VideoMaintenanceProcessor` (`concurrency: 1`) invokes `VideoReconcilerService`, which acquires PostgreSQL session advisory lock `3040001` via a dedicated `QueryRunner` (no open transaction across S3/Redis I/O) so multi-replica workers never double-reconcile.
  - Tuning environment variables:
    - `RECONCILE_ENABLED` (default `true`) — set to `false` to disable scheduling (e.g., in isolated tests)
    - `RECONCILE_INTERVAL_MS` (default `300000` / 5 min) — scheduler cadence
    - `RECONCILE_DRAFT_TTL_HOURS` (default `24`) — age threshold before aborting multipart uploads and deleting `DRAFT` rows
    - `RECONCILE_PROCESSING_STALE_MINUTES` (default `15`) — age threshold before re-enqueueing or failing stuck `PROCESSING` rows
    - `RECONCILE_BATCH_SIZE` (default `50`) — max records processed per category per tick
  - **Production action:** keep `RECONCILE_DRAFT_TTL_HOURS` aligned with the S3 `AbortIncompleteMultipartUpload` lifecycle rule (`DaysAfterInitiation: 1`) and monitor worker logs for advisory-lock skips or repeated stuck-`PROCESSING` recoveries.
