# WORKFLOW_RULES.md — Execution & Quality Governance

This document defines the mandatory operational protocol for delivering project phases in StreamTube using **Antigravity**.

> **Active challenge phase:** Phase 03 — Video Upload and Processing (per `INSTRUCTIONS.md`).

---

## 1. Source of Truth Hierarchy

1. **`INSTRUCTIONS.md`** — absolute precedence and final word on scope, workflow, acceptance criteria, and automatic-failure conditions.
2. **Existing repository codebase, `CLAUDE.md`, `docs/project-plan.md`, `.claude/`, and `.agents/`** — factual baseline and architectural contracts (auth, users, channels, migrations, OpenAPI, global JWT guard, exception filters, Docker Compose).
3. **MBA course content** — reference practices and templates, applied strictly as long as they never conflict with `INSTRUCTIONS.md`.

---

## 2. Manual Trigger & Human Control

- **Never start a stage or Step Implementation (SI) automatically.** Wait for explicit human authorization before creating branches, generating artifacts, editing code, or advancing to the next stage/SI.
- **Pause after every stage and every SI:** after each stage of the pipeline (`research`, `plan-context`, `plan-validate`, `plan-resolve`, `plan-build`, `plan-test-specs`) and after each `SI-NN.x`, stop and hand control to the human to inspect the output and decide whether to proceed or revise.

---

## 3. Stage Sequence & Git Flow

`dev` is branched from `main`. All work branches start from `dev` and merge back into `dev` locally (`git merge --no-ff`) **only after explicit human approval**. Never commit directly to `main`.

| Stage | Branch (from `dev`) | Official Skill / Output |
| :--- | :--- | :--- |
| **Stage 0 — Setup** | `chore/antigravity-setup` | Antigravity port (`.agents/`, symlinks, `CLAUDE.md`, baseline Docker/tests green) |
| **Stage 1 — Research** | `docs/phase-NN-research` | `research` -> `docs/decisions/technical-decisions-phase-NN-<slug>.md` |
| **Stage 2 — Planning Pipeline** | `docs/phase-NN-planning` | `plan-context` -> `plan-validate` <-> `plan-resolve` (`status: clean` + `library-refs.md`) -> `plan-build` (`docs/phases/phase-NN-<slug>/phase-NN-<slug>.md`) -> optional `plan-test-specs` |
| **Stage 3 — Implementation** | `feature/phase-NN-<slug>` | `implement` SI by SI (`SI-NN.1`, `SI-NN.2`, ...) with atomic commits per SI + `docs/phases/phase-NN-<slug>/progress.md` |
| **Stage 4 — Closing** | `feature/phase-NN-<slug>` (or final check before merge to `dev`) | Full container DoD, runtime smoke test, `CLAUDE.md` update, and `ACCEPTANCE_CHECKLIST.md` audit |

- **Language policy:** all repository files, artifacts, code, identifiers, comments, logs, error messages, tests, and Conventional Commit messages MUST be in **English** (exception: `INSTRUCTIONS.md` is preserved verbatim in Portuguese as the official challenge statement).

---

## 4. Model Selection via `next-task` (Read-Only Navigator)

Model selection and the live model inventory are shown **only** when the user invokes the `next-task` navigator (`"próxima task"`, `"next task"`, `"qual o próximo passo"`, or `/next-task`). Execution commands (`/research`, `/plan-*`, `/implement`) run directly in the model the user already chose, without reprinting the model table or stopping again.

