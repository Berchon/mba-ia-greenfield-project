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

---

## Message Queue (Redis / BullMQ)

- **Redis authentication, TLS, and database selection (Phase 03 / `SI-03.3`, `TD-01`):**
  - Local Docker Compose connects `QueueModule` using only `REDIS_HOST` and `REDIS_PORT` (`connection: { host, port }`) with no auth or TLS.
  - **Production action:** managed Redis services typically require authentication (`password`/`username`), TLS (`tls: {}` or `rediss://`), and optionally a dedicated logical `db` index. Extend `queueConfig` and `env.validation.ts` before deploying to production.
