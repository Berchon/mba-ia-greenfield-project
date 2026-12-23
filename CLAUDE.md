# CLAUDE.md

## Project Overview

StreamTube — a video sharing platform (YouTube-like). Users can upload, manage, and publish videos. Anonymous users can watch freely; social features (comments, subscriptions, likes) require authentication.

More info in the project overview: [docs/project-plan.md](docs/project-plan.md)

## Repository Structure

This is a monorepo with three main areas:

- `nestjs-project/` — Backend API and standalone video worker (NestJS 11, TypeScript, Express, TypeORM, BullMQ). Implemented modules: `auth`, `users`, `channels`, `mail`, `storage`, `queue`, `videos`, `worker`, `common`, `config`, `database`, and `swagger`.
- `next-frontend/` — Frontend web application (Next.js, Phases 01–02 implemented; Phase 03 video UI is out of scope).
- `docs/` — Project documentation, architecture diagrams, technical decisions, deployment notes, and phase planning artifacts.

## Architecture (C4 Container Diagram)

See `docs/diagrams/software-arch.mermaid` for the full target diagram. Implemented containers (Phases 01–03):

- **Frontend** (Next.js) → calls API via REST (auth/users/channels implemented; Phase 03 video streaming/download/thumbnails are API-proxied via `/videos/:shortCode/*`)
- **API** (`nestjs-api`, NestJS 11) → business rules, JWT auth, reads/writes DB, orchestrates direct-to-storage multipart uploads via presigned URLs, proxies byte-range streaming/download/thumbnails, enqueues video processing jobs, sends emails
- **Video Worker** (`video-worker`, NestJS standalone app `src/worker.ts` + `WorkerModule` + system `ffmpeg`/`ffprobe` + container healthcheck via `/tmp/worker-health`) → consumes BullMQ jobs from Redis (`video-processing` and `video-maintenance`), probes video metadata and extracts JPEG thumbnails over internal presigned S3 GET URLs, uploads thumbnails to object storage, updates PostgreSQL, and runs periodic reconciliation (`VideoReconcilerService`)
- **Database** (`db`, PostgreSQL 17) → `users`, `channels`, `refresh_tokens`, `verification_tokens`, `videos` (comments and likes planned for later phases)
- **Object Storage** (`minio`, S3-compatible / AWS SDK v3) → dedicated `videos` (`<channelId>/<videoId>/original.<ext>`) and `thumbnails` (`<channelId>/<videoId>/thumbnail.jpg`) buckets, unified presigned URL reachability via `http://minio.localhost:9000` (Compose alias), and CORS enforced via `MINIO_API_CORS_ALLOW_ORIGIN`
- **Message Queue** (`redis`, Redis 7 Alpine with `--appendonly yes --maxmemory-policy noeviction` + BullMQ via `@nestjs/bullmq`) → `video-processing` queue (`process-video` jobs, 3 attempts with exponential backoff) and `video-maintenance` queue (`reconcile-videos` job scheduler)
- **Email Service** (`mailpit` in local dev, SMTP) → account confirmation and password recovery

## Videos & Media Processing (Phase 03)

- **Upload strategy:** Non-blocking direct-to-storage S3 multipart upload for files up to 10 GiB (`video/mp4`, `video/webm`, `video/quicktime`, `video/x-matroska`). `POST /videos/uploads/init` pre-registers the video as `DRAFT` with a unique 11-character Base64URL `short_code` (`node:crypto` + PostgreSQL `UNIQUE` constraint) and starts the S3 multipart upload; clients upload chunks directly to object storage using presigned part URLs and finalize via `POST /videos/:id/uploads/complete`.
- **Lifecycle:** `DRAFT` → `PROCESSING` → `READY` | `FAILED` (stored in `videos` table, linked to `channels` via `channel_id` FK with `ON DELETE CASCADE`; persists `duration_seconds`, `width`, `height`, `thumbnail_key`, and `processing_error`).
- **Async processing & reconciliation:** `QueueModule` (`BullMQ` on Redis) enqueues `process-video` jobs (deduplicated via `jobId: videoId`) and registers the `video-maintenance` queue for periodic `reconcile-videos` job scheduling. The standalone `video-worker` Compose service (`src/worker.ts` via `scripts/worker-entrypoint.sh`, with `/tmp/worker-health` container healthcheck) probes duration/dimensions with `ffprobe`, generates a JPEG thumbnail (`<= 1280x720`, preserving aspect ratio, at `min(5s, 10% duration)` with `0s` fallback) with `ffmpeg`, and marks the video `READY` (or `FAILED` with sanitized `processing_error` on permanent errors or retry exhaustion). `VideoReconcilerService` runs under PostgreSQL session advisory lock `3040001` to abort/delete abandoned `DRAFT` uploads and re-enqueue or fail stuck `PROCESSING` videos (configured via `RECONCILE_ENABLED`, `RECONCILE_INTERVAL_MS`, `RECONCILE_DRAFT_TTL_HOURS`, `RECONCILE_PROCESSING_STALE_MINUTES`, `RECONCILE_BATCH_SIZE`).
- **Large upload proof:** run `make flow-video-large` from the repository root to execute the real 10 GiB non-blocking direct-to-storage multipart upload proof against `http://minio.localhost:9000` and `video-worker` (or `PROOF_SIZE_BYTES=12582912 make flow-video-large` for a quick smoke run).
- **Delivery:** Public API-proxied endpoints (`@Public()`, `READY` videos only): `GET /videos/:shortCode` (metadata), `GET /videos/:shortCode/stream` (RFC 9110 Byte-Range `206 Partial Content` / `200 OK` / `416`), `GET /videos/:shortCode/download` (`Content-Disposition: attachment`), and `GET /videos/:shortCode/thumbnail` (`image/jpeg`, `Cache-Control: public, max-age=86400`).
- See [nestjs-project/CLAUDE.md](nestjs-project/CLAUDE.md) for the complete endpoint table, environment variables, Compose services, and worker commands, and [docs/deployment-notes.md](docs/deployment-notes.md) for production infrastructure notes.

