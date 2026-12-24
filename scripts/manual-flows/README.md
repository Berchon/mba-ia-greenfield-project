# StreamTube Manual End-to-End API Flows

Executable TypeScript scripts (zero third-party dependencies — run natively on Node 22.6+ / 25+ / 26+) that exercise **complete multi-step user journeys** against the live Docker stack (`nestjs-api`, `video-worker`, PostgreSQL, Redis, MinIO, and Mailpit), covering both **happy** and **unhappy** paths.

## Prerequisites

Start the full local stack first from the repository root:

```bash
make up
```

Verify everything is healthy with `make status`.

## Running Flows

Run individual journeys (fast, no inter-flow cooldown):

```bash
make flow-auth          # 01-auth-lifecycle.ts
make flow-reset         # 02-password-reset.ts
make flow-video-happy   # 03-video-upload-and-playback.ts
make flow-video-errors  # 04-video-failures-and-abort.ts
```

Run the complete suite with automatic cooldown pauses between flows to respect NestJS `ThrottlerGuard` (`10 req/min`):

```bash
make flows
```

### Verbose mode & environment overrides

Pass `--verbose` (or `FLOW_VERBOSE=1`) to inspect every HTTP request/response payload:

```bash
node scripts/manual-flows/02-password-reset.ts --verbose
FLOW_VERBOSE=1 make flow-video-happy
```

Optional environment variables:

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `API_BASE_URL` | `http://localhost:3000` | Target NestJS API base URL |
| `MAILPIT_BASE_URL` | `http://localhost:8025` | Mailpit HTTP API URL for real email token capture |
| `MINIO_HOST_OVERRIDE` | `127.0.0.1` | Host IP used when presigned URLs target Docker-internal `minio:9000` (preserves SigV4 `Host` header) |
| `FLOW_COOLDOWN_SECONDS` | `20` | Seconds paused between flows in `make flows` (`0` disables cooldown) |
| `FLOW_AUTO_WAIT_429` | `1` (in `run-all.ts`) | Automatically waits and retries once if `429 Too Many Requests` is hit |
| `FLOW_VERBOSE` | `0` | Set to `1` to log HTTP requests and response previews |

## Flow Matrix

1. **`01-auth-lifecycle.ts`** — Validation errors (`400`), user registration (`201`), duplicate email (`409`), unconfirmed login blocked (`403`), invalid confirmation token (`401`), Mailpit email capture + `resend-confirmation` invalidating the previous token (`401`), email confirmation (`204`), token reuse rejected (`401`), wrong password (`401`), login (`200`), `/auth/me` guard checks (`401`/`200`), refresh token rotation (`200`), logout (`204`), and revoked refresh rejected (`401`).
2. **`02-password-reset.ts`** — Unknown email returns neutral `204` without sending mail, wrong password before reset (`401`), `forgot-password` via Mailpit (`204`), invalid reset token (`401`), weak password (`400`), password reset (`204`), token reuse rejected (`401`), pre-reset refresh token revoked (`401`), old password rejected (`401`), and new password login + `/auth/me` succeeds (`200`).
3. **`03-video-upload-and-playback.ts`** — `DRAFT` init (`201`), public metadata/stream/download/thumbnail blocked while `DRAFT` (`409`), non-owner `403` checks across all owner endpoints, presign part 1 (`200`), direct `PUT` to MinIO with `ETag` capture (`200`), list parts for resume (`200`), idempotent `complete` (`202`), real `video-worker` FFmpeg processing until `READY` (asserts duration, dimensions, URLs), public metadata (`200`), RFC 9110 byte-range streaming (`206`) & out-of-bounds range (`416`), attachment download (`200`), and JPEG thumbnail with magic-byte + cache-header checks (`200`).
4. **`04-video-failures-and-abort.ts`** — Unauthenticated init (`401`), disallowed MIME (`400`), oversized `>10 GiB` payload (`400`), unknown `shortCode` (`404`), upload abort (`204`) followed by `404` on status/complete, and corrupted MP4 upload processed by `video-worker` into `FAILED` with sanitized `processingError` (presigned query credentials redacted) and `409` on all public playback endpoints.
