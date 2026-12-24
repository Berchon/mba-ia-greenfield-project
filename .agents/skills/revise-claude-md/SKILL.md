---
name: revise-claude-md
description: Review the current development session and propose concise improvements to project instruction files, including GEMINI.md, AGENTS.md and CLAUDE.md.
---

# Revise Project Instructions

Review the current session for learnings that would help future AI coding assistant sessions work more effectively in this codebase.

## Step 1: Reflect

Identify useful context discovered during this session:

- Bash commands that were used or discovered
- Code style patterns followed
- Testing approaches that worked
- Environment or configuration quirks
- Warnings or recurring gotchas

Only include reusable information likely to help future sessions.

## Step 2: Find Instruction Files

Search the project for:

- GEMINI.md
- AGENTS.md
- CLAUDE.md
- .claude.local.md

Use the most specific applicable instruction file.

Decide where each addition belongs:

- GEMINI.md: Gemini and Antigravity-specific project context
- AGENTS.md: Shared instructions for AI coding agents
- CLAUDE.md: Claude Code-specific project context
- .claude.local.md: Personal or local-only Claude Code context

Do not create duplicate instructions unnecessarily.
Do not modify files outside the current project.

## Step 3: Draft Additions

Keep additions concise: one line per concept whenever possible.

Preferred format: command or pattern followed by a brief description.

Avoid:

- Verbose explanations
- Obvious information
- One-off fixes unlikely to recur
- Duplicating existing instructions
- Speculative or unverified conclusions

Preserve the language and conventions already used in each instruction file.

## Step 4: Show Proposed Changes

For each proposed addition, present:

### Update: ./path/to/instruction-file

**Why:** One-line reason.

Show the proposed changes as a unified diff, including additions, modifications or removals.

## Step 5: Apply with Approval

Ask the user whether they want to apply the proposed changes.

Only edit files explicitly approved by the user.

If the user does not approve, do not modify anything.

After applying approved changes, summarize exactly which files were modified.