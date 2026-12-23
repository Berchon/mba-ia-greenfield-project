---
kind: task
name: task-phase-03-hardening
status: clean
issue_count: 0
sources_mtime:
  docs/tasks/task-phase-03-hardening/context.md: "2026-12-23T16:43:37-03:00"
  docs/decisions/technical-decisions-phase-03-hardening.md: "2026-12-23T16:39:15-03:00"
issues:
  - id: OQ-1
    status: resolved
    summary: "TD-01 pending: Video Worker Fresh-Clone Bootstrap & Container Healthcheck"
    resolved_by: phase-03-hardening/TD-01
  - id: OQ-2
    status: resolved
    summary: "TD-02 pending: Unified Host & Container Presigned URL Reachability"
    resolved_by: phase-03-hardening/TD-02
  - id: OQ-3
    status: resolved
    summary: "TD-03 pending: Background Video Reconciliation Scheduling & Execution Host"
    resolved_by: phase-03-hardening/TD-03
  - id: OQ-4
    status: resolved
    summary: "TD-04 pending: Reconciliation Concurrency, Thresholds & Stuck-PROCESSING"
    resolved_by: phase-03-hardening/TD-04
  - id: OQ-5
    status: resolved
    summary: "TD-05 pending: Full-Pipeline Video E2E Orchestration & BullMQ Isolation"
    resolved_by: phase-03-hardening/TD-05
  - id: OQ-6
    status: resolved
    summary: "TD-06 pending: Real 10 GiB Non-Blocking Upload Proof Methodology"
    resolved_by: phase-03-hardening/TD-06
---

# task-phase-03-hardening — Validation

## Findings

### Inconsistencies

_None._

### Ambiguities

_None._

### Missing Decisions

_None._

### Dependency Gaps

_None._

### Inherited Constraint Conflicts

_None._

### Unresolved Open Questions

_None._

### UI Coverage Gaps

_None._

## Resolved Issues

- **OQ-1** _(resolved_by phase-03-hardening/TD-01)_ — `phase-03-hardening/TD-01` decided: Option A (Resilient bootstrap entrypoint with `exec` + `restart: unless-stopped` + non-HTTP heartbeat healthcheck).
- **OQ-2** _(resolved_by phase-03-hardening/TD-02)_ — `phase-03-hardening/TD-02` decided: Option A (RFC 6761 `http://minio.localhost:9000` + Compose alias `minio.localhost` + `MINIO_API_CORS_ALLOW_ORIGIN` verified in `minio-init` and tests).
- **OQ-3** _(resolved_by phase-03-hardening/TD-03)_ — `phase-03-hardening/TD-03` decided: Option A (Dedicated `video-maintenance` BullMQ queue with BullMQ v6 `upsertJobScheduler()` hosted in `WorkerModule`; `@nestjs/bullmq`, `bullmq`).
- **OQ-4** _(resolved_by phase-03-hardening/TD-04)_ — `phase-03-hardening/TD-04` decided: Option A (PostgreSQL `pg_try_advisory_lock` on dedicated `QueryRunner` + bounded batch `LIMIT` + conditional SQL + BullMQ `jobId` inspection; `typeorm`, `bullmq`).
- **OQ-5** _(resolved_by phase-03-hardening/TD-05)_ — `phase-03-hardening/TD-05` decided: Option A (In-process `AppModule` + `WorkerModule` sharing a per-suite unique `BULLMQ_PREFIX` and `RECONCILE_ENABLED=false` against real Compose services).
- **OQ-6** _(resolved_by phase-03-hardening/TD-06)_ — `phase-03-hardening/TD-06` decided: Option A (On-the-fly padded fast-start ISO BMFF MP4 with 64-bit `free` box, reusable zero buffer, configurable `PROOF_SIZE_BYTES` defaulting to 10 GiB, API RSS/latency probes, and `finally` cleanup).
