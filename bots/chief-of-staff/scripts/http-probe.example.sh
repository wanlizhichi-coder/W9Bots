#!/usr/bin/env bash
# Zero-Token read-only HTTP health probe template.
# Configure targets via W9_PROBE_TARGETS="Name1=https://example.com/health,Name2=http://127.0.0.1:8319/health"
# Standard exit code: 0 = all healthy, 1 = any alert.
# Usage: http-probe.example.sh [--dry-run]
set -euo pipefail

DRY_RUN=0
if [[ "${1:-}" == "--dry-run" ]]; then DRY_RUN=1; fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
STATE_FILE="$BOT_DIR/state/latest/http-probe.json"
LOG_FILE="$BOT_DIR/logs/runs.jsonl"

python3 - "$DRY_RUN" "$STATE_FILE" "$LOG_FILE" <<'PY'
import json, os, subprocess, sys, time, urllib.error, urllib.request
from datetime import datetime, timezone
from pathlib import Path

dry_run = sys.argv[1] == "1"
state_file = Path(sys.argv[2])
log_file = Path(sys.argv[3])

raw_targets = os.environ.get("W9_PROBE_TARGETS", "Gateway=http://127.0.0.1:8319/health").strip()
targets = []
for item in raw_targets.split(","):
    item = item.strip()
    if not item:
        continue
    if "=" in item:
        name, url = item.split("=", 1)
        targets.append((name.strip(), url.strip()))
    else:
        targets.append((item, item))

now = datetime.now(timezone.utc)
try:
    host = subprocess.check_output(["scutil", "--get", "ComputerName"], text=True).strip()
except Exception:
    host = os.uname().nodename

endpoints = []
alerts = []

for name, url in targets:
    t0 = time.monotonic()
    status = None
    err = None
    try:
        req = urllib.request.Request(url, method="GET", headers={"User-Agent": "W9Bots-HealthCheck/1.0"})
        with urllib.request.urlopen(req, timeout=8) as resp:
            status = resp.status
    except urllib.error.HTTPError as e:
        status = e.code
        err = f"HTTP {e.code}"
    except Exception as e:
        err = str(e)
    latency_ms = int((time.monotonic() - t0) * 1000)
    ok = (status is not None and 200 <= status < 400 and latency_ms < 6000)
    endpoints.append({
        "name": name,
        "url": url,
        "status": status,
        "latency_ms": latency_ms,
        "ok": ok,
        "error": err,
    })
    if not ok:
        alerts.append(f"{name} alert: status={status} latency={latency_ms}ms err={err or 'slow'}")

result = {
    "check": "http-probe",
    "timestamp": now.isoformat(),
    "host": host,
    "healthy": len(alerts) == 0,
    "endpoints": endpoints,
    "alerts": alerts,
}

out = json.dumps(result, ensure_ascii=False, indent=2)
if dry_run:
    print(out)
else:
    state_file.parent.mkdir(parents=True, exist_ok=True)
    tmp = state_file.with_suffix(".tmp")
    tmp.write_text(out + "\n", encoding="utf-8")
    tmp.replace(state_file)
    log_file.parent.mkdir(parents=True, exist_ok=True)
    with log_file.open("a", encoding="utf-8") as f:
        f.write(json.dumps({
            "ts": result["timestamp"],
            "check": "http-probe",
            "host": host,
            "healthy": result["healthy"],
            "alerts": alerts,
        }, ensure_ascii=False) + "\n")
    print(json.dumps({"healthy": result["healthy"], "alerts": alerts}, ensure_ascii=False))

sys.exit(0 if result["healthy"] else 1)
PY
