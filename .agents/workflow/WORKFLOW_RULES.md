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

## 4. Hybrid 2C Model Selection Protocol

1. **At the start of each major stage (`Setup`, `Research`, `Planning`, `Implementation`, `Closing`):**
   - Run `agy models` dynamically (never guess or invent model IDs).
   - Apply the **15-day validity policy** on `.agents/workflow/models-reference.md`:
     - If `Last updated` is older than 15 days (or missing), revalidate all listed models via `search_web` and update `models-reference.md`.
     - If within 15 days but `agy models` returns a new model ID absent from `models-reference.md`, research only the new model(s) and update the file.
   - Display the **full table of all available models and effort levels** for transparency.
   - Present the technical proposal for the stage, recommend **Executor** and **Reviewer** models separately (with justification from `models-reference.md`), and **STOP for explicit human model selection/approval**.
2. **At the opening of `Implementation` (when all `SI-NN.x` are known):**
   - Present a single complexity-mapped recommendation table covering all planned `SI-NN.x`.
3. **Before each individual `SI-NN.x`:**
   - Present the SI proposal plus a concise confirmation line without reprinting the full 20-model table:
     > *"Suggested models for `SI-NN.X`: Executor `<model-id>` | Reviewer `<model-id>` — confirm or choose another?"*

---

## 5. Invoking Executor & Independent Reviewer

- **Reviewer using a different model than the active session:**
  ```bash
  agy --model <MODEL_ID> --mode auto --output-format json -p "<REVIEWER_PROMPT>"
  ```
  - The prompt MUST instruct the Reviewer to follow `.agents/plugins/streamtube-workflow/agents/reviewer.md` strictly read-only.
  - Verify `git status` / `git diff` after the run to confirm the Reviewer made zero file modifications.
- **Reviewer using the same model as the active session:**
  - Invoke via `invoke_subagent` with `TypeName: "reviewer"` (clean read-only context).
- **Cross-family preference:** prefer pairing different model families for Executor vs Reviewer (e.g., Gemini 4 Neon + Claude Sonnet 5.5) to minimize Self-Evaluation Bias.

---

## 6. Seven-Step Quality Cycle (Per Stage / Per SI)

1. **Explicit Human Trigger:** wait for human command to begin the stage or SI.
2. **Pre-Stage/SI Proposal & Model Approval:** present technical proposal and obtain explicit human approval of Executor and Reviewer models/efforts.
3. **Execution + Deterministic Gates:**
   - Run the official project skill (`research`, `plan-*`, `implement`).
   - Run `python3 .agents/scripts/sync-from-claude.py --check` whenever `.claude/` or `.agents/` files are touched.
   - Run all applicable deterministic gates inside the Docker container (`docker compose exec nestjs-api ...`):
     - `npm test -- --runInBand`
     - `npm run test:e2e`
     - `npx tsc --noEmit`
     - `npm run lint`
   - Run applicable runtime verification (`docker compose ps`, `pg_isready`, storage/queue/worker/endpoint smoke tests).
   - **Zero assumptions:** report literal command outputs; never claim a check passed without running it after the final edit.
4. **Independent Reviewer Audit & Consensus:**
   - Submit scope, changed files, and literal check outputs to the independent Reviewer (`reviewer` or `agy --model`).
   - If the Reviewer returns `CHANGES_REQUESTED`, Executor resolves findings, re-runs affected deterministic gates, and re-submits until explicit `APPROVED` consensus.
5. **Mandatory Human Review:** present summary, clickable `file://` links, literal gate results, and Reviewer verdict to the human **before any commit**. If the human requests changes, repeat Steps 3–5.
6. **Atomic Commit & Progress Update (Only After Human Approval):**
   - Commit in English using Conventional Commits (`feat(videos): ...`, `docs(phase-03): ...`, `chore(ai): ...`, `test(videos): ...`).
   - Update `docs/phases/phase-NN-<slug>/progress.md` after each SI.
7. **Blocker & Permission Transparency:**
   - If a required tool, command, or permission is blocked and **no equivalent workaround guarantees 100% verification**, **STOP immediately**, explain the exact blocker to the human, and agree on how to resolve it before proceeding.
