---
name: simplify
description: Reviews recently changed code and applies meaningful improvements in code reuse, quality, simplicity, maintainability, and performance. Respects all applicable project instruction files. Use after implementing a feature, fixing a bug, or modifying code.
---

# Simplify

Review recently modified code and apply meaningful improvements without changing its intended behavior.

## 1. Identify the Scope

- Inspect `git status` and `git diff`.
- Include staged, unstaged, and untracked files relevant to the current task.
- Identify files modified during the current task.
- Do not assume all existing modifications belong to the current task.
- If the working tree is clean, ask which files or changes should be reviewed.
- Avoid reviewing unrelated code unless necessary to understand the implementation.

## 2. Read Project Instructions

Before reviewing code, identify and read all applicable project instruction files.

Recognize instruction files by their purpose, not only by their filename. Common examples include:

- `CLAUDE.md`
- `AGENTS.md`
- `GEMINI.md`
- `GEMINI-*.md`
- Other Markdown files containing persistent instructions for AI coding agents.

Search the project root and relevant subdirectories.

Apply instruction hierarchy:
- Read root-level instructions first.
- Read more specific instructions applicable to modified files.
- Resolve conflicts according to the project's documented conventions and the relevant agent's instruction hierarchy.
- Do not assume that similarly named files have identical contents.

Respect documented architectural decisions, coding standards, testing requirements, dependencies, and implementation constraints.

### Instruction File Duplication

If multiple instruction files contain duplicated or conflicting information:

- Identify duplicated content and inconsistencies.
- Evaluate whether centralization would improve maintainability.
- Suggest a shared instruction file and agent-specific references when appropriate.
- Consider symbolic links only when compatibility with all relevant tools is verified.
- Never create, replace, or delete instruction files or symbolic links as part of a normal simplification task.
- Present structural improvements as recommendations requiring explicit user approval.

## 3. Review for Improvements

Perform three independent reviews. When the environment supports parallel agents, delegate each review separately.

### Review A: Code Reuse

- Identify duplicated logic.
- Look for existing utilities, functions, and abstractions that should be reused.
- Identify repeated business rules.
- Avoid introducing abstractions that add unnecessary complexity.

### Review B: Code Quality

- Identify unnecessarily complex logic and control flow.
- Remove redundant conditions, variables, and operations.
- Improve naming and readability.
- Identify unnecessary nesting and excessive responsibilities.
- Follow existing project conventions and architecture.
- Avoid overengineering.

### Review C: Efficiency

- Identify unnecessary allocations, copying, and repeated computations.
- Evaluate algorithms and data structures.
- Identify avoidable database queries and I/O operations.
- Investigate measurable performance inefficiencies.
- Avoid premature optimization.

Each review must focus on meaningful improvements and provide concrete evidence or reasoning.

## 4. Consolidate Findings

- Combine findings from the three reviews.
- Remove duplicate recommendations.
- Resolve conflicting suggestions.
- Prioritize improvements by impact and risk.
- Ignore suggestions that do not provide meaningful benefits.
- Preserve the original implementation when no worthwhile improvement exists.

## 5. Apply Improvements

- Apply meaningful improvements directly.
- Prefer straightforward solutions over clever abstractions.
- Preserve public interfaces and expected behavior.
- Follow project instructions and established architecture.
- Avoid unrelated refactoring.
- Do not add dependencies unless strictly necessary.
- Do not weaken validation or error handling to reduce code.
- Do not sacrifice readability for fewer lines.
- Do not modify project instruction files unless explicitly requested.

## 6. Validate Changes

- Run relevant unit tests and other available checks.
- Inspect the resulting diff.
- Verify that no unrelated changes were introduced.
- Check that the improvements preserve expected behavior.
- Fix regressions introduced by the simplification.
- If a test cannot be executed, explain why.

## 7. Report Results

Provide a concise summary containing:

1. Files reviewed.
2. Project instruction files considered.
3. Improvements applied and their rationale.
4. Tests and checks executed, including results.
5. Relevant issues intentionally left unchanged.
6. Suggestions for consolidating duplicated instruction files, if applicable.

If no meaningful improvements are found, explicitly report that the implementation is already sufficiently simple.

Do not commit changes.
