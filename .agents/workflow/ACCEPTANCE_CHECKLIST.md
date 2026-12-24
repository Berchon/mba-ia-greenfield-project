# ACCEPTANCE_CHECKLIST.md — Phase Acceptance & Disqualification Checklist

Reusable acceptance checklist for StreamTube phases, keeping universal engineering criteria separated from the active phase's specific `INSTRUCTIONS.md` criteria.

---

## Part A — Universal Phase Criteria (Applies to Any Phase `phase-NN-<slug>`)

### 1. Decisions & Planning Pipeline
- [ ] Decisions document exists in `docs/decisions/` (e.g., `technical-decisions-phase-NN-<slug>.md`) with all open decisions resolved and justified.
- [ ] `docs/phases/phase-NN-<slug>/` contains:
  - [ ] `context.md` (`plan-context`)
  - [ ] `validation.md` ending with `status: clean` (`plan-validate` <-> `plan-resolve`)
  - [ ] `library-refs.md` with new libraries confirmed via Context7 (`plan-resolve`, when adding libraries)
  - [ ] `phase-NN-<slug>.md` (`plan-build`)
  - [ ] `progress.md` (`implement`, status + test results per SI)
- [ ] `phase-NN-<slug>.md` follows the project format:
  - [ ] Step Implementations (`SI-NN.x`)
  - [ ] Technical Specifications (Data Model, API Contracts, Authorization Matrix, Error Catalog, and Events/Messages when async messaging applies)
  - [ ] Dependency Map
  - [ ] Deliverables

### 2. Engineering Quality & Infrastructure
- [ ] Docker networking uses Compose service names (never `localhost` or `127.0.0.1` for container-to-container calls).
- [ ] TypeORM migrations cover all database schema changes cleanly (forward and revert).
- [ ] Tests pass at all appropriate levels (`*.spec.ts`, `*.integration-spec.ts`, `*.e2e-spec.ts`) without mocking services that can run against real Compose infrastructure.
- [ ] Complete **Definition of Done** passes inside `nestjs-api` container:
  - [ ] `npm test -- --runInBand` (unit + integration)
  - [ ] `npm run test:e2e`
  - [ ] `npx tsc --noEmit` (exit code 0)
  - [ ] `npm run lint`
- [ ] Git Flow respected (`feature/*` / `docs/*` / `chore/*` branched from `dev` and merged back into `dev`; zero direct commits to `main`).

### 3. Documentation & Tooling
- [ ] `CLAUDE.md` (and `AGENTS.md`/`GEMINI.md` symlinks) updated to reflect implemented modules, endpoints, and infrastructure accurately.
- [ ] `docs/deployment-notes.md` reviewed and updated with any production-only infrastructure requirements discovered during the phase (e.g., S3 bucket lifecycle rules, external endpoints, persistence).
- [ ] Antigravity foundation remains synced with `.claude/` (`python3 .agents/scripts/sync-from-claude.py --check` exits 0), and phase artifacts match the required contract format.

### 4. Universal Automatic Disqualification Checks (Must All Be Clear)
- [ ] **NO** skipped workflow stages (must have research, planning pipeline, and SI-by-SI implementation artifacts).
- [ ] **NO** plan missing `SI-NN.x`, missing Technical Specifications, or `validation.md` not ending in `clean`.
- [ ] **NO** `tsc` errors, failing lint, or failing tests.
- [ ] **NO** direct commit to `main`.
- [ ] **NO** mismatch between `CLAUDE.md` (or symlinks) and actual code.
- [ ] **NO** unported or out-of-sync AI foundation when using Antigravity.

---

## Part B — Active Challenge Phase Criteria (`Phase 03 — Video Upload and Processing`, 1:1 Mirror of `INSTRUCTIONS.md`)

### 1. Phase 03 Decisions & Specs (`INSTRUCTIONS.md`)
- [ ] `docs/decisions/technical-decisions-phase-03-videos.md` resolves and justifies all open Phase 03 decisions: message queue, upload strategy, streaming, FFmpeg processing/thumbnail, and video status lifecycle.
- [ ] `docs/phases/phase-03-videos/phase-03-videos.md` includes **Events/Messages** inside Technical Specifications for the processing queue.

### 2. Phase 03 Feature Criteria (`INSTRUCTIONS.md`)
- [ ] Video upload up to **10GB without blocking** the API (async/direct upload strategy), automatically pre-registering the video as draft upon upload start.
- [ ] Automatic background processing after upload: duration/metadata extraction and automatic thumbnail generation from a video frame.
- [ ] **Unique URL** per video with no conflicts.
- [ ] **Streaming** playback working (without requiring full file download, e.g., Range / `206 Partial Content`) and **download** endpoint/flow available.
- [ ] Video status lifecycle (e.g., draft -> processing -> ready/failed) persisted accurately in the database.

### 3. Phase 03 Infrastructure Criteria (`INSTRUCTIONS.md`)
- [ ] Object storage (S3/MinIO), message queue, and video worker **run via `docker compose`** alongside the backend (`nestjs-project/compose.yaml`).
- [ ] TypeORM migration creates the videos table linked to channels (`channels` relation).
- [ ] Tests exercise real Compose storage, queue, worker, and database services.

### 4. Phase 03 Automatic Disqualification Checks (`INSTRUCTIONS.md` — Must All Be Clear)
- [ ] **NO** 10GB file passed synchronously through the API blocking the server.
- [ ] **NO** missing real queue, worker, or storage services in `compose.yaml`.
