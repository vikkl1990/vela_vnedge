#!/bin/sh
# Restart the execution engine when it is running but no longer answering.
#
# systemd restarts the engine when its process exits. A process that hangs keeps its PID, so
# Restart= never fires and the desk stops scanning without any service looking failed. This asks
# the engine's own control socket for its readiness document once a minute and restarts the
# service after several consecutive failures. It never starts a stopped engine and never acts
# while the engine has only just started.
set -eu
UNIT=${VNEDGE_WATCHDOG_UNIT:-vnedge.service}
SOCK=${VNEDGE_WATCHDOG_SOCKET:-/opt/vnedge/data/engine-control.sock}
STATE=${VNEDGE_WATCHDOG_STATE:-/run/vnedge-watchdog/failures}
LIMIT=${VNEDGE_WATCHDOG_FAILURES:-4}
GRACE=${VNEDGE_WATCHDOG_GRACE_SEC:-180}

mkdir -p "$(dirname "$STATE")"
reset() { echo 0 >"$STATE"; }

# Stopped on purpose, starting or already being restarted: that is systemd's business, not ours.
[ "$(systemctl is-active "$UNIT" 2>/dev/null || true)" = active ] || { reset; exit 0; }

started=$(systemctl show "$UNIT" -p ActiveEnterTimestampMonotonic --value 2>/dev/null || echo 0)
uptime_us=$(awk '{printf "%d", $1 * 1000000}' /proc/uptime 2>/dev/null || echo 0)
if [ "$started" -gt 0 ] && [ "$uptime_us" -gt 0 ] && [ $(((uptime_us - started) / 1000000)) -lt "$GRACE" ]; then
  reset
  exit 0
fi

code=$(curl -s -o /dev/null -w '%{http_code}' -m 10 --unix-socket "$SOCK" http://engine/internal/bootstrap 2>/dev/null || true)
if [ "$code" = 200 ]; then
  reset
  exit 0
fi

n=$(($(cat "$STATE" 2>/dev/null || echo 0) + 1))
echo "$n" >"$STATE"
echo "vnedge-watchdog: engine did not answer (HTTP ${code:-none}), failure $n of $LIMIT"
if [ "$n" -ge "$LIMIT" ]; then
  echo "vnedge-watchdog: restarting $UNIT after $n consecutive failures"
  reset
  systemctl restart "$UNIT"
fi
