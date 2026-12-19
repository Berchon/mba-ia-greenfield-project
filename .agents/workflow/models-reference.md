# models-reference.md — Dynamic Model & Effort Reference

- **Last updated:** `2026-12-18`
- **Validity policy:** **15 days** (revalidate all models via web search after `2027-01-02`, or research immediately if `agy models` returns any unlisted model ID).
- **Dynamic source:** live `agy models` output executed on `2026-12-18` (`BypassSandbox: true`).

---

## 1. Complete Inventory of Available Models (`agy models`)

| Family | Model ID (`agy models`) | Display Name | Thinking Effort | Technical Profile & Best Fit |
| :--- | :--- | :--- | :--- | :--- |
| **Gemini Neon** | `gemini-4-neon-low` | Gemini Neon (Low) | Low | Fast execution, simple structural edits, formatting, and lightweight checks with low quota cost. |
| **Gemini Neon** | `gemini-4-neon-medium` | Gemini Neon (Medium) | Medium | Strong speed/quota/reasoning balance for structured extraction, porting rules/configs, and well-scoped tasks. |
| **Gemini Neon** | `gemini-4-neon-high` | Gemini Neon (High) | High | Engineering sweet spot for long sessions, technical decisions, detailed planning specs, NestJS modules, and tests. |
| **Gemini Neon** | `gemini-4-neon-xhigh` | Gemini Neon (XHigh) | XHigh | Extended Neon reasoning for complex cross-checks (e.g., 10GB multipart upload, FFmpeg worker, range streaming). |
| **Gemini Carbon** | `gemini-4-carbon-low` | Gemini Carbon (Low) | Low | Frontier reasoning with bounded thinking budget. |
| **Gemini Carbon** | `gemini-4-carbon-medium` | Gemini Carbon (Medium) | Medium | Balanced frontier model for deep architectural trade-offs and critical audits. |
| **Gemini Carbon** | `gemini-4-carbon-high` | Gemini Carbon (High) | High | Maximum Gemini depth for critical architecture decisions and high-risk end-to-end audits. |
| **Gemini Helium** | `gemini-helium-low` | Gemini Helium (Low) | Low | Ultra-fast, token-efficient successor to Hydrogen for simple edits and mechanical checks. |
| **Gemini Helium** | `gemini-helium-medium` | Gemini Helium (Medium) | Medium | Balanced fast execution engine (>40% fewer output tokens than Hydrogen); strong for well-scoped DTO/config/migration SIs and rapid iteration. |
| **Gemini Helium** | `gemini-helium-high` | Gemini Helium (High) | High | Default Helium tier; high efficiency for agentic terminal workflows, module implementation, and structured planning checks. |
| **Gemini Helium** | `gemini-helium-xhigh` | Gemini Helium (XHigh) | XHigh | Maximum Helium thinking budget for demanding multi-step execution at lower cost than frontier models. |
| **Gemini Hydrogen** | `gemini-4-hydrogen-low` | Gemini Hydrogen (Low) | Low | Ultra-fast and economical for mechanical boilerplate, simple scans, and repetitive edits. |
| **Gemini Hydrogen** | `gemini-4-hydrogen-medium` | Gemini Hydrogen (Medium) | Medium | Agile execution of well-defined checklists and straightforward DTO/migration/config SIs. |
| **Gemini Hydrogen** | `gemini-4-hydrogen-high` | Gemini Hydrogen (High) | High | Economical option for low-risk tasks requiring light logical checks. |
| **Gemini Hydrogen** | `gemini-4-hydrogen-xhigh` | Gemini Hydrogen (XHigh) | XHigh | Maximum reasoning within the lightweight family for high-volume structured checks. |
| **Orchestrator** | `gemini-pro-orchestrator-neon` | Orchestrator (Neon) | Managed (Neon plans + Hydrogen executes) | Hybrid multi-model flow: Neon plans/reads, Hydrogen executes mechanical edits. |
| **Orchestrator** | `gemini-pro-orchestrator` | Orchestrator (Carbon) | Managed (Carbon plans + Hydrogen executes) | Hybrid frontier planning (Carbon) with fast execution (Hydrogen). |
| **Claude Sonnet 5.5** | `claude-sonnet-5-5-low` | Claude Sonnet 5.5 (Low) | Low | Clean, fast writing and focused verification for straightforward tasks. |
| **Claude Sonnet 5.5** | `claude-sonnet-5-5-medium` | Claude Sonnet 5.5 (Medium) | Medium | Strong balance of technical precision, rule/contract adherence, and controlled quota for cross-family review. |
| **Claude Sonnet 5.5** | `claude-sonnet-5-5-high` | Claude Sonnet 5.5 (High) | High | High-rigor technical planning, NestJS/TypeScript architecture, and deep cross-family code/spec review at much lower quota cost than Opus. |
| **Claude Opus 5.5** | `claude-opus-5-5-low` | Claude Opus 5.5 (Low) | Low | High-level judgment and conciseness with constrained adaptive thinking. |
| **Claude Opus 5.5** | `claude-opus-5-5-medium` | Claude Opus 5.5 (Medium) | Medium | Anthropic recommended balanced Opus tier for subtle architectural bugs and strict specification audits. |
| **Claude Opus 5.5** | `claude-opus-5-5-high` | Claude Opus 5.5 (High) | High | Top Claude tier for high-risk critical audits or resolving deadlocks (highest quota usage; reserve for exceptional cases). |

*(All 23 model IDs above match the live `agy models` output from `2026-12-18` 1:1. Removed since `2026-12-17`: `gemini-pro-orchestrator-argon`. Added: `gemini-helium-{low,medium,high,xhigh}`.)*

---

## 2. Recommendation Guidelines (Quality vs. Pro Plan Quota)

1. **Baseline Budget Policy (Helium, Hydrogen, Neon, and Sonnet):**
   - Default to **Gemini Helium**, **Gemini Hydrogen**, **Gemini Neon**, and **Claude Sonnet 5.5** for Executor and Reviewer.
   - Prefer **Gemini Helium** over **Gemini Hydrogen** for new fast/token-efficient execution tasks (>40% fewer output tokens).
   - **Gemini Carbon** and **Claude Opus 5.5** are **strict exceptions** — recommend only when genuinely needed (e.g., Executor/Reviewer deadlock, high-risk final audit, or failure of Neon/Sonnet on a complex SI), always with explicit justification.
2. **Cross-Family Pairing (Executor vs. Reviewer):**
   - Pair different model families whenever possible (e.g., `gemini-4-neon-*` or `gemini-helium-*` Executor + `claude-sonnet-5-5-*` Reviewer) to eliminate correlated blind spots and Self-Evaluation Bias.
3. **Complexity-Based Escalation by Task Tier:**
   - **Low / Mechanical / Config / Boilerplate** (tooling, symlinks, entity/DTO/migration wiring): `gemini-helium-medium` or `gemini-4-neon-medium` (Executor) + `claude-sonnet-5-5-medium` (Reviewer).
   - **Medium** (`plan-context`, `plan-validate`, `plan-resolve`, CRUD/controller SIs): `gemini-4-neon-medium` / `gemini-helium-high` (Executor) + `claude-sonnet-5-5-medium` (Reviewer).
   - **High / Critical** (`research` decisions, `plan-build`, complex async flows such as 10GB presigned/multipart upload, queue + FFmpeg worker, HTTP `206` range streaming, final DoD audit): `gemini-4-neon-high` (or `xhigh` if needed) / `claude-sonnet-5-5-high` (Executor) + `claude-sonnet-5-5-high` / `gemini-4-neon-high` (Reviewer).
