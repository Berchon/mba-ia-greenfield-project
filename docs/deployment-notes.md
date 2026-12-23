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

- **Browser-facing `STORAGE_PUBLIC_ENDPOINT` & bucket CORS policy (Phase 03 / `SI-03.2`, `SI-03.5`, `TD-02`, `TD-04`):**
  - Local Docker Compose sets both `STORAGE_INTERNAL_ENDPOINT` and `STORAGE_PUBLIC_ENDPOINT` to `http://minio:9000` for container-to-container integration/E2E tests.
  - **Production action:** set `STORAGE_PUBLIC_ENDPOINT` to the external HTTPS endpoint reachable by end-user browsers, configure a CORS policy on the `videos` bucket allowing `PUT` from the frontend origin and exposing the `ETag` response header (needed to assemble `parts: [{ partNumber, etag }]` for `POST /videos/:id/uploads/complete`), and verify whether `forcePathStyle: true` in `StorageModule` matches the target S3 provider's addressing mode.

---

## Message Queue (Redis / BullMQ)

- **Redis authentication, TLS, and database selection (Phase 03 / `SI-03.3`, `TD-01`):**
  - Local Docker Compose connects `QueueModule` using only `REDIS_HOST` and `REDIS_PORT` (`connection: { host, port }`) with no auth or TLS.
  - **Production action:** managed Redis services typically require authentication (`password`/`username`), TLS (`tls: {}` or `rediss://`), and optionally a dedicated logical `db` index. Extend `queueConfig` and `env.validation.ts` before deploying to production.

- **Redis persistence and eviction policy (Phase 03 / `SI-03.1`, `SI-03.3`, `TD-01`):**
  - Local Docker Compose enables AOF persistence (`--appendonly yes`).
  - **Production action:** configure Redis with `maxmemory-policy noeviction` and durable persistence so BullMQ never silently evicts active job metadata or worker locks under memory pressure.

---

## API & Video Worker Runtime

- **Reverse-proxy JSON body limit for large multipart completions (Phase 03 / `SI-03.5`, `TD-04`):**
  - `nestjs-project/src/main.ts` raises the Express JSON body parser limit to `1mb` (`app.useBodyParser('json', { limit: '1mb' })`) so `POST /videos/:id/uploads/complete` accepts payloads up to `MAX_MULTIPART_PARTS = 10_000` parts (~650 KB), including 10 GiB uploads at the 5 MiB S3 minimum part size (`2,048` parts).
  - **Production action:** ensure any upstream reverse proxy / load balancer / WAF (Nginx, ALB, Cloudflare, etc.) permits at least `1 MB` JSON request bodies on `POST /videos/:id/uploads/complete`.

- **Standalone `video-worker` deployment & graceful shutdown (Phase 03 / `SI-03.6`, `TD-05`, `TD-06`):**
  - Local Docker Compose runs `video-worker` from `Dockerfile.dev` (which installs `ffmpeg` and `ffprobe`) with `init: true` and `stop_grace_period: 35s` (above `FFMPEG_TIMEOUT_MS=30000`).
  - **Production action:** ensure the production worker container image includes `ffmpeg`/`ffprobe`, runs `npm run start:worker` (`node dist/worker`) as a separate scalable workload from `nestjs-api`, and sets container termination grace period higher than `FFMPEG_TIMEOUT_MS` so in-flight jobs finish cleanly on `SIGTERM`.

- **Stale `DRAFT` database records (Phase 03 / `SI-03.5`, `TD-03`, `TD-07`):**
  - S3/MinIO aborts incomplete multipart upload parts automatically after 24h, but corresponding un-aborted `DRAFT` rows remain in PostgreSQL.
  - **Production action:** schedule a periodic cleanup job if you want to prune expired `DRAFT` rows older than 24h.
