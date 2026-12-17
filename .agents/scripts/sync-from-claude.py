#!/usr/bin/env python3
"""Synchronize Antigravity rules and pipeline subagents from .claude/ sources.

Reads `.claude/rules/*.md` and `.claude/agents/*.md` as the single source of truth
and generates `.agents/rules/*.md` and `.agents/plugins/streamtube-workflow/agents/*.md`
with Antigravity-compatible frontmatter while preserving bodies verbatim.

Antigravity-native files (such as `reviewer.md`) are preserved untouched.
Use `--check` to verify sync without modifying files.
"""

from __future__ import annotations

import argparse
import glob
import os
import re
import sys

CLAUDE_RULES_DIR = ".claude/rules"
AGENTS_RULES_DIR = ".agents/rules"
CLAUDE_AGENTS_DIR = ".claude/agents"
PLUGIN_AGENTS_DIR = ".agents/plugins/streamtube-workflow/agents"
NATIVE_PLUGIN_AGENTS = {"reviewer.md"}

AGENT_TOOL_NOTE = (
    "\n> **Antigravity tool mapping:** Use `read_file` for bounded reads and "
    "`run_command` strictly for read-only `grep`/`rg`/`find`/`stat` commands. "
    "Never modify files.\n"
)


def strip_yaml_quotes(value: str) -> str:
    value = value.strip()
    if len(value) >= 2 and (
        (value.startswith("'") and value.endswith("'"))
        or (value.startswith('"') and value.endswith('"'))
    ):
        inner = value[1:-1]
        if value.startswith("'"):
            return inner.replace("''", "'")
        return inner.replace('\\"', '"')
    return value


def yaml_double_quote(value: str) -> str:
    escaped = value.replace("\\", "\\\\").replace('"', '\\"')
    return f'"{escaped}"'


def split_frontmatter(content: str, path: str) -> tuple[str, str]:
    if not content.startswith("---\n"):
        raise ValueError(f"{path}: missing opening YAML frontmatter")
    end_idx = content.find("\n---\n", 4)
    if end_idx == -1:
        raise ValueError(f"{path}: missing closing YAML frontmatter")
    return content[4:end_idx], content[end_idx + 5 :]


def parse_rule_frontmatter(fm_text: str, path: str) -> tuple[list[str], str]:
    paths: list[str] = []
    description = ""
    in_paths = False

    for line in fm_text.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        if stripped.startswith("paths:"):
            in_paths = True
            continue
        if stripped.startswith("description:"):
            in_paths = False
            description = strip_yaml_quotes(stripped[len("description:") :])
            continue
        if in_paths and stripped.startswith("-"):
            raw_glob = stripped[1:].strip()
            paths.append(strip_yaml_quotes(raw_glob))
            continue
        in_paths = False

    if not paths:
        raise ValueError(f"{path}: missing 'paths' entries in frontmatter")
    if not description:
        raise ValueError(f"{path}: missing 'description' in frontmatter")
    return paths, description


def render_rule(src_path: str) -> str:
    with open(src_path, "r", encoding="utf-8") as f:
        content = f.read()
    fm_text, body = split_frontmatter(content, src_path)
    paths, description = parse_rule_frontmatter(fm_text, src_path)

    normalized_globs = [
        p if p.startswith("**/") else f"**/{p.lstrip('/')}" for p in paths
    ]
    globs_str = ", ".join(normalized_globs)

    new_fm = (
        "---\n"
        "trigger: glob\n"
        f"globs: {yaml_double_quote(globs_str)}\n"
        f"description: {yaml_double_quote(description)}\n"
        "---\n"
    )
    return new_fm + body