1. **Read-only `next-task` flow:**
   - Activate `.agents/skills/next-task/SKILL.md`.
   - Detect the exact next stage or pending SI from repository artifacts (never guess) — supports both **Phase Mode** (`docs/phases/phase-NN-*`, e.g., `/plan-context NN`) and **Task Mode** (`docs/tasks/task-<slug>/` + ad-hoc `docs/decisions/technical-decisions-<slug>.md`, e.g., `/next-task <slug>` or auto-detected active incomplete task):
     - No decisions doc (`technical-decisions-*.md`) and no `context.md` → **Stage 1 — Research** (`/research phase NN` or `/research "<task scope>"`)
     - Decisions exist, no `context.md` → **Stage 2 — Planning (`plan-context`)** (`/plan-context NN` or `/plan-context <slug>`)
     - `context.md` exists, no `validation.md` → **Stage 2 — Planning (`plan-validate`)** (`/plan-validate NN` or `/plan-validate <slug>`)
     - `validation.md` exists with `status: dirty` → **Stage 2 — Planning (`plan-resolve`)** (`/plan-resolve NN` or `/plan-resolve <slug>`, then re-validate)
     - `validation.md` is `status: clean`, no plan doc (`phase-NN-*.md` / `task-<slug>.md`) → **Stage 2 — Planning (`plan-build`)** (`/plan-build NN` or `/plan-build <slug>`)
     - Plan doc exists, no `progress.md` or pending SI → **Stage 3 — Implementation** (`/implement SI-NN.x` or `/implement <slug>`)
     - All SIs complete → **Stage 4 — Closing** (Docker DoD, docs, `ACCEPTANCE_CHECKLIST.md`)
   - **Never modify files, create branches, or execute the detected stage.** Only report state, display the tables below, print the exact command to run next, and STOP for human confirmation.
2. **Dynamic model resolution (never hardcode):**
   - Run `agy models` dynamically with `BypassSandbox: true` (inside the standard sandbox it fails with `read-only file system` on `~/.gemini/antigravity-cli/installation_id`). Never guess or invent model IDs.
   - Apply the **15-day validity policy** on `.agents/workflow/models-reference.md`:
     - If `Last updated` is older than 15 days (or missing), revalidate all listed models via `search_web` and update `models-reference.md`.
     - If within 15 days but `agy models` returns a new model ID absent from `models-reference.md` (or removes an existing one), research the new model(s) and update the file.
   - Display the **full table of all available live models and effort levels** for transparency.
   - **Evaluate the actual complexity of the detected task/phase** (reading the relevant bullets in `docs/project-plan.md`, `INSTRUCTIONS.md`, or the `SI-NN.x` spec in `phase-NN-*.md`), apply the guidelines in `models-reference.md` §2, and **compute** the best Executor + Reviewer + effort dynamically using live `agy models` IDs.
   - Render the stage recommendation table using this output format (no hardcoded model IDs — fill dynamically every time):

     | Stage | Complexity | Recommended Executor | Recommended Reviewer | Rationale |
     | :--- | :--- | :--- | :--- | :--- |
     | **Stage 1 — Research** (`research`) | `<assessed tier>` | `<live-model-id>` | `<cross-family-live-model-id>` | `<reason tied to this phase's real decisions>` |
     | **Stage 2 — Planning** (`plan-context`, `plan-validate`, `plan-resolve`) | `<assessed tier>` | `<live-model-id>` | `<cross-family-live-model-id>` | `<reason tied to this phase's scope>` |
     | **Stage 2 — Planning** (`plan-build`) | `<assessed tier>` | `<live-model-id>` | `<cross-family-live-model-id>` | `<reason tied to contracts/events/SI slicing>` |
     | **Stage 2 — Planning** (`plan-test-specs`, optional) | `<assessed tier>` | `<live-model-id>` | `<cross-family-live-model-id>` | `<reason tied to test surface>` |
     | **Stage 3 — Implementation** (`implement` — per `SI-NN.x`) | `<per-SI tier>` | `<map per SI after plan-build>` | `<cross-family per SI>` | `<reason tied to each SI's real complexity>` |
     | **Stage 4 — Closing** (DoD, `CLAUDE.md`, audit) | `<assessed tier>` | `<live-model-id>` | `<cross-family-live-model-id>` | `<reason tied to DoD/acceptance risk>` |

   - **STOP** after printing the exact command to run next so the user can switch models or confirm.
