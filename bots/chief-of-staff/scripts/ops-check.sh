#!/usr/bin/env bash
# Zero-Token deterministic ops health check (standard exit code: 0 = healthy, 1 = alert).
# Checks: Volume free space, CLIProxyAPI (:8317), optional process check, and T3 peer_environment_links expiry.
#
# Env overrides:
#   W9_CLIPROXY_HOST   (default: 127.0.0.1)
#   W9_CLIPROXY_PORT   (default: 8317)
#   W9_REQUIRED_PROC   (optional process pattern to verify via pgrep -if, e.g. "mihomo")
#
# Usage: ops-check.sh [--dry-run]
set -euo pipefail

DRY_RUN=0
if [[ "${1:-}" == "--dry-run" ]]; then DRY_RUN=1; fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
STATE_FILE="$BOT_DIR/state/latest/ops.json"
LOG_FILE="$BOT_DIR/logs/runs.jsonl"

python3 - "$DRY_RUN" "$STATE_FILE" "$LOG_FILE" <<'PY'
import json, os, shutil, socket, sqlite3, subprocess, sys
from datetime import datetime, timezone
from pathlib import Path

dry_run = sys.argv[1] == "1"
state_file = Path(sys.argv[2])
log_file = Path(sys.argv[3])

now = datetime.now(timezone.utc)
alerts = []

def run_cmd(cmd):
    try:
        return subprocess.check_output(cmd, text=True, stderr=subprocess.DEVNULL).strip()
    except Exception:
        return ""

host = run_cmd(["scutil", "--get", "ComputerName"]) or os.uname().nodename

# 1. Disk check (/System/Volumes/Data on macOS, or /)
vol = "/System/Volumes/Data" if os.path.exists("/System/Volumes/Data") else "/"
usage = shutil.disk_usage(vol)
free_gb = round(usage.free / (1024 ** 3), 1)
used_pct = round((usage.used / usage.total) * 100, 1)
if free_gb < 30 or used_pct >= 90.0:
    alerts.append(f"Disk alert: {vol} only {free_gb} GB free ({used_pct}% used)")

# 2. CLIProxyAPI reachability check
cliproxy_host = os.environ.get("W9_CLIPROXY_HOST", "127.0.0.1").strip() or "127.0.0.1"
cliproxy_port = int(os.environ.get("W9_CLIPROXY_PORT", "8317"))
cliproxy_ok = False
try:
    with socket.create_connection((cliproxy_host, cliproxy_port), timeout=3):
        cliproxy_ok = True
except Exception:
    cliproxy_ok = False
if not cliproxy_ok:
    alerts.append(f"CLIProxyAPI unreachable: {cliproxy_host}:{cliproxy_port}")

# 3. Optional process check
required_proc = os.environ.get("W9_REQUIRED_PROC", "").strip()
proc_ok = True
if required_proc:
    proc_pids = run_cmd(["pgrep", "-if", required_proc])
    proc_ok = bool(proc_pids)
    if not proc_ok:
        alerts.append(f"Required process not running: {required_proc}")

# 4. T3 peer_environment_links expiration check (read-only sqlite, alert if <= 7 days remaining)
peer_links = []
db_path = Path.home() / ".t3/userdata/statev2.sqlite"
if db_path.exists():
    try:
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=3.0)
        for label, expires_at, last_error in conn.execute(
            "SELECT label, expires_at, last_error FROM peer_environment_links"
        ):
            days_left = None
            if expires_at:
                try:
                    exp_dt = datetime.fromisoformat(expires_at.replace("Z", "+00:00"))
                    days_left = round((exp_dt - now).total_seconds() / 86400.0, 2)
                except Exception:
                    pass
            peer_links.append({
                "label": label,
                "expires_at": expires_at,
                "days_left": days_left,
                "last_error": last_error,
            })
            if days_left is not None and days_left <= 7.0:
                status_txt = f"expired ({days_left}d)" if days_left <= 0 else f"expires in {days_left}d"
                alerts.append(f"T3 peer link warning: {host} -> {label} {status_txt}")
            if last_error:
                alerts.append(f"T3 peer link error: {host} -> {label}: {last_error}")
        conn.close()
    except Exception as e:
        alerts.append(f"peer_environment_links read error: {e}")

result = {
    "check": "ops",
    "timestamp": now.isoformat(),
    "host": host,
    "healthy": len(alerts) == 0,
    "disk": {"volume": vol, "free_gb": free_gb, "used_pct": used_pct},
    "cliproxy": {"target": f"{cliproxy_host}:{cliproxy_port}", "ok": cliproxy_ok},
    "required_proc": {"name": required_proc or None, "ok": proc_ok},
    "peer_links": peer_links,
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
            "check": "ops",
            "host": host,
            "healthy": result["healthy"],
            "alerts": alerts,
        }, ensure_ascii=False) + "\n")
    print(json.dumps({"healthy": result["healthy"], "alerts": alerts}, ensure_ascii=False))

sys.exit(0 if result["healthy"] else 1)
PY
