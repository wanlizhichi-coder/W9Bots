#!/usr/bin/env bash
# Zero-Token summary aggregator for Chief of Staff morning briefing / on-demand status.
# Reads state/latest/*.json snapshots.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

python3 - "$BOT_DIR" <<'PY'
import json, sys
from pathlib import Path

bot_dir = Path(sys.argv[1])
latest_dir = bot_dir / "state/latest"
ops_path = latest_dir / "ops.json"
probe_path = latest_dir / "http-probe.json"

def load(p: Path):
    if not p.exists():
        return None
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        return None

ops = load(ops_path)
probe = load(probe_path)

lines = ["## Zero-Token Health Snapshots"]
if ops:
    d = ops.get("disk", {})
    cp = ops.get("cliproxy", {})
    badge = "OK" if ops.get("healthy") else "ALERT"
    lines.append(
        f"- **Ops [{badge}]** ({ops.get('host')}, {ops.get('timestamp', '')[:16]}Z): "
        f"Disk {d.get('free_gb')}GB free ({d.get('used_pct')}% used) | CLIProxy {'OK' if cp.get('ok') else 'DOWN'}"
    )
    for a in ops.get("alerts", []):
        lines.append(f"  - ⚠️ {a}")
else:
    lines.append("- **Ops [not run]**: No `state/latest/ops.json` yet — run `scripts/ops-check.sh`")

if probe:
    badge = "OK" if probe.get("healthy") else "ALERT"
    ep_str = " | ".join(
        f"{e['name']} {e['status']}({e['latency_ms']}ms)" for e in probe.get("endpoints", [])
    )
    lines.append(f"- **HTTP Probes [{badge}]** ({probe.get('timestamp', '')[:16]}Z): {ep_str}")
    for a in probe.get("alerts", []):
        lines.append(f"  - ⚠️ {a}")
else:
    lines.append("- **HTTP Probes [not run]**: No `state/latest/http-probe.json` yet — run `scripts/http-probe.example.sh`")

print("\n".join(lines))
PY