3. **When entering `Implementation` (after `plan-build` exists):**
   - `next-task` maps the actual planned `SI-NN.x` items individually by their real complexity (e.g., boilerplate/config vs. async queue/worker/streaming).

---

## 5. Invoking the Independent Reviewer

Independent review runs **automatically at the end of every pipeline stage** (`/research`, `/plan-*`, `/implement` per `SI-NN.x`, and Closing) **before** presenting the final summary or committing.

- **If the user specified a different Reviewer model than the active session:**
  ```bash
  agy --model <MODEL_ID> --mode auto --output-format json -p "<REVIEWER_PROMPT>"
  ```
  - The prompt MUST instruct the Reviewer to follow `.agents/plugins/streamtube-workflow/agents/reviewer.md` strictly read-only.
  - Verify `git status` / `git diff` after the run to confirm the Reviewer made zero file modifications.
- **Otherwise (same model or no separate Reviewer model specified in the session):**
  - Invoke via `invoke_subagent` with `TypeName: "reviewer"` (clean isolated read-only context, zero surprise quota cost on a heavier model).
- **Cross-family preference:** when selecting via `next-task`, prefer pairing different model families for Executor vs. Reviewer to minimize Self-Evaluation Bias.

---

## 6. Quality Cycle (Per Stage / Per SI)

1. **Explicit Human Trigger:** wait for human command to begin the stage or SI.
2. **Execution + Deterministic Gates:**
   - Run the official project skill (`research`, `plan-*`, `implement`).
   - Run `python3 .agents/scripts/sync-from-claude.py --check` whenever `.claude/` or `.agents/` files are touched.
   - Run all applicable deterministic gates inside the Docker container (`docker compose exec nestjs-api ...`):
     - `npm test -- --runInBand`
     - `npm run test:e2e`
     - `npx tsc --noEmit`
     - `npm run lint`
   - Run applicable runtime verification (`docker compose ps`, `pg_isready`, storage/queue/worker/endpoint smoke tests).
   - **Zero assumptions:** report literal command outputs; never claim a check passed without running it after the final edit.
3. **`simplify` Pass (Code Stages Only — BEFORE Reviewer):**
   - For **code stages** (`/implement` / `SI-NN.x`), run the `simplify` skill on the changed code **before** invoking the Reviewer, then re-run affected tests, `npx tsc --noEmit`, and `npm run lint`.
   - For **docs-only stages** (`/research`, `/plan-*`), **skip `simplify`**.
   - **Never run `simplify` after the Reviewer returns `APPROVED`** — modifying approved code invalidates the verdict. (If addressing `CHANGES_REQUESTED` requires a substantial rewrite, run `simplify` *before* re-submitting to the Reviewer.)
4. **Independent Reviewer Audit & Consensus Loop (Max 3 Rounds):**
   - Submit scope, changed files, and literal check outputs to the independent Reviewer (§5).
   - If the Reviewer returns `CHANGES_REQUESTED`, the Executor addresses each concrete finding (or rebuts with factual evidence from code/spec/`INSTRUCTIONS.md`), re-runs affected deterministic gates, and re-submits until explicit `APPROVED` consensus.
   - **Circuit breaker:** if no consensus is reached after **3 rounds**, **STOP and escalate to the human** with a concise summary of both positions so the human breaks the tie.
5. **Mandatory Human Review:** present summary, clickable `file://` links, literal gate results, and Reviewer verdict to the human **before any commit**. If the human requests changes, repeat Steps 2–5.
6. **Atomic Commit & Progress Update (Only After Human Approval):**
   - Commit in English using Conventional Commits (`feat(videos): ...`, `docs(phase-03): ...`, `chore(ai): ...`, `test(videos): ...`).
   - Update `docs/phases/phase-NN-<slug>/progress.md` after each SI.
7. **Blocker & Permission Transparency:**
   - If a required tool, command, or permission is blocked and **no equivalent workaround guarantees 100% verification**, **STOP immediately**, explain the exact blocker to the human, and agree on how to resolve it before proceeding.
