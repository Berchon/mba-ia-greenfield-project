---
scope_type: phase
related_phases: [3]
status: decided
date: 2026-12-19
scope_description: "Backend architecture and infrastructure decisions for Phase 03 (Video Upload and Processing): message queue, S3-compatible object storage client and bucket layout, 10GB resumable multipart upload protocol, isolated video worker, FFmpeg/ffprobe processing, video status lifecycle, unique short URL identifiers, and HTTP Range streaming/download delivery."
---

# Technical Decisions — Phase 03: Video Upload and Processing

_Subprojects in scope:_

- `nestjs-project/` — primary subproject in scope. Owns the new `videos` module, object storage integration, message queue producer, streaming/download endpoints, `videos` entity/migration (linked to `channels`), the isolated video processing worker, and the updated Docker Compose stack (`nestjs-project/compose.yaml`) adding object storage, queue, and worker services.
- `next-frontend/` — **no open decision in this document.** Per `INSTRUCTIONS.md`, Phase 03 is a backend-only delivery; video upload/watch UI screens are explicitly out of scope for this phase (deferred to Phases 04–05). `Cross-layer` TDs below (TD-04, TD-07, TD-09) define stable runtime API contracts ready for future frontend consumption without modifying `next-frontend/` in Phase 03.

> Cross-doc anchors (already decided — do NOT reopen):
> - **Configuration & TypeORM CLI (`phase-01-configuracao-base/TD-01..TD-04`):** `@nestjs/config`, Joi env validation (`src/config/env.validation.ts`), domain-namespaced `registerAs()` configs, and shared `data-source.ts` migrations (`synchronize: false`).
> - **Auth, Validation, Errors & Channels (`phase-02-auth/TD-02`, `TD-06`, `TD-07`, `TD-08`):** Global custom `JwtAuthGuard` with `@Public()` opt-out for anonymous endpoints, `class-validator` + `class-transformer` DTOs, `{ statusCode, error, message }` `DomainException` filter, `@nestjs/throttler`, and 1:1 `User ↔ Channel` ownership (`channels` table with UUID PKs).
> - **OpenAPI Contract (`openapi-docs-nestjs/TD-01..TD-03`):** `@nestjs/swagger` with CLI plugin (`classValidatorShim: true`), explicit operation/response/error decorators, and exported `nestjs-project/openapi.json`.
> - **Fixed Architecture Constraints (`docs/diagrams/software-arch.mermaid`, `INSTRUCTIONS.md`):** S3-compatible object storage (MinIO in local Docker Compose, AWS S3 or compatible in production) is fixed; Docker container-to-container networking must always use Compose service names (never `localhost` or `127.0.0.1`).

---

## TD-01: Message Queue Technology & NestJS Integration

**Scope:** Backend

**Capability:** Serviço de processamento em segundo plano (filas)

**Context:** Both `docs/project-plan.md` and `docs/diagrams/software-arch.mermaid` leave the Message Queue technology explicitly open (`TBD`), and `INSTRUCTIONS.md` requires a real queue service running in `nestjs-project/compose.yaml` (ruling out PostgreSQL-only queues such as `pg-boss` that omit a dedicated queue container). After a video upload completes, the API must enqueue a background job consumed by an isolated video worker with reliable retries, backoff, and failure isolation. The installed backend runs NestJS 11 (`@nestjs/core ^11.0.1`) on Node 25.

**Options:**

### Option A: BullMQ + Redis (`@nestjs/bullmq` v12.x + `bullmq` + Redis container)
- Redis-backed distributed job queue integrated via NestJS's official `@nestjs/bullmq` package (`BullModule.forRootAsync`, `BullModule.registerQueue`, and `@Processor` / `WorkerHost` classes). Provides native job states, exponential/fixed retry backoff, `UnrecoverableError` to short-circuit permanent failures, concurrency control, and stalled-job recovery.
- **Pros:** Official NestJS-maintained package (`@nestjs/bullmq` v12.x supports NestJS 11). Lightweight Redis container in `compose.yaml` (~30MB RAM) with trivial healthcheck (`redis-cli ping`). Job-centric primitives (retries, backoff, `UnrecoverableError`, job progress, deduplication via `jobId`) fit media processing naturally without custom topology code.
- **Cons:** Adds Redis as a stateful infrastructure service (requires AOF/RDB persistence config to survive restarts). Less suited than AMQP brokers for complex multi-service pub/sub routing topologies if those emerge later.

### Option B: RabbitMQ (`@golevelup/nestjs-rabbitmq` v9.x + `amqplib` + RabbitMQ container)
- AMQP 0-9-1 message broker with durable exchanges, routing keys, dead-letter exchanges (DLX), and manual message acknowledgments. Integrated into NestJS via the community `@golevelup/nestjs-rabbitmq` package (v9.1+ supports NestJS 11) or NestJS microservices transport.
- **Pros:** Industry-standard durable broker with strong delivery guarantees, built-in management UI, and flexible pub/sub routing across heterogeneous languages/services.
- **Cons:** Significantly heavier container footprint (Erlang VM, ~150–300MB RAM and slower startup in Docker Compose/CI). Relies on a community NestJS wrapper rather than an official package for full AMQP features. Exponential retry backoff and delayed redelivery require manual DLX + TTL queue plumbing or extra plugins.

