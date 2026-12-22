---
subproject: backend
runner: jest+supertest
scope: phase-03-videos
si: SI-03.5
target_file: test/videos-uploads.e2e-spec.ts
---

# Video Multipart Uploads and Owner Status — Test Plan

## Application Overview

The video upload endpoints (`POST /videos/uploads/init`, `POST /videos/:id/uploads/parts`, `GET /videos/:id/uploads/parts`, `POST /videos/:id/uploads/complete`, `POST /videos/:id/uploads/abort`, and `GET /videos/:id/status`) orchestrate non-blocking S3/MinIO multipart uploads for files up to 10GB without routing video bytes through `nestjs-api`. All routes are protected by the global `JwtAuthGuard` and enforce channel ownership against the authenticated user's channel. Initiating an upload pre-registers a `DRAFT` row in `videos` with an 11-character Base64URL `short_code`; clients upload chunks directly to MinIO via presigned part URLs, can list uploaded parts to resume after network failure, and finalize completion to transition `DRAFT` → `PROCESSING` atomically and enqueue a `process-video` BullMQ job in Redis.

## Test Scenarios

### 1. POST /videos/uploads/init

**Setup:** `beforeAll` boots real `AppModule` via `Test.createTestingModule({ imports: [AppModule] }).compile()` applying `main.ts` global config (`ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true })`, `ValidationExceptionFilter`, `DomainExceptionFilter`); `beforeEach` clears PostgreSQL tables (`cleanAllTables`), MinIO test objects/uploads, and Redis `video-processing` queue, then registers/confirms/logs in test user(s) to obtain Bearer access tokens; `afterAll` closes BullMQ connections and calls `app.close()`.

#### 1.1. init-upload-success-creates-draft-video

**Covers AC:** #1
**Source:** auto
**Last sync:** 2026-12-21T23:37:07Z

**Steps:**
  1. Send `POST /videos/uploads/init` with valid Bearer token and JSON body `{ fileName: "demo.mp4", mimeType: "video/mp4", fileSize: 1048576, title: "Demo Video" }`
    - expect: HTTP status `201`
    - expect: response body contains `videoId` (UUID), `shortCode` matching `/^[A-Za-z0-9_-]{11}$/`, `status: "DRAFT"`, non-empty `uploadId`, `storageKey` matching `<channelId>/<videoId>/original.mp4`, positive integer `partSizeBytes`, and `maxParts: 10000`
  2. Query the `videos` table by `videoId`
    - expect: persisted row exists with `status = 'DRAFT'`, matching `short_code`, `storage_key`, `upload_id`, `file_size = 1048576`, `title = 'Demo Video'`, and `channel_id` equal to the authenticated user's channel
  3. Send `POST /videos/uploads/init` with valid Bearer token and `fileSize: 10737418240` (exact 10GB boundary) and omitted `title`
    - expect: HTTP status `201` with `status: "DRAFT"` and a distinct 11-character `shortCode`
    - expect: persisted `videos` row stores `file_size = 10737418240` and defaults `title` from the sanitized `fileName` stem

#### 1.2. init-upload-validation-and-auth-enforcement

**Covers AC:** #2
**Source:** auto
**Last sync:** 2026-12-21T23:37:07Z

**Steps:**
  1. Send `POST /videos/uploads/init` without an `Authorization` header
    - expect: HTTP status `401`
  2. Send `POST /videos/uploads/init` with valid Bearer token and disallowed `mimeType: "image/png"`
    - expect: HTTP status `400` with `{ statusCode: 400, error, message }` validation error envelope
  3. Send `POST /videos/uploads/init` with valid Bearer token and `fileSize: 10737418241` (1 byte over 10GB)
    - expect: HTTP status `400` with `{ statusCode: 400, error, message }` validation error envelope
  4. Query the `videos` table
    - expect: zero rows persisted for the rejected requests

### 2. POST /videos/:id/uploads/parts and GET /videos/:id/uploads/parts

**Setup:** Same `AppModule` + real PostgreSQL/MinIO/Redis bootstrap as Group 1, with an authenticated owner user (`ownerToken`) and a second authenticated non-owner user (`otherToken`).

#### 2.1. presign-part-and-direct-put-to-minio

**Covers AC:** #3
**Source:** auto
**Last sync:** 2026-12-21T23:37:07Z

**Steps:**
  1. Owner initiates a `DRAFT` video via `POST /videos/uploads/init` (`fileName: "clip.mp4"`, `mimeType: "video/mp4"`, `fileSize: 1024`)
    - expect: HTTP status `201` returning `videoId` and `uploadId`
  2. Owner sends `POST /videos/:id/uploads/parts` with `{ partNumber: 1 }`
    - expect: HTTP status `200` with `{ partNumber: 1, url, expiresIn }` where `url` is a valid HTTP presigned URL pointing to MinIO (`STORAGE_PUBLIC_ENDPOINT`) and `expiresIn` is a positive integer
  3. Client performs a direct HTTP `PUT` to `url` with a 1024-byte binary payload (bypassing `nestjs-api`)
    - expect: MinIO responds with HTTP status `200` and a non-empty `ETag` response header
  4. Owner sends `POST /videos/:id/uploads/parts` with invalid `partNumber: 0` or invalid UUID `:id`
    - expect: HTTP status `400` validation error

#### 2.2. list-uploaded-parts-for-resumability

**Covers AC:** #4
**Source:** auto
**Last sync:** 2026-12-21T23:37:07Z