## Docker Networking

This project runs entirely in Docker containers. When configuring connections between services (database, cache, queue, storage, mail, etc.), **always use the Docker Compose service name** as the host — never `localhost` or `127.0.0.1`.

Inside a container, `localhost` refers to the container itself, not the host machine or other containers. Services communicate through the Docker Compose network using their service names (e.g., `db`, `redis`, `minio`, `mailpit`, `nestjs-api`, `video-worker`).

- **Correct:** `DB_HOST=db`, `REDIS_HOST=redis`, `STORAGE_INTERNAL_ENDPOINT=http://minio:9000` (Compose service names)
- **Wrong:** `DB_HOST=localhost`, `REDIS_HOST=127.0.0.1`

This applies to all environment variables, configuration files, and code that references service hosts.

## Working Principles

- **Single Responsibility:** each module, service, and function should have a clear, focused responsibility. Re-evaluate adherence at every step — when a module starts owning logic or entities that are not its own (e.g., a service creating an entity from another domain), extract it immediately into the proper module instead of deferring to a later corrective task.
- **Type Safety:** Strict TypeScript usage across all layers.
- **Testing:** Strong emphasis on pyramid testing at all levels to ensure reliability and maintainability.
- **Code Quality:** Use ESLint and Prettier for consistent code style. Code reviews should focus on readability, maintainability, and adherence to best practices.
- **Documentation:** Comprehensive docs for architecture, setup, and troubleshooting in `docs/`.

## Definition of Done (Technical)

A change is only considered complete when **all** of the following pass:

1. The relevant test suite passes (unit + integration + e2e affected by the change).
2. The full test suite passes before finishing the task.
3. TypeScript compiles cleanly: `npx tsc --noEmit` exits with code 0. Compilation errors must never be left as debt for future tasks.
4. Lint passes: `npm run lint`.

If any of these fails, the task is not done — fix the underlying issue before declaring completion.


## Git Conventions

- **Main branch:** `main` — never commit directly to it
- Branches: `feature/*`, `bugfix/*`, `hotfix/*`, `docs/*`
- **Commits:** short, descriptive messages focused on the "why" of the change
- **Workflow:** Git Flow conventions. Two long-lived branches:
  - `main` — stable, production-ready code 
  - `dev` — integration branch; all feature/bugfix/hotfix branches start from `dev` and merge back into `dev`
  - When `dev` is stable, it is merged into `main`

## Testing Policy

Every change must be tested. During development, run only the tests related to the modified code. Before finishing, always run the full test suite to ensure nothing is broken.

## Scope Limits

- Work on **one feature, fix, or refactoring at a time** — do not mix scopes
- Do not include cosmetic changes (formatting, renaming) alongside functional changes
- If something out of scope comes up during work, note it as a separate task instead of acting on it
- Focus on the defined scope for each task to ensure clarity and maintainability of the codebase.
- If you identify a necessary change that is out of scope, create a new issue or task for it instead of including it in the current work.

## Agent Skill Usage

When working on any task (planning, implementing, debugging, refactoring, 
reviewing, etc.), decompose the request into its underlying subtasks and 
concerns, then identify which available skills match any of them and activate 
those skills.

## Library Documentation Lookup

Before implementing any feature, you MUST use the **context7** MCP tool to look up the relevant library APIs and official documentation.

Always:

- Check the installed library version in the project manifest
- Retrieve the corresponding documentation using context7
- Cross-reference APIs to avoid deprecated or incompatible patterns
- Follow the official documentation over training data

Skip documentation lookup only for trivial operations such as:

- Variable declarations
- Basic control flow
- Simple CRUD using established project patterns

If a library is involved and there is uncertainty, documentation lookup is mandatory.
If the documentation returned does not match the installed version, flag the discrepancy before proceeding.

## Language Policy