**Recommendation:** **Option A (BullMQ + Redis)** — Provides official NestJS 11 integration (`@nestjs/bullmq` v12.x), built-in job retry/backoff/`UnrecoverableError` semantics tailored to FFmpeg video processing, and a lightweight dedicated Redis container in `compose.yaml` matching `software-arch.mermaid` without RabbitMQ's operational weight.

**Decision:** Option A (BullMQ + Redis)
**Libraries:** `@nestjs/bullmq`, `bullmq`

---

## TD-02: Object Storage Client Library & Dual-Endpoint Configuration

**Scope:** Backend

**Capability:** Serviço de armazenamento de arquivos (vídeos e thumbnails)

**Context:** S3-compatible object storage (MinIO in local Docker Compose, AWS S3 or S3-compatible storage in production) is fixed by the project architecture. Both the NestJS API (multipart upload orchestration, streaming/download reads) and the video worker (reading source videos, writing generated thumbnails) need a consistent client abstraction. Additionally, S3 Signature V4 signs the `Host` header: inside Docker Compose, server-to-storage calls must use the Compose service name (e.g., `http://minio:9000`), whereas presigned URLs consumed by external clients (browsers/host tools) must be signed against the externally reachable endpoint (e.g., `http://localhost:9000`) when different.

**Options:**

