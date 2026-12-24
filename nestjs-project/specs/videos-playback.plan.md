---
subproject: backend
runner: jest+supertest
scope: phase-03-videos
si: SI-03.7
target_file: test/videos-playback.e2e-spec.ts
---

# Video Metadata, Byte-Range Streaming, Download, and Thumbnail — Test Plan

## Application Overview

The public video delivery endpoints (`GET /videos/:shortCode`, `GET /videos/:shortCode/stream`, `GET /videos/:shortCode/download`, and `GET /videos/:shortCode/thumbnail`) are decorated with `@Public()` so anonymous viewers can fetch metadata, stream playback via RFC 9110 HTTP Byte-Range requests (`206 Partial Content`), download the complete video file (`Content-Disposition: attachment`), and load the generated JPEG thumbnail (`image/jpeg`). Per `AMB-1`, all four endpoints enforce `status === 'READY'` and return `409 VIDEO_NOT_READY` for `DRAFT`, `PROCESSING`, or `FAILED` videos, and `404 VIDEO_NOT_FOUND` for unknown short codes.

## Test Scenarios

### 1. GET /videos/:shortCode

**Setup:** `beforeAll` boots real `AppModule` via `Test.createTestingModule({ imports: [AppModule] }).compile()` applying `main.ts` global config (`ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true })`, `ValidationExceptionFilter`, `DomainExceptionFilter`); `beforeEach` clears PostgreSQL tables (`cleanAllTables`) and seeds a user/channel plus deterministic test video bytes in MinIO `videos` bucket and valid JPEG thumbnail bytes in MinIO `thumbnails` bucket with a `READY` `videos` row; `afterAll` calls `app.close()`.

#### 1.1. get-ready-video-metadata-publicly

**Covers AC:** #1
**Source:** auto
**Last sync:** 2026-12-21T23:37:07Z

**Steps:**
  1. Send `GET /videos/:shortCode` without an `Authorization` header for a seeded `READY` video
    - expect: HTTP status `200`
    - expect: response body contains `id`, `shortCode`, `title`, `status: "READY"`, `mimeType: "video/mp4"`, `fileSize`, `durationSeconds`, `width`, `height`, `thumbnailUrl: "/videos/<shortCode>/thumbnail"`, `streamUrl: "/videos/<shortCode>/stream"`, `downloadUrl: "/videos/<shortCode>/download"`, and `createdAt`

### 2. GET /videos/:shortCode/stream

**Setup:** Same `AppModule` + real PostgreSQL/MinIO bootstrap as Group 1, using a deterministic binary video fixture (e.g., 4096 bytes with known byte pattern stored in the `videos` bucket).

#### 2.1. stream-partial-content-with-byte-range

**Covers AC:** #2
**Source:** auto
**Last sync:** 2026-12-21T23:37:07Z

**Steps:**
  1. Send `GET /videos/:shortCode/stream` without authentication and with header `Range: bytes=0-1023`
    - expect: HTTP status `206`
    - expect: response headers include `Accept-Ranges: bytes`, `Content-Range: bytes 0-1023/4096`, `Content-Length: 1024`, and `Content-Type: video/mp4`
    - expect: binary response body length is exactly `1024` bytes and byte-equals slice `[0..1024)` of the uploaded fixture
  2. Send `GET /videos/:shortCode/stream` with open-ended header `Range: bytes=1024-`
    - expect: HTTP status `206` with `Accept-Ranges: bytes` and `Content-Range: bytes 1024-<end>/4096` where `<end> = min(1024 + STREAM_CHUNK_BYTES - 1, 4095)`
    - expect: binary response body byte-equals slice `[1024..end+1)` of the uploaded fixture

#### 2.2. stream-full-content-without-range-header

**Covers AC:** #3
**Source:** auto
**Last sync:** 2026-12-21T23:37:07Z

