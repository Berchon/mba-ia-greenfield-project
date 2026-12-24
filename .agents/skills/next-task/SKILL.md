---
name: next-task
description: "Read-only workflow navigator for StreamTube (supports both Phase Mode in docs/phases/phase-NN-* and Task Mode in docs/tasks/task-<slug>/). Trigger when the user asks 'próxima task', 'next task', 'qual o próximo passo', 'what is next', or invokes /next-task [slug]. Inspects repository artifacts to determine the exact next pipeline stage or Step Implementation (SI), runs live 'agy models' (BypassSandbox: true), checks drift against models-reference.md, displays the full live model table and stage-by-stage Executor/Reviewer recommendations, prints the exact command to run next, and STOPS without modifying any files."
---

# Next Task Navigator (Read-Only)

Determine the exact next step in the StreamTube workflow (either an active **Phase** or an active **Task**), evaluate its real complexity, and present the live model table plus dynamic Executor/Reviewer recommendations before any work begins.

> **Hard rule:** This skill is **strictly read-only**. Never create branches, edit files, write artifacts, or execute the detected stage automatically.

## Step 1 — Detect Active Scope (Phase Mode vs. Task Mode) and Exact Next Step

Inspect the repository artifacts (read-only):

1. **Resolve mode (`task` vs. `phase`):**
   - **Explicit `<slug>` argument** (e.g., `/next-task phase-03-hardening`): use **Task Mode** for `<slug>` (`docs/decisions/technical-decisions-<slug>.md` + `docs/tasks/task-<slug>/`).
   - **No argument — auto-detect active work:**
     - Scan `docs/decisions/technical-decisions-*.md` (`scope_type: ad-hoc`) and `docs/tasks/task-*/` to find **incomplete tasks**. A task `<slug>` is considered **completed** only when `docs/tasks/task-<slug>/progress.md` exists AND either declares `**Status:** completed` or reports all SIs completed (`**SIs:** X/X completed` with `X > 0` and no pending SI). Any ad-hoc decisions doc without a companion `docs/tasks/task-<slug>/` directory, or any `docs/tasks/task-<slug>/` that is not completed, counts as an **active task**.
     - Check `INSTRUCTIONS.md` for the active challenge phase (`NN`, currently **Phase 03**) and check whether `docs/phases/phase-NN-*/progress.md` has pending SIs or an open closing stage.
     - **Priority:**
       - If an active task exists and the active phase is already completed (or if the user is working on a task branch): select **Task Mode** for that active task. (If multiple active tasks exist, list all candidate slugs and ask the user which one to inspect before stopping.)
       - Otherwise, select **Phase Mode** for the active phase `NN` from `INSTRUCTIONS.md`.
2. **Inspect artifacts for the selected scope:**
   - **Phase Mode (`NN`):** check `docs/decisions/technical-decisions-phase-NN-*.md` and `docs/phases/phase-NN-*/` (`context.md`, `validation.md`, `library-refs.md`, `phase-NN-*.md`, `progress.md`).
   - **Task Mode (`<slug>`):** check `docs/decisions/technical-decisions-<slug>.md` and `docs/tasks/task-<slug>/` (`context.md`, `validation.md`, `library-refs.md`, `task-<slug>.md`, `progress.md`).
3. If `validation.md` exists, inspect its verdict/status (`clean` vs `dirty`).
4. If the plan doc (`phase-NN-*.md` or `task-<slug>.md`) and/or `progress.md` exist, identify the first pending Step Implementation (`SI-NN.x` in Phase Mode, or `SI-x` / `SI-<slug>.x` in Task Mode).

Apply this deterministic ladder:

| Observed repository state | Next step | Phase Mode command | Task Mode command |
| :--- | :--- | :--- | :--- |
| No decisions doc (`technical-decisions-*.md`) and no `context.md` | **Stage 1 — Research** | `/research phase NN` | `/research "<task scope>"` |
| Decisions doc exists, no `context.md` | **Stage 2 — Planning (`plan-context`)** | `/plan-context NN` | `/plan-context <slug>` |
| `context.md` exists, no `validation.md` | **Stage 2 — Planning (`plan-validate`)** | `/plan-validate NN` | `/plan-validate <slug>` |
| `validation.md` has `status: dirty` | **Stage 2 — Planning (`plan-resolve`)** *(re-validate after)* | `/plan-resolve NN` | `/plan-resolve <slug>` |
| `validation.md` has `status: clean`, no plan doc (`phase-NN-*.md` / `task-<slug>.md`) | **Stage 2 — Planning (`plan-build`)** | `/plan-build NN` | `/plan-build <slug>` |
| Plan doc exists, no `progress.md` or pending SI | **Stage 3 — Implementation (`implement`)** | `/implement SI-NN.x` | `/implement <slug>` *(next pending SI)* |
| All SIs complete | **Stage 4 — Closing** (Docker DoD, docs, `ACCEPTANCE_CHECKLIST.md`) | Manual closing / audit prompt | Manual closing / audit prompt |

Also read the brief scope summary — `docs/project-plan.md` + `INSTRUCTIONS.md` in Phase Mode, or `scope_description` / `## Objective` from the task's decisions/context/plan doc in Task Mode — so complexity ratings reflect the real scope.

## Step 2 — Refresh Live Models (`agy models`)

1. Run `agy models` with **`BypassSandbox: true`** (inside the standard sandbox, `agy models` fails with `read-only file system` on `~/.gemini/antigravity-cli/installation_id`).
2. Read `.agents/workflow/models-reference.md` and check:
   - **15-day validity window:** if `Last updated` is older than 15 days (or missing), report it and offer to revalidate via `search_web` before recommending.
   - **Live drift:** compare every model ID from `agy models` against `models-reference.md`. Call out any **new** or **removed** IDs explicitly.

## Step 3 — Present the Output & STOP

Respond concisely (matching the user's language) with these exact 4 blocks:

1. **Detected Next Step:** active mode (`Phase NN` or `Task <slug>`), evidence found on disk (clickable `file://` links), and the exact next stage or pending SI.
2. **Full Live Model Table:** all models returned by `agy models` (`Family | Model ID | Display Name | Thinking Effort | Technical Profile & Best Fit`).
3. **Stage-by-Stage Recommendation Table:** highlight the **detected next step** first (plus remaining stages; when entering `Implementation`, map the actual SI items if the plan doc exists):

   | Stage | Complexity | Recommended Executor | Recommended Reviewer | Rationale |
   | :--- | :--- | :--- | :--- | :--- |
   | *(current stage highlighted in bold)* | Low / Medium / High / Critical | `<model-id>` | `<cross-family-model-id>` | Concrete reason tied to the actual scope |

   *(Remember: default to Helium, Hydrogen, Neon, and Sonnet; reserve Carbon/Opus for documented exceptions; pair different families for Executor vs. Reviewer.)*
4. **Command to Run Next:** print the exact command (e.g., `/research phase 03` or `/plan-context phase-03-hardening`) and **STOP** to let the user switch models or approve before running it.
