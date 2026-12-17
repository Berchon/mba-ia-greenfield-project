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
                    "systemMessage": "Identify and activate relevant skills for this task."
                }
            }
        ]
    }))
else:
    print("{}")
'