def render_agent(src_path: str) -> str:
    with open(src_path, "r", encoding="utf-8") as f:
        content = f.read()
    fm_text, body = split_frontmatter(content, src_path)

    m_name = re.search(r"^name:\s*(.+)$", fm_text, re.MULTILINE)
    m_desc = re.search(r"^description:\s*(.+)$", fm_text, re.MULTILINE)
    if not m_name or not m_desc:
        raise ValueError(f"{src_path}: missing 'name' or 'description'")

    agent_name = strip_yaml_quotes(m_name.group(1))
    agent_desc = strip_yaml_quotes(m_desc.group(1))

    new_fm = (
        "---\n"
        f"name: {agent_name}\n"
        f"description: {yaml_double_quote(agent_desc)}\n"
        "subagent: true\n"
        "mainAgent: false\n"
        "tools: [read_file, run_command]\n"
        "---\n"
    )

    lines = body.splitlines(keepends=True)
    out_lines: list[str] = []
    inserted = False
    for line in lines:
        out_lines.append(line)
        if not inserted and line.startswith("# "):
            out_lines.append(AGENT_TOOL_NOTE)
            inserted = True
    if not inserted:
        raise ValueError(f"{src_path}: missing H1 heading for Antigravity note")

    return new_fm + "".join(out_lines)


def sync_pair(
    expected_map: dict[str, str], dst_dir: str, native_keep: set[str], check_only: bool
) -> tuple[list[str], list[str]]:
    changed: list[str] = []
    orphans: list[str] = []

    os.makedirs(dst_dir, exist_ok=True)
    existing_files = {
        os.path.basename(p)
        for p in glob.glob(os.path.join(dst_dir, "*.md"))
        if os.path.basename(p) not in native_keep
    }
    expected_names = set(expected_map.keys())

    for orphan in sorted(existing_files - expected_names):
        orphan_path = os.path.join(dst_dir, orphan)
        orphans.append(orphan_path)
        if not check_only:
            os.remove(orphan_path)

    for filename, expected_content in sorted(expected_map.items()):
        dst_path = os.path.join(dst_dir, filename)
        current_content = None
        if os.path.isfile(dst_path):
            with open(dst_path, "r", encoding="utf-8") as f:
                current_content = f.read()
        if current_content != expected_content:
            changed.append(dst_path)
            if not check_only:
                with open(dst_path, "w", encoding="utf-8") as f:
                    f.write(expected_content)
                os.chmod(dst_path, 0o644)
        elif not check_only:
            os.chmod(dst_path, 0o644)

    return changed, orphans


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Sync .claude/rules and .claude/agents into .agents/."
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help="Verify sync without modifying files (exit 1 on drift).",
    )
    args = parser.parse_args()

    rule_sources = sorted(glob.glob(os.path.join(CLAUDE_RULES_DIR, "*.md")))
    agent_sources = sorted(glob.glob(os.path.join(CLAUDE_AGENTS_DIR, "*.md")))

    expected_rules = {os.path.basename(p): render_rule(p) for p in rule_sources}
    expected_agents = {os.path.basename(p): render_agent(p) for p in agent_sources}

    changed_rules, orphan_rules = sync_pair(
        expected_rules, AGENTS_RULES_DIR, set(), args.check
    )
    changed_agents, orphan_agents = sync_pair(
        expected_agents, PLUGIN_AGENTS_DIR, NATIVE_PLUGIN_AGENTS, args.check
    )

    all_changed = changed_rules + changed_agents
    all_orphans = orphan_rules + orphan_agents

    if args.check:
        if all_changed or all_orphans:
            for p in all_changed:
                print(f"OUT OF SYNC: {p}", file=sys.stderr)
            for p in all_orphans:
                print(f"ORPHAN: {p}", file=sys.stderr)
            return 1
        print(
            f"IN SYNC: {len(expected_rules)} rules and {len(expected_agents)} pipeline agents match .claude/."
        )
        return 0

    print(
        f"Synced {len(expected_rules)} rules and {len(expected_agents)} pipeline agents "
        f"({len(all_changed)} updated, {len(all_orphans)} removed)."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
