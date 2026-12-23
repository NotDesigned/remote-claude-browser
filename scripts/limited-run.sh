#!/bin/bash
# Every child shares a single cgroup budget and a single project maintenance lock.
set -euo pipefail
if [ "$#" -eq 0 ]; then echo 'usage: bash scripts/limited-run.sh command [args...]' >&2; exit 2; fi
# No test is heard: where these lead nowhere, a browser plays into nothing, at the usual pace.
export PULSE_SERVER=unix:/nonexistent PIPEWIRE_REMOTE=/nonexistent ALSA_CONFIG_PATH=/dev/null
if [ "${CLAUDE_LIMITED_TASK:-}" = 1 ]; then exec "$@"; fi
# The budget belongs to a host that installed deploy/remote/claude*.slice. Elsewhere, such as on a
# laptop or a CI runner, there is none to enforce.
if ! systemctl cat claude-maintenance.slice >/dev/null 2>&1; then
  export CLAUDE_LIMITED_TASK=1
  exec "$@"
fi
unit="claude-maintenance-$(date +%s)-$$"
exec systemd-run --quiet --wait --pipe --collect --service-type=exec \
  --unit="$unit" --slice=claude-maintenance.slice --working-directory="$PWD" \
  --property=CPUQuota=35% --property=CPUWeight=10 --property=Nice=15 \
  --property=MemoryHigh=800M --property=MemoryMax=960M --property=MemorySwapMax=128M \
  --property=IOWeight=10 --property=IOSchedulingClass=idle --property=TasksMax=256 \
  --property=KillMode=control-group --property=OOMPolicy=kill \
  --setenv=PATH="$PATH" --setenv=CLAUDE_LIMITED_TASK=1 \
  --setenv=NODE_OPTIONS=--max-old-space-size=512 --setenv=GOMAXPROCS=1 \
  --setenv=UV_THREADPOOL_SIZE=1 --setenv=npm_config_child_concurrency=1 \
  --setenv=npm_config_network_concurrency=2 \
  /usr/bin/flock --wait 300 /run/lock/claude-maintenance.lock "$@"