- **Chat conversations:** All discussions, explanations, questions, and replies in chat MUST be written in **Brazilian Portuguese (pt-BR)**.
- **Repository artifacts:** All repository artifacts MUST be written in **English**:
  - Instructions, technical decisions, planning artifacts (`context.md`, `validation.md`, `library-refs.md`, `phase-NN-<slug>.md`, `progress.md`), and governance docs
  - Source code, identifiers, types, comments, log messages, error messages, and tests
  - Git branch names and Conventional Commit messages

Exception: `INSTRUCTIONS.md` is preserved verbatim in Portuguese as the official challenge statement.

## Antigravity Foundation & Governance

`INSTRUCTIONS.md` has final authority over all rules and acceptance criteria in this repository.

- **Synchronized instruction files:** `AGENTS.md` and `GEMINI.md` are symlinks to `CLAUDE.md` at the repository root, `nestjs-project/`, and `next-frontend/` (deduplicated automatically by Antigravity).
- **Ported Antigravity foundation (`.agents/`):**
  - **Skills:** `.agents/skills.json` registers `.claude/skills` and `.agents/skills` without duplicating files.
  - **Rules:** `.agents/rules/*.md` holds the 17 glob-triggered rules (`trigger: glob`) ported from `.claude/rules/`.
  - **Hook:** `.agents/hooks.json` runs `.agents/hooks/remind-skills.sh` on `PreInvocation` (`invocationNum == 0`).
  - **Workspace Plugin:** `.agents/plugins/streamtube-workflow/` bundles the 6 read-only pipeline subagents, the independent `reviewer` subagent, and project-scoped MCP servers (`streamtube-postgres` and `streamtube-context7`; `streamtube-postgres` targets `localhost` intentionally because the MCP server executes on the host via `npx`, mirroring `.mcp.json`).
  - **Sync Script:** `.agents/scripts/sync-from-claude.py` regenerates `.agents/rules/*.md` and the 6 ported pipeline subagents from `.claude/` sources; verify parity with `python3 .agents/scripts/sync-from-claude.py --check`.

### Claude Code to Antigravity Tool Mapping

When executing skills in `.claude/skills/`, map Claude Code tool names to Antigravity native tools:

| Claude Code Tool | Antigravity Equivalent |
| :--- | :--- |
| `AskUserQuestion` | `ask_question` |
| `Agent` (`subagent_type`) | `invoke_subagent` (using workspace plugin agents in `.agents/plugins/streamtube-workflow/agents/`) |
| `TaskCreate` / `TaskUpdate` | `update_steps` |
| `Read` / `Edit` / `Write` | `read_file` / `edit_file` / `write_file` |
| `Bash` / `Grep` / `Glob` | `run_command` (prefer `rg`, `grep`, `find`, `stat` inside sandbox) |
| `WebSearch` | `search_web` |
| `context7` MCP | `streamtube-context7` MCP server (`.agents/plugins/streamtube-workflow/mcp_config.json`) |

### `next-task` Trigger & Post-Stage Review Gate

- **`"próxima task"` / `"next task"` / `"qual o próximo passo"` / `/next-task`:** activate `.agents/skills/next-task/SKILL.md` (strictly read-only). This is the **only** command that runs `agy models` (`BypassSandbox: true`), displays the full live model table, dynamically computes Executor/Reviewer recommendations based on real task complexity, prints the exact next command, and **STOPS**. Execution commands (`/research`, `/plan-*`, `/implement`) run directly without reprinting the model table.
- **After completing any pipeline stage (`/research`, `/plan-*`, `/implement` per `SI-NN.x`, or closing):** follow `.agents/workflow/WORKFLOW_RULES.md` §5–§6 automatically **before** presenting the final summary or committing:
  - On **code stages** (`/implement` / `SI-NN.x`), run `simplify` on changed code **before** calling the Reviewer, then re-run affected tests/`tsc`/`lint`. Skip `simplify` on docs-only stages (`/research`, `/plan-*`), and **never** run `simplify` after `APPROVED`.
  - Invoke the independent Reviewer (`agy --model <MODEL_ID>` if a different Reviewer model was specified; otherwise `invoke_subagent` with `TypeName: "reviewer"` in read-only mode) and iterate until `APPROVED` (circuit breaker: max **3 rounds**, then escalate to the human).

### Governance Documents (Progressive Disclosure)

Consult on demand before starting or auditing any stage or Step Implementation:

- `.agents/workflow/WORKFLOW_RULES.md` — Stage/SI execution protocol, `next-task` dynamic model selection, `simplify` + independent review consensus loop, Docker DoD gates, and Git Flow rules.
- `.agents/workflow/models-reference.md` — Dynamic model and effort catalog (`agy models`, 15-day revalidation policy).
- `.agents/workflow/ACCEPTANCE_CHECKLIST.md` — Universal and active-phase acceptance criteria and automatic-failure checks (`INSTRUCTIONS.md` mirror).