**Steps:**
  1. Send `GET /videos/:shortCode/stream` without authentication and without a `Range` header
    - expect: HTTP status `200`
    - expect: response headers include `Accept-Ranges: bytes`, `Content-Length: 4096`, and `Content-Type: video/mp4`
    - expect: binary response body length is `4096` bytes and byte-equals the complete stored fixture

#### 2.3. stream-rejects-unsatisfiable-or-malformed-range

**Covers AC:** #4
**Source:** auto
**Last sync:** 2026-12-21T23:37:07Z

**Steps:**
  1. Send `GET /videos/:shortCode/stream` with out-of-bounds header `Range: bytes=5000-6000`
    - expect: HTTP status `416`
    - expect: response header includes `Content-Range: bytes */4096`
    - expect: JSON body matches `{ statusCode: 416, error: "RANGE_NOT_SATISFIABLE", message }`
  2. Send `GET /videos/:shortCode/stream` with malformed header `Range: items=0-10` and multi-range header `Range: bytes=0-10, 20-30`
    - expect: both requests return HTTP status `416` with `Content-Range: bytes */4096` and `error: "RANGE_NOT_SATISFIABLE"`

### 3. GET /videos/:shortCode/download

**Setup:** Same `AppModule` + real PostgreSQL/MinIO bootstrap as Group 1.

#### 3.1. download-ready-video-as-attachment

**Covers AC:** #5
**Source:** auto
**Last sync:** 2026-12-21T23:37:07Z

**Steps:**
  1. Send `GET /videos/:shortCode/download` without authentication for the seeded `READY` video
    - expect: HTTP status `200`
    - expect: response headers include `Content-Type: video/mp4`, `Content-Length: 4096`, and `Content-Disposition: attachment; filename="..."` containing the sanitized original filename
    - expect: binary response body byte-equals the complete stored video fixture

### 4. GET /videos/:shortCode/thumbnail

**Setup:** Same `AppModule` + real PostgreSQL/MinIO bootstrap as Group 1, with a valid JPEG fixture stored in the `thumbnails` bucket at `thumbnail_key`.

#### 4.1. get-ready-video-thumbnail-jpeg

**Covers AC:** #6
**Source:** auto
**Last sync:** 2026-12-21T23:37:07Z

**Steps:**
  1. Send `GET /videos/:shortCode/thumbnail` without authentication for the seeded `READY` video
    - expect: HTTP status `200`
    - expect: response headers include `Content-Type: image/jpeg`, `Cache-Control: public, max-age=86400`, and matching `Content-Length`
    - expect: binary response body starts with JPEG magic bytes (`FF D8 FF`) and byte-equals the stored thumbnail object
  2. Seed a `READY` video with `thumbnail_key = null` and request `GET /videos/:shortCode/thumbnail`
    - expect: HTTP status `404` with `{ statusCode: 404, error: "THUMBNAIL_NOT_FOUND", message }`

### 5. Status Gating and Unknown Short Code Handling

**Setup:** Same `AppModule` + real PostgreSQL/MinIO bootstrap as Group 1, seeding videos in `DRAFT`, `PROCESSING`, and `FAILED` statuses.

#### 5.1. non-ready-and-unknown-videos-rejected-across-public-endpoints

**Covers AC:** #7
**Source:** auto
**Last sync:** 2026-12-21T23:37:07Z

**Steps:**
  1. For each video in `DRAFT`, `PROCESSING`, and `FAILED` status, send unauthenticated `GET` requests to `/videos/:shortCode`, `/videos/:shortCode/stream`, `/videos/:shortCode/download`, and `/videos/:shortCode/thumbnail`
    - expect: every request returns HTTP status `409` with `{ statusCode: 409, error: "VIDEO_NOT_READY", message }`
  2. Send unauthenticated `GET` requests to `/videos/nonexistent`, `/videos/nonexistent/stream`, `/videos/nonexistent/download`, and `/videos/nonexistent/thumbnail`
    - expect: every request returns HTTP status `404` with `{ statusCode: 404, error: "VIDEO_NOT_FOUND", message }`