**Steps:**
  1. Owner initiates a `DRAFT` video, requests presigned URL for `partNumber: 1`, and directly `PUT`s chunk bytes to MinIO capturing `etag1`
    - expect: direct MinIO `PUT` succeeds with `200` and `ETag`
  2. Owner sends `GET /videos/:id/uploads/parts` with `ownerToken`
    - expect: HTTP status `200`
    - expect: response body contains `{ videoId, uploadId, parts }` where `parts` has 1 entry matching `{ partNumber: 1, etag, size: 1024 }` (ETag normalized consistently with MinIO response)

#### 2.3. parts-endpoints-enforce-ownership-and-draft-status

**Covers AC:** #5
**Source:** auto
**Last sync:** 2026-12-21T23:37:07Z

**Steps:**
  1. Non-owner sends `POST /videos/:id/uploads/parts` with `otherToken` and `{ partNumber: 1 }` for owner's `DRAFT` video
    - expect: HTTP status `403` with `{ statusCode: 403, error: "VIDEO_ACCESS_DENIED", message }`
  2. Non-owner sends `GET /videos/:id/uploads/parts` with `otherToken` for owner's `DRAFT` video
    - expect: HTTP status `403` with `{ statusCode: 403, error: "VIDEO_ACCESS_DENIED", message }`
  3. Owner completes the upload so the video transitions to `PROCESSING`, then sends `POST /videos/:id/uploads/parts` (`{ partNumber: 2 }`) and `GET /videos/:id/uploads/parts`
    - expect: both requests return HTTP status `409` with `{ statusCode: 409, error: "INVALID_VIDEO_STATUS", message }`
  4. Owner requests `POST /videos/<unknown-uuid>/uploads/parts`
    - expect: HTTP status `404` with `{ statusCode: 404, error: "VIDEO_NOT_FOUND", message }`

### 3. POST /videos/:id/uploads/complete

**Setup:** Same `AppModule` + real PostgreSQL/MinIO/Redis bootstrap as Group 1.

#### 3.1. complete-upload-transitions-to-processing-and-enqueues-job

**Covers AC:** #6
**Source:** auto
**Last sync:** 2026-12-21T23:37:07Z

**Steps:**
  1. Owner initiates a `DRAFT` video, obtains presigned URL for `partNumber: 1`, uploads bytes directly to MinIO, and captures `etag`
    - expect: direct MinIO upload succeeds with `200`
  2. Owner sends `POST /videos/:id/uploads/complete` with `{ parts: [{ partNumber: 1, etag }] }`
    - expect: HTTP status `202` with `{ id: videoId, shortCode, status: "PROCESSING" }`
  3. Query PostgreSQL `videos` table for `videoId`
    - expect: `status = 'PROCESSING'` and `upload_id IS NULL`
  4. Inspect the BullMQ `video-processing` queue in Redis for job ID `videoId`
    - expect: job exists with `name = 'process-video'`, `id = videoId`, and `data = { videoId, channelId, storageKey, mimeType }`
  5. Owner sends `POST /videos/:id/uploads/complete` on a separate `DRAFT` video with an empty `parts: []` array
    - expect: HTTP status `400` validation error

#### 3.2. complete-upload-idempotent-replay

**Covers AC:** #7
**Source:** auto
**Last sync:** 2026-12-21T23:37:07Z

**Steps:**
  1. After a video has already completed upload and is in `PROCESSING` status, owner replays `POST /videos/:id/uploads/complete` with the same `{ parts: [{ partNumber: 1, etag }] }` payload
    - expect: HTTP status `202` with `{ id: videoId, shortCode, status: "PROCESSING" }`
    - expect: Redis `video-processing` queue still contains exactly one job for `videoId` (no duplicate job created)
  2. Update the video row in PostgreSQL to `status = 'READY'` and replay `POST /videos/:id/uploads/complete` with owner token
    - expect: HTTP status `202` with `{ id: videoId, shortCode, status: "READY" }` without throwing an error

### 4. POST /videos/:id/uploads/abort and GET /videos/:id/status

**Setup:** Same `AppModule` + real PostgreSQL/MinIO/Redis bootstrap as Group 1, with `ownerToken` and `otherToken`.

#### 4.1. abort-upload-cleans-draft-and-status-enforces-ownership

**Covers AC:** #8
**Source:** auto
**Last sync:** 2026-12-21T23:37:07Z

**Steps:**
  1. Owner initiates a `DRAFT` video via `POST /videos/uploads/init`
    - expect: HTTP status `201` returning `videoId` and `shortCode`
  2. Owner sends `GET /videos/:id/status` with `ownerToken`
    - expect: HTTP status `200` with `{ id: videoId, shortCode, title, status: "DRAFT", mimeType, fileSize, durationSeconds: null, width: null, height: null, thumbnailUrl: null, streamUrl: null, downloadUrl: null, processingError: null, createdAt, updatedAt }`
  3. Non-owner sends `GET /videos/:id/status` with `otherToken`
    - expect: HTTP status `403` with `{ statusCode: 403, error: "VIDEO_ACCESS_DENIED", message }`
  4. Owner sends `POST /videos/:id/uploads/abort` with `ownerToken`
    - expect: HTTP status `204` with empty body
  5. Query PostgreSQL `videos` table by `videoId` and verify `GET /videos/:id/status` with `ownerToken`
    - expect: row no longer exists in `videos` and `GET /videos/:id/status` returns `404` with `error: "VIDEO_NOT_FOUND"`
  6. Verify the multipart upload was aborted in MinIO (attempting `ListParts` for the aborted `uploadId` fails with `NoSuchUpload`)
    - expect: MinIO confirms the multipart upload no longer exists
