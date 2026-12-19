#!/usr/bin/env bash
set -euo pipefail

python3 -c '
import json, sys

try:
    data = json.load(sys.stdin)
except Exception:
    print("{}")
    sys.exit(0)

if data.get("invocationNum", -1) == 0:
    print(json.dumps({
        "injectSteps": [
            {
                "systemMessage": {
                    "systemMessage": "Identify and activate relevant skills for this task. For \"próxima task\" / \"next task\" triggers, run the next-task skill (read-only: detect next step, run `agy models` with BypassSandbox: true, compute dynamic recommendations by real task complexity, and stop). After completing any pipeline stage (/research, /plan-*, /implement, closing), follow .agents/workflow/WORKFLOW_RULES.md §5–§6: on code stages run `simplify` + re-test first, then invoke the independent Reviewer until APPROVED (max 3 rounds; escalate if unresolved)."
                }
            }
        ]
    }))
else:
    print("{}")
'
