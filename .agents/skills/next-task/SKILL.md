---
name: next-task
description: "Read-only workflow navigator for StreamTube. Trigger when the user asks 'próxima task', 'next task', 'qual o próximo passo', 'what is next', or invokes /next-task. Inspects repository artifacts to determine the exact next pipeline stage or Step Implementation (SI-NN.x), runs live 'agy models' (BypassSandbox: true), checks drift against models-reference.md, displays the full live model table and stage-by-stage Executor/Reviewer recommendations, prints the exact command to run next, and STOPS without modifying any files."
---

# Next Task Navigator (Read-Only)

Determine the exact next step in the StreamTube workflow, evaluate its real complexity, and present the live model table plus dynamic Executor/Reviewer recommendations before any work begins.

> **Hard rule:** This skill is **strictly read-only**. Never create branches, edit files, write artifacts, or execute the detected stage automatically.

## Step 1 — Detect Active Phase and Exact Next Step

Inspect the repository artifacts (read-only):

1. Check `INSTRUCTIONS.md` (active phase number — currently **Phase 03**).
2. Check `docs/decisions/` for `technical-decisions-phase-NN-*.md`.
3. Check `docs/phases/phase-NN-*/` for `context.md`, `validation.md`, `library-refs.md`, `phase-NN-*.md`, and `progress.md`.
4. If `validation.md` exists, inspect its verdict/status (`clean` vs `dirty`).
5. If `phase-NN-*.md` and/or `progress.md` exist, identify the first pending `SI-NN.x`.

Apply this deterministic ladder:

| Observed repository state | Next step | Command to run |
| :--- | :--- | :--- |
| No `docs/decisions/technical-decisions-phase-NN-*.md` | **Stage 1 — Research** | `/research phase NN` |
| Decisions exist, no `docs/phases/phase-NN-*/context.md` | **Stage 2 — Planning (`plan-context`)** | `/plan-context NN` |
| `context.md` exists, no `validation.md` | **Stage 2 — Planning (`plan-validate`)** | `/plan-validate NN` |
| `validation.md` has `status: dirty` | **Stage 2 — Planning (`plan-resolve`)** *(re-validate after)* | `/plan-resolve NN` |
| `validation.md` has `status: clean`, no `phase-NN-*.md` | **Stage 2 — Planning (`plan-build`)** | `/plan-build NN` |
| `phase-NN-*.md` exists, no `progress.md` or pending `SI-NN.x` | **Stage 3 — Implementation (`implement`)** | `/implement SI-NN.x` |
| All `SI-NN.x` complete | **Stage 4 — Closing** (Docker DoD, `CLAUDE.md`, `ACCEPTANCE_CHECKLIST.md`) | Manual closing / audit prompt |

Also read the brief phase scope bullets in `docs/project-plan.md` (and `INSTRUCTIONS.md` if applicable) so complexity ratings reflect the real task scope.

## Step 2 — Refresh Live Models (`agy models`)

1. Run `agy models` with **`BypassSandbox: true`** (inside the standard sandbox, `agy models` fails with `read-only file system` on `~/.gemini/antigravity-cli/installation_id`).
2. Read `.agents/workflow/models-reference.md` and check:
   - **15-day validity window:** if `Last updated` is older than 15 days (or missing), report it and offer to revalidate via `search_web` before recommending.
   - **Live drift:** compare every model ID from `agy models` against `models-reference.md`. Call out any **new** or **removed** IDs explicitly.

## Step 3 — Present the Output & STOP

Respond concisely (matching the user's language) with these exact 4 blocks:

1. **Detected Next Step:** active phase, evidence found on disk (clickable `file://` links), and the exact next stage or `SI-NN.x`.
2. **Full Live Model Table:** all models returned by `agy models` (`Family | Model ID | Display Name | Thinking Effort | Technical Profile & Best Fit`).
3. **Stage-by-Stage Recommendation Table:** highlight the **detected next step** first (plus remaining stages; when entering `Implementation`, map the actual `SI-NN.x` items if `phase-NN-*.md` exists):

   | Stage | Complexity | Recommended Executor | Recommended Reviewer | Rationale |
   | :--- | :--- | :--- | :--- | :--- |
   | *(current stage highlighted in bold)* | Low / Medium / High / Critical | `<model-id>` | `<cross-family-model-id>` | Concrete reason tied to the actual scope |

   *(Remember: default to Helium, Hydrogen, Neon, and Sonnet; reserve Carbon/Opus for documented exceptions; pair different families for Executor vs. Reviewer.)*
4. **Command to Run Next:** print the exact command (e.g., `/research phase 03`) and **STOP** to let the user switch models or approve before running it.