### Option A: AWS SDK for JavaScript v3 (`@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner`) in a Custom `StorageModule`
- Uses the modular AWS SDK v3 `S3Client` configured with `endpoint` and `forcePathStyle: true` (for MinIO/S3-compatible servers) inside a dedicated NestJS `StorageModule` backed by `registerAs('storage', ...)`. Supports an internal `S3Client` (Compose service endpoint) for server-side I/O and an optional public-signing `S3Client` (falling back to internal when `STORAGE_PUBLIC_ENDPOINT` is unset) strictly for client-facing presigned URLs.
- **Pros:** Official, modular, first-class TypeScript SDK with direct support for all S3 multipart commands (`CreateMultipartUploadCommand`, `UploadPartCommand`, `CompleteMultipartUploadCommand`, `AbortMultipartUploadCommand`, `ListPartsCommand`) and `GetObjectCommand` byte ranges. Works identically with MinIO locally and AWS S3 / Cloudflare R2 / SeaweedFS in production (important given MinIO's October 2025 shift away from publishing new free Docker Hub/Quay `latest` tags, requiring pinned release tags or S3-compatible drop-ins).
- **Cons:** Slightly more verbose command-object syntax than wrapper SDKs. Requires a small custom `StorageService` wrapper (~80–120 lines) to encapsulate dual-endpoint signing and bucket operations.

### Option B: Official MinIO JavaScript SDK (`minio`)
- Uses the `minio` npm client directly for bucket operations, object streaming, and presigned URL generation.
- **Pros:** Concise helper methods for common MinIO operations (`makeBucket`, `presignedPutObject`, `getPartialObject`).
- **Cons:** Vendor-specific API (less portable to AWS S3 IAM roles/STS or non-MinIO S3 clouds without code changes). Lower-level multipart upload presigned-part ergonomics compared to AWS SDK v3's typed commands. Tighter coupling to MinIO's ecosystem despite its upstream community distribution freeze.

### Option C: Community NestJS S3/MinIO Wrapper Package (`nestjs-s3` / `nestjs-minio`)
- Installs a third-party NestJS wrapper module around `@aws-sdk/client-s3` or `minio`.
- **Pros:** Provides prebuilt `forRootAsync` module boilerplate out of the box.
- **Cons:** Small community maintenance footprint and frequent peer-dependency lag on NestJS 11. Does not cleanly handle the dual-client (internal vs public signing endpoint) pattern needed for Docker Compose presigned URLs without workarounds.

**Recommendation:** **Option A (`@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner` inside a custom `StorageModule`)** — Guarantees full S3 API portability across MinIO (pinned release image in Compose) and production S3/R2, integrates cleanly with Phase 01's `registerAs()` config pattern, and cleanly handles internal-vs-public SigV4 endpoint signing in Docker without third-party NestJS wrapper risk.

**Decision:** Option A (AWS SDK v3 in custom StorageModule)
**Libraries:** `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`

---

## TD-03: Object Storage Bucket & Key Organization

**Scope:** Backend

**Capability:** Serviço de armazenamento de arquivos (vídeos e thumbnails)

**Context:** Phase 03 stores two distinct asset types: raw uploaded videos (up to 10GB each, private/access-controlled, prone to orphaned multipart fragments if uploads are abandoned) and auto-generated thumbnails (small JPEG/WebP images, read-heavy in future channel/home listings). `docs/project-plan.md` §4 specifically notes that large videos consume significant storage and advises planning storage structure and cost control from the start. Depends on TD-02.

**Options:**

### Option A: Dedicated Buckets per Asset Class (`videos` & `thumbnails`) with Channel/Video Key Prefixes
- Provisions two buckets via Compose storage initialization: a private videos bucket (e.g., `streamtube-videos`, key format `<channelId>/<videoId>/source.<ext>`) and a thumbnails bucket (e.g., `streamtube-thumbnails`, key format `<channelId>/<videoId>/thumbnail.jpg`). Attaches an S3 lifecycle rule on the videos bucket to automatically abort incomplete multipart uploads after 24 hours.
- **Pros:** Cleanly isolates access policies, CORS rules, and future CDN origins between heavy private video files and lightweight public/semi-public thumbnails (Phases 04–07). Channel-scoped keys prevent filename collisions and simplify cleanup/auditing. Automatic incomplete-multipart expiration prevents abandoned 10GB uploads from leaking storage silently.
- **Cons:** Requires configuring two bucket env vars (`STORAGE_VIDEOS_BUCKET`, `STORAGE_THUMBNAILS_BUCKET`) and ensuring both buckets exist on startup/bootstrap.

### Option B: Single Shared Bucket (`streamtube`) with Logical Prefixes
- Uses one bucket for all assets with top-level prefixes `videos/<channelId>/<videoId>/...` and `thumbnails/<channelId>/<videoId>/...`.
- **Pros:** Single bucket to provision and one `STORAGE_BUCKET` env variable. Simpler local MinIO initialization.
- **Cons:** Bucket-level policies, CORS configurations, and CDN distributions apply globally to both raw videos and thumbnails unless granular prefix-scoped IAM/lifecycle policies are maintained. Harder to enforce strict private-by-default isolation on raw videos while exposing thumbnails directly via CDN later.

### Option C: Single Shared Bucket with Flat Object Keys (`<videoId>.mp4`, `<videoId>.jpg`)
- Stores every file at the root of one bucket keyed directly by `videoId` and extension.
- **Pros:** Minimal key construction logic.
- **Cons:** Mixes raw videos, generated thumbnails, and future Phase 04 custom thumbnails in a flat namespace; prevents prefix-based lifecycle/IAM rules and complicates channel-level asset cleanup.

**Recommendation:** **Option A (Dedicated `videos` and `thumbnails` buckets with `<channelId>/<videoId>/...` keys and a 24h abort-incomplete-multipart lifecycle rule)** — Separates access/CORS/CDN boundaries cleanly between 10GB private videos and thumbnails while directly addressing `docs/project-plan.md`'s storage growth warning via automatic orphaned-part cleanup; provisioning two buckets in a Compose init service adds negligible overhead.

**Decision:** Option A (Dedicated videos & thumbnails buckets with `<channelId>/<videoId>/...` keys + 24h abort-incomplete-multipart lifecycle rule)

---

## TD-04: Large Video Upload Strategy (Up to 10GB, Non-Blocking & Resumable)

**Scope:** Cross-layer

**Capability:** Transversal — covers: "Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance", "Pré-cadastro automático do vídeo como rascunho ao iniciar o upload"

**Context:** Phase 03 requires uploading videos up to 10GB without blocking or degrading the NestJS API, supporting resumability if a connection drops (`docs/project-plan.md` §4), and automatically pre-registering the video record as a draft when the upload starts. Two approaches are ruled out upfront by hard constraints: routing 10GB uploads synchronously through the NestJS API (explicit automatic disqualification in `INSTRUCTIONS.md`) and using a single presigned `PUT` URL (both AWS S3 and MinIO enforce a hard 5GB single-PUT ceiling and offer no chunk-level resumability). This is a `Cross-layer` contract because the upload handshake defines the exact request/response sequence between clients (future `next-frontend/` or API consumers), the NestJS API, and Object Storage. Depends on TD-02 and TD-03.

**Options:**

### Option A: S3 Multipart Upload via Presigned Part URLs (Direct Client → Object Storage)
- Four-step API-orchestrated direct upload: (1) `POST /videos/uploads/init` validates metadata (title, filename, MIME type, file size ≤ 10GB), creates the `Video` row immediately with status `DRAFT`, initiates S3 `CreateMultipartUploadCommand`, and returns `videoId`, `shortCode`, `uploadId`, part size (e.g., 10MB–100MB), and presigned `UploadPartCommand` URLs (with a dedicated part-signing endpoint for on-demand batch signing of part numbers on very large files); (2) the client uploads chunks directly to MinIO/S3 in parallel and can query uploaded parts (`ListPartsCommand` via API) to resume from the last completed chunk after network loss; (3) `POST /videos/:id/uploads/complete` submits `{ parts: [{ partNumber, etag }] }`, calls `CompleteMultipartUploadCommand`, transitions the video to `PROCESSING`, and enqueues the background job; (4) `POST /videos/:id/uploads/abort` cancels the upload via `AbortMultipartUploadCommand`.
- **Pros:** Supports up to 10,000 parts (S3 ceiling: 5TB, easily covering 10GB with 5MB–100MB parts). Zero video payload bytes touch the NestJS API process (non-blocking by construction). Native chunk-level resumability and parallel uploads without adding any extra upload-proxy container. Naturally couples upload initialization with `DRAFT` pre-registration and completion with queue publication.
- **Cons:** Multi-step client handshake (init → sign/upload parts → complete/abort) is more involved than a single-protocol client library. Requires CORS configuration on MinIO/S3 exposing the `ETag` response header for browser clients in future phases, plus dual-endpoint signing in Docker (TD-02).

### Option B: Standalone `tusd` Resumable Upload Service (`tus` Protocol + S3 Store + NestJS Webhooks)
- Runs the standalone Go `tusd` server as an additional container in `nestjs-project/compose.yaml` configured with its S3 storage backend (`-s3-bucket`) and HTTP hooks (`pre-create`, `post-finish`) calling back into NestJS. Clients upload directly to `tusd` using the standard `tus` protocol (`tus-js-client`), keeping NestJS completely out of the data path.
- **Pros:** Mature standardized resumable-upload protocol with built-in offset tracking, checksum verification, and first-class browser client libraries (`tus-js-client`) that hide multipart ETag assembly from the client. Keeps 10GB traffic completely off the NestJS Node process.
- **Cons:** Introduces an extra infrastructure service (`tusd`) beyond the architecture diagram's containers, adds an extra network hop (`client → tusd → MinIO`), and requires webhook authentication/synchronization between `tusd` and NestJS to verify JWTs, pre-register the `DRAFT` video row on `pre-create`, and trigger queue processing on `post-finish`.

**Recommendation:** **Option A (S3 Multipart Upload via Presigned Part URLs)** — Handles 10GB+ files with chunk-level resumability and parallel uploads directly against S3/MinIO, keeps 100% of upload bytes off the NestJS API, and integrates directly with `DRAFT` pre-registration and completion-triggered job enqueuing without adding an extra `tusd` container and webhook bridge.

**Decision:** Option A (S3 Multipart Upload via Presigned Part URLs)

---

## TD-05: Video Processing Worker Architecture & Deployment

**Scope:** Backend

**Capability:** Transversal — covers: "Serviço de processamento em segundo plano (filas)", "Processamento automático do vídeo após upload (extração de duração e metadados)", "Geração automática de thumbnail a partir de um frame do vídeo"

**Context:** `docs/diagrams/software-arch.mermaid` defines a dedicated `Video Worker (FFmpeg)` container that consumes jobs from the queue, reads/saves objects in Object Storage, and updates PostgreSQL, and `INSTRUCTIONS.md` requires this worker to run as a separate real service in `nestjs-project/compose.yaml` (ruling out an in-process queue consumer inside `nestjs-api`). The architectural decision is how to structure and build this isolated worker service relative to `nestjs-project/`. Depends on TD-01.

**Options:**

### Option A: NestJS Standalone Application Entrypoint in `nestjs-project/` (`src/worker.ts` + `WorkerModule`, Dedicated `video-worker` Compose Service)
- Adds a dedicated bootstrap entrypoint (`src/worker.ts`) using `NestFactory.createApplicationContext(WorkerModule)` (no HTTP server/port) running inside a separate `video-worker` container in `nestjs-project/compose.yaml` built with a worker Dockerfile (Node + `ffmpeg`). Reuses `Video` TypeORM entity, `StorageModule`, `ConfigModule`, and queue contracts directly from `nestjs-project/src/`.
- **Pros:** True OS-process and Docker-container isolation from `nestjs-api` (FFmpeg CPU/memory load never blocks API requests, and workers scale horizontally independently). Single source of truth for TypeORM entities, migrations, env schema, storage service, and queue payloads — zero schema drift. Single `npm test` / `tsc` / `lint` pipeline satisfies Definition of Done cleanly.
- **Cons:** Worker image installs the backend `node_modules` dependencies even though it does not serve HTTP routes (minor image-size overhead). Careful module boundaries are needed so `AppModule` registers only the queue producer while `WorkerModule` registers the queue processor (`@Processor`).

### Option B: Separate Subproject Directory (`video-worker/` with Independent `package.json` & Build)
- Creates a standalone Node/TypeScript project in a sibling `video-worker/` folder with its own `package.json`, `Dockerfile`, DB client, and S3 client, deployed as the `video-worker` service in `compose.yaml`.
- **Pros:** Minimal runtime dependency tree in the worker image and strict physical codebase separation from the API.
- **Cons:** Duplicates TypeORM entity definitions (or forces raw SQL queries that can drift from migrations), duplicates S3/queue configuration and job payload types (the repo has no `packages/` workspace), and splits test/lint/type-check workflows across two projects.

**Recommendation:** **Option A (NestJS Standalone Application via `NestFactory.createApplicationContext` in a dedicated `video-worker` Compose service)** — Achieves full process and container isolation (satisfying `software-arch.mermaid` and `INSTRUCTIONS.md`) while keeping one single source of truth for entities, storage, and queue contracts inside `nestjs-project/`.

**Decision:** Option A (NestJS Standalone Application in `nestjs-project/` as dedicated `video-worker` Compose service)

---

## TD-06: Video Metadata Extraction & Thumbnail Generation Strategy (FFmpeg/ffprobe)

**Scope:** Backend

**Capability:** Transversal — covers: "Processamento automático do vídeo após upload (extração de duração e metadados)", "Geração automática de thumbnail a partir de um frame do vídeo"

**Context:** Upon upload completion, the worker must extract video duration and technical metadata (width, height, video/audio codecs, bitrate, container format, file size) and generate a thumbnail from a video frame — safely for files up to 10GB without exhausting container RAM or local `/tmp` disk. Note that the legacy `fluent-ffmpeg` npm wrapper was officially archived and deprecated on May 22, 2025 (read-only repository, no further maintenance), so it is excluded upfront in favor of direct `node:child_process` (`execFile`) invocation. This decision settles how the `ffmpeg`/`ffprobe` binaries are provisioned and how the worker reads large video files from Object Storage. Depends on TD-02 and TD-05.

**Options:**

### Option A: System `ffmpeg`/`ffprobe` in Worker Container via `execFile` on Internal Presigned S3 GET URLs (HTTP Range-Seeking)
- Installs OS-packaged `ffmpeg` (which includes `ffprobe`) via `apt-get` in the worker Dockerfile. Node executes `ffprobe -v quiet -print_format json -show_format -show_streams <internalPresignedUrl>` and `ffmpeg -ss <seekSec> -i <internalPresignedUrl> -vframes 1 -q:v 2 -f image2pipe -vcodec mjpeg pipe:1` via `execFile` (no shell, strict timeouts and buffer limits). Passing an internal short-lived presigned MinIO/S3 URL lets `ffprobe`/`ffmpeg` seek via HTTP Range requests without downloading 10GB to disk (seeking to e.g. `min(duration * 0.1, 5)` seconds, clamping to `0` for very short clips, and uploading the JPEG buffer directly to the thumbnails bucket).
- **Pros:** Zero external FFmpeg wrapper dependencies (`execFile` is built into Node.js, shell-injection-safe, and fully typed). HTTP Range-seeking processes 10GB MP4/WebM/MOV files by fetching only container headers and the target keyframe (megabytes instead of 10GB of ephemeral disk/network I/O). Streams thumbnail output directly in memory without temp file cleanup hazards.
- **Cons:** Requires writing a thin typed wrapper (~60–100 lines) around `execFile` and JSON parsing of `ffprobe` output. Non-fast-start MP4s with trailing `moov` atoms issue an extra HTTP range read at the end of the file (supported natively by MinIO/S3, though slightly slower than fast-start files).

### Option B: System `ffmpeg`/`ffprobe` in Worker Container via `execFile` Against a Streamed Local `/tmp` File
- Installs OS-packaged `ffmpeg`/`ffprobe` in the worker Dockerfile, streams the object from MinIO/S3 to a temporary file in `/tmp`, runs `ffprobe` and `ffmpeg` locally against disk, uploads the thumbnail, and removes the temp file in a `finally` block.
- **Pros:** Works identically across every exotic container format regardless of HTTP Range behavior or trailing metadata atoms, with zero extra HTTP round-trips during probing/seeking. Directly reusable if future phases add full-file multi-pass transcoding.
- **Cons:** Requires >10GB of ephemeral container disk space per concurrent job for maximum-size uploads and incurs minutes of unnecessary full-file download I/O just to inspect headers and extract one frame, plus temp-file leak risk on abrupt container kills (`SIGKILL`).

### Option C: Bundled npm Binaries (`ffmpeg-static` + `ffprobe-static`) via `execFile`
- Installs prebuilt static binaries inside `node_modules` instead of OS packages in the worker Dockerfile, then invokes them via `execFile` (against either presigned URLs or temp files).
- **Pros:** Works outside Docker without installing `ffmpeg` globally on the host OS.
- **Cons:** Bloats `node_modules` (~100MB+) and breaks easily when host and Linux container architectures/OS differ over the `.:/home/node/app` bind mount in `compose.yaml`. Unnecessary when `video-worker` already runs in a dedicated Linux Docker container where `apt-get install -y ffmpeg` provides native, arch-matched binaries.

**Recommendation:** **Option A (System `ffmpeg`/`ffprobe` in the worker container invoked via `node:child_process` `execFile` using internal presigned S3 GET URLs)** — Avoids 10GB ephemeral disk exhaustion and redundant full-file downloads via HTTP Range-seeking, prevents bind-mount binary mismatches, avoids shell injection, and safely parses structured `ffprobe` JSON with explicit process timeouts.

**Decision:** Option A (System `ffmpeg`/`ffprobe` via `execFile` on internal presigned S3 GET URLs)

---

## TD-07: Video Status Lifecycle & Processing Failure Handling

**Scope:** Cross-layer

**Capability:** Transversal — covers: "Pré-cadastro automático do vídeo como rascunho ao iniciar o upload", "Processamento automático do vídeo após upload (extração de duração e metadados)"

**Context:** `INSTRUCTIONS.md` explicitly requires defining the video status lifecycle and what happens when background processing fails. Videos are pre-registered as drafts when upload starts, processed asynchronously after upload finishes, and later extended in Phase 04 with publication visibility (`public`/`unlisted`) and draft-to-publish transitions. This is `Cross-layer` because status values and failure metadata are part of the public API contract returned to clients and future frontend polling/management screens. Depends on TD-01 and TD-04.

**Options:**

### Option A: 4-State Lifecycle (`DRAFT` → `PROCESSING` → `READY` | `FAILED`) with Retry Classification & Persisted `processing_error`
- Upload init creates the video row in `DRAFT`. Upload completion atomically validates and transitions `DRAFT → PROCESSING` (ensuring idempotency against duplicate `/complete` calls) before enqueuing the BullMQ job. Transient worker faults (storage/network/DB timeouts) are retried automatically by BullMQ (e.g., 3 attempts with exponential backoff); permanent media faults (corrupt file, unsupported container, no video stream) throw BullMQ `UnrecoverableError` to skip retries. Upon exhausted retries or unrecoverable error, the worker transitions the video to `FAILED` and records a concise `processing_error` string; owners can inspect the failure and retry processing or abort/re-upload. Phase 04 later introduces an orthogonal publication/visibility field (`public`/`unlisted`) without mutating Phase 03's processing state machine.
- **Pros:** Matches `docs/project-plan.md` (draft on upload init) and `INSTRUCTIONS.md` (`rascunho → processando → pronto/erro`) verbatim. Prevents duplicate job dispatch via strict state-transition guards. Distinguishes transient infrastructure retries from permanent corrupt-media failures, and keeps processing readiness cleanly decoupled from Phase 04's publication visibility.
- **Cons:** Requires an explicit `processing_error` nullable column and careful state-transition checks in both API and worker (`FAILED → PROCESSING` if owner retries).

### Option B: 4-State Upload-Explicit Lifecycle (`UPLOADING` → `PROCESSING` → `DRAFT` | `FAILED`)
- Uses `UPLOADING` while chunks are still in flight, transitions to `PROCESSING` on completion, and marks successfully processed videos as `DRAFT` (signaling "processed, awaiting Phase 04 publication").
- **Pros:** Explicitly separates "upload still incomplete" from "processed and ready to edit/publish."
- **Cons:** Contradicts the literal capability wording in `docs/project-plan.md` ("Pré-cadastro automático do vídeo como rascunho ao iniciar o upload") and `INSTRUCTIONS.md`'s example (`rascunho → processando → pronto/erro`). Makes `DRAFT` ambiguous for Phase 03 playback readiness unless another flag is added.

### Option C: 3-State Minimal Lifecycle (`DRAFT` → `READY` | `FAILED`) Without `PROCESSING`
- Keeps videos in `DRAFT` during both upload and background processing, flipping directly to `READY` or `FAILED` once the worker finishes.
- **Pros:** One fewer enum value and one fewer DB write on upload completion.
- **Cons:** Clients cannot tell whether a `DRAFT` video is still uploading, abandoned, or actively being processed by the worker. Eliminates the DB state guard that prevents duplicate `/complete` requests from enqueuing duplicate FFmpeg jobs.

**Recommendation:** **Option A (`DRAFT` → `PROCESSING` → `READY` | `FAILED` with BullMQ exponential backoff for transient errors, `UnrecoverableError` for permanent media errors, and persisted `processing_error`)** — Aligns 1:1 with `docs/project-plan.md` and `INSTRUCTIONS.md`, enforces idempotent completion transitions, avoids wasting worker CPU on corrupt files, and leaves Phase 04 publication visibility cleanly orthogonal.

**Decision:** Option A (4-state lifecycle `DRAFT` -> `PROCESSING` -> `READY` | `FAILED` with retry classification & persisted `processing_error`)

---

## TD-08: Unique Short Video URL Identifier Strategy

**Scope:** Backend

**Capability:** URL única por vídeo, sem conflito com outros vídeos

**Context:** `docs/project-plan.md` §4 specifies that every video must have a **short, unique URL that never conflicts with another video**. Existing tables (`users`, `channels`) use 36-character UUIDv4 primary keys (`@PrimaryGeneratedColumn('uuid')`), which are too verbose for compact shareable links and are therefore kept strictly for internal FKs/joins rather than exposed as the public video URL segment. Additionally, `nestjs-project` compiles to CommonJS (`"module": "nodenext"` without `"type": "module"` in `package.json`), making ESM-only npm packages inconvenient with NestJS/Jest.

**Options:**

### Option A: Dedicated 11-Character Base64URL Short Code via Node Built-in `node:crypto` + PostgreSQL `UNIQUE` Constraint & Collision Retry
- Keeps the internal UUID primary key (`id`) for FKs/joins and adds a dedicated `short_code` column (`VARCHAR(16)`, `UNIQUE` index) generated via `crypto.randomBytes(9).toString('base64url').slice(0, 11)` (64-char URL-safe alphabet `[A-Za-z0-9_-]`, 66 bits of entropy — YouTube-style ID). Persistence wraps insert with a bounded retry loop on PostgreSQL unique-violation error `23505`.
- **Pros:** Compact, shareable 11-char URLs (e.g., `/videos/dQw4w9WgXcQ/stream`). Non-enumerable (hides upload volume and prevents sequential scraping). Zero external dependencies — completely avoids `nanoid` v5 ESM/CommonJS friction in NestJS 11 + Jest 30. PostgreSQL `UNIQUE` constraint guarantees zero conflicts under concurrency.
- **Cons:** Adds one indexed column alongside `id`, and requires a small helper + `23505` retry utility (similar in simplicity to `channels/nickname.util.ts`).

### Option B: `nanoid` Package (`nanoid@5` via Dynamic `import()` or Legacy `nanoid@3` CJS) + PostgreSQL `UNIQUE` Constraint
- Uses the `nanoid` library to generate 11-character URL-safe IDs, backed by the same PostgreSQL `UNIQUE` constraint.
- **Pros:** Widely recognized library with configurable custom alphabets (e.g., excluding visually ambiguous characters).
- **Cons:** `nanoid` v5 is ESM-only and throws `ERR_REQUIRE_ESM` under CommonJS builds unless wrapped in async dynamic `import()`, complicating synchronous helpers and Jest unit tests. Pinning `nanoid@3` locks onto a legacy major version to replace ~8 lines of built-in `node:crypto` code.

### Option C: PostgreSQL Sequence + Reversible Obfuscation (`sqids`)
- Maintains a `BIGSERIAL` sequence column and encodes integers into short strings with `sqids` (formerly Hashids).
- **Pros:** Mathematically collision-free without retry loops; starts with very short IDs.
- **Cons:** Adds a second numeric sequence alongside UUID PKs plus an external dependency; ID length grows over time, and the mapping is reversible/enumerable if the alphabet is discovered.

**Recommendation:** **Option A (Dedicated 11-char Base64URL `short_code` via built-in `node:crypto` + PostgreSQL `UNIQUE` constraint and collision retry)** — Delivers YouTube-style compact, non-enumerable URLs with 66 bits of entropy, DB-enforced conflict safety, and zero extra dependencies or ESM/CJS compatibility risk in NestJS 11 + Jest 30.

**Decision:** Option A (Dedicated 11-char Base64URL `short_code` via `node:crypto` + PostgreSQL `UNIQUE` constraint & collision retry)

---

## TD-09: Video Streaming Playback & Download Delivery Strategy

**Scope:** Cross-layer

**Capability:** Transversal — covers: "Reprodução via streaming (sem necessidade de download completo)", "Download do vídeo pelo usuário"

**Context:** Phase 03 must support progressive video playback without requiring a full download (e.g., HTTP Range / `206 Partial Content`) as well as direct video download by users. `docs/diagrams/software-arch.mermaid` depicts clients streaming from Object Storage, whereas `INSTRUCTIONS.md` emphasizes Range/`206 Partial Content` streaming, anonymous watch access, and full backend E2E verification via `supertest` against Docker Compose services. This is `Cross-layer` because the delivery mechanism defines the HTTP contract consumed by HTML5 `<video>` elements and download actions in Phase 05. Depends on TD-02 and TD-08.

**Options:**

### Option A: API-Proxied HTTP Byte-Range Streaming (`206 Partial Content` via S3 `GetObjectCommand`) & API-Proxied Download (`Content-Disposition: attachment`)
- `GET /videos/:shortCode/stream` (`@Public()` for `READY` videos; owner-only otherwise) parses the HTTP `Range` header, requests only the bounded byte window (e.g., capped chunk size on open-ended `bytes=0-` requests) from MinIO/S3 via `GetObjectCommand({ Bucket, Key, Range })`, and pipes the resulting Node `Readable` stream directly to the response (`206 Partial Content`, `Accept-Ranges: bytes`, `Content-Range`, `Content-Length`, `Content-Type`) without buffering the file in memory. `GET /videos/:shortCode/download` streams with `Content-Disposition: attachment; filename="<sanitized>.<ext>"`.
- **Pros:** True `206 Partial Content` seeking and instant playback start with constant bounded RAM (non-blocking chunked piping). Keeps playback and download read access strictly gated behind API authorization on every request (immediate revocation on delete/unpublish/draft without waiting for a signed URL TTL). Centralizes readiness guards and future Phase 05 view counting on one stable URL, and allows deterministic single-origin `supertest` E2E verification of `206`, `416 Range Not Satisfiable`, and `Content-Disposition` headers directly against NestJS.
- **Cons:** Video egress bytes pass through the NestJS API Node process; at high production concurrency, offloading media egress to a CDN or presigned URLs (Option B) becomes preferable.

### Option B: Short-Lived Presigned S3/MinIO GET URLs (`302 Redirect` or JSON URL Response)
- API verifies readiness and authorization, then issues (or `302`-redirects to) a short-lived presigned `GetObjectCommand` URL (with `ResponseContentDisposition: attachment` on the download route), reusing the dual-endpoint presigner already configured for direct multipart uploads (TD-02/TD-04). S3/MinIO natively handles HTTP `Range` (`206 Partial Content`) directly between client and storage.
- **Pros:** Zero media egress bandwidth through the NestJS API; aligns literally with the `Frontend → Object Storage (Streams)` arrow in `docs/diagrams/software-arch.mermaid` and scales naturally to AWS S3 + CloudFront.
- **Cons:** Once signed, a presigned GET URL remains accessible until TTL expiry even if the video is deleted or its visibility changes. Playback/download tracking only observes URL issuance rather than actual delivery, and `supertest` E2E tests against NestJS only observe the `302`/JSON response unless tests issue a second external HTTP request directly to MinIO.

### Option C: Adaptive Bitrate Streaming (HLS / DASH Transcoding in Worker)
- Worker transcodes uploaded videos into multi-bitrate HLS playlists (`.m3u8`) and media segments (`.ts`/`.fmp4`) stored in Object Storage.
- **Pros:** Adaptive quality switching for varying client bandwidth and CDN-friendly segmented caching.
- **Cons:** Transcoding a 10GB video consumes substantial CPU/time and 2x–4x storage space, requires `hls.js` on non-Safari browsers, and goes beyond Phase 03's defined scope in `docs/project-plan.md` (which specifies metadata/thumbnail extraction and progressive streaming without full download, not multi-bitrate transcoding).

**Recommendation:** **Option A (API-Proxied HTTP Byte-Range Streaming via S3 `GetObjectCommand` + Readable stream pipe, and API-Proxied Download with `Content-Disposition: attachment`)** — Delivers reliable, memory-bounded `206 Partial Content` streaming and download with per-request readiness/authorization enforcement (no unrevocable read URLs), clean Phase 05 view-counting hooks, and direct single-origin `supertest` E2E testability; migrating to Option B (presigned storage/CDN redirect) later requires no URL contract change for clients. *(Trade-off note: Option B is an equally strong alternative if zero API media egress and literal `client → storage` streaming from `software-arch.mermaid` are prioritized over per-request API read gating.)*

**Decision:** Option A (API-proxied HTTP Byte-Range streaming `206 Partial Content` & `Content-Disposition: attachment` download)

---

## Decisions Summary

| ID | Scope | Decision | Recommendation | Choice |
|----|-------|----------|---------------|--------|
| TD-01 | Backend | Message Queue Technology & NestJS Integration | A (BullMQ + Redis via `@nestjs/bullmq` v12.x) | Option A (BullMQ + Redis) |
| TD-02 | Backend | Object Storage Client Library & Dual-Endpoint Configuration | A (`@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner` in `StorageModule`) | Option A (AWS SDK v3 in custom `StorageModule`) |
| TD-03 | Backend | Object Storage Bucket & Key Organization | A (Dedicated `videos` & `thumbnails` buckets + `<channelId>/<videoId>/...` + 24h abort lifecycle) | Option A (Dedicated `videos` & `thumbnails` buckets) |
| TD-04 | Cross-layer | Large Video Upload Strategy (Up to 10GB, Non-Blocking & Resumable) | A (S3 Multipart Upload via Presigned Part URLs) | Option A (S3 Multipart Upload via Presigned Part URLs) |
| TD-05 | Backend | Video Processing Worker Architecture & Deployment | A (NestJS Standalone App `src/worker.ts` in dedicated `video-worker` Compose service) | Option A (NestJS Standalone App in `video-worker` service) |
| TD-06 | Backend | Video Metadata Extraction & Thumbnail Generation Strategy (FFmpeg/ffprobe) | A (System `ffmpeg`/`ffprobe` via `node:child_process` `execFile` on internal presigned GET URLs) | Option A (System `ffmpeg`/`ffprobe` via `execFile` on presigned GET URLs) |
| TD-07 | Cross-layer | Video Status Lifecycle & Processing Failure Handling | A (4-State `DRAFT → PROCESSING → READY \| FAILED` + BullMQ retries + `UnrecoverableError` + `processing_error`) | Option A (4-State `DRAFT -> PROCESSING -> READY \| FAILED`) |
| TD-08 | Backend | Unique Short Video URL Identifier Strategy | A (11-char Base64URL `short_code` via `node:crypto` + PostgreSQL `UNIQUE` & collision retry) | Option A (11-char Base64URL `short_code` via `node:crypto`) |
| TD-09 | Cross-layer | Video Streaming Playback & Download Delivery Strategy | A (API-Proxied HTTP Range `206 Partial Content` & `Content-Disposition: attachment` via S3 streams) | Option A (API-Proxied HTTP Byte-Range `206` & attachment download) |
