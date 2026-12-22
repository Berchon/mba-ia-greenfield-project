# phase-03-videos — Progress

**Status:** in_progress
**SIs:** 1/7 completed

### SI-03.1 — Set Up Infrastructure, Environment Config, and Dependencies
- **Status:** completed
- **Tests:** `env.validation.integration-spec.ts` passing (full suite: 23/23 suites, 149/149 tests; e2e: 3/3 suites, 52/52 tests; `tsc --noEmit` & `lint` exit 0)
- **Observations:**
  - **MinIO multipart cleanup:** MinIO rejects per-bucket `<AbortIncompleteMultipartUpload>` XML lifecycle rules via `mc ilm rule import` (`400 InvalidArgument`). Enforced the 24h equivalent server-wide via `MINIO_API_STALE_UPLOADS_EXPIRY=24h` and `MINIO_API_STALE_UPLOADS_CLEANUP_INTERVAL=6h` in `compose.yaml` (verified by `minio-init`). Recorded the AWS S3/R2 per-bucket lifecycle action in `docs/deployment-notes.md` and added a Stage 4 audit checkbox to `.agents/workflow/ACCEPTANCE_CHECKLIST.md`.
  - **MinIO image provenance:** Official `minio/minio`, `minio/mc`, and `quay.io/minio/*` repositories are no longer reachable (`denied` / `no such manifest`). Both `minio` and `minio-init` pin the third-party mirror `ghcr.io/coollabsio/minio:RELEASE.2025-10-15T17-29-55Z@sha256:69b55a1c1c5dc285ce04db96689f5b2102317fc77a50680a1874ca6efd1c87f9` by immutable digest for local dev/testing (production guidance logged in `docs/deployment-notes.md`).
  - **BullMQ version drift:** `npm install` resolved `bullmq@^6.9.0` alongside `@nestjs/bullmq@^12.1.0` (which lists `^6.0.0` in `peerDependencies` and uses `6.9.0` in `devDependencies`), whereas `library-refs.md` lists `bullmq ^5.x`. Kept `^6.9.0`; verify v6 APIs via Context7 and update `library-refs.md` when implementing `SI-03.3` and `SI-03.6`.
  - **Public endpoint fallback:** `STORAGE_PUBLIC_ENDPOINT` is optional in `env.validation.ts` and falls back to `STORAGE_INTERNAL_ENDPOINT` inside `storage.config.ts` (matching the spec's effective behavior and covered by `env.validation.integration-spec.ts`).

### SI-03.2 — Implement StorageModule with Dual-Endpoint S3/MinIO Client
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-03.3 — Implement QueueModule and Video Processing Queue Contract
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-03.4 — Create Video Entity, Status Enum, Short Code Utility, and TypeORM Migration
- **Status:** pending
- **Tests:** pending
- **Observations:** none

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
