#!/bin/sh
# Root supervises shutdown and network cleanup. The gateway, display and Chromium
# run in a second invocation as the unprivileged browser user.
set -eu

if [ "$(id -u)" = 0 ]; then
  # AliasMode personas' fonts are mounted at run time (compose.fingerprint.yml); cache them once
  # here, since the browsers see the font cache read-only.
  if [ -n "$(ls -A /usr/local/share/fonts/fingerprint 2>/dev/null)" ]; then
    fc-cache -s /usr/local/share/fonts/fingerprint ||
      echo "Could not cache the fingerprint fonts; browsers will scan them at each start." >&2
  fi
  if [ -n "${EGRESS_PROXY:-}" ]; then
    if [ "${EGRESS_POLICY:-on}" != on ]; then
      echo "EGRESS_PROXY needs EGRESS_POLICY=on: its firewall keeps pages from going around the proxy." >&2
      exit 1
    fi
    export EGRESS_TUNNEL=egress0
  else
    /opt/remote-browser/egress-tunnel.sh "$(id -u browser)" cleanup
  fi
  case ${EGRESS_POLICY:-on} in
    on)
      if ! /opt/remote-browser/server-egress.sh "$(id -u browser)"; then
        echo "Could not set the outbound firewall, so the browser will not start." >&2
        echo "The container needs NET_ADMIN; EGRESS_POLICY=off runs without the firewall." >&2
        exit 1
      fi
      ;;
    off) echo "EGRESS_POLICY=off: pages can reach this host's private networks." >&2 ;;
    *)
      echo "EGRESS_POLICY must be on or off" >&2
      exit 1
      ;;
  esac
  if [ -n "${EGRESS_PROXY:-}" ]; then
    if ! /opt/remote-browser/egress-tunnel.sh "$(id -u browser)"; then
      echo "Could not start the tunnel to EGRESS_PROXY, so the browser will not start." >&2
      exit 1
    fi
  fi
  runtime_pid=
  if [ "${MIRROR_PROFILE_EGRESS:-0}" = 1 ]; then
    # Root has CHOWN, not DAC_OVERRIDE: create its private persistent directory while it owns
    # the volume's top level, then immediately return the normal data directory to the gateway.
    chown root:root /data
    mkdir -p /data/runtime
    chown root:root /data/runtime
    chmod 0700 /data/runtime
    chown browser:browser /data
    mkdir -p /run/remote-browser
    node /app/dist/profile-broker.mjs &
    runtime_pid=$!
    tries=0
    until [ -S "${MIRROR_RUNTIME_SOCKET:-/run/remote-browser/runtime.sock}" ]; do
      if ! kill -0 "$runtime_pid" 2>/dev/null; then
        echo 'Profile network runtime could not start.' >&2
        exit 1
      fi
      tries=$((tries + 1))
      if [ "$tries" -gt 200 ]; then exit 1; fi
      sleep 0.1
    done
  fi
  # Only the root runtime retains upstream credentials; the gateway receives local endpoints.
  unset EGRESS_PROXY EGRESS_BOOTSTRAP_DNS EGRESS_TUNNEL
  chown browser:browser /data
  # Stay alive as PID 1 until the browser has stopped, then remove the tunnel's policy rules.
  gateway_pid=
  terminate_gateway() {
    trap '' TERM INT
    if [ -n "$gateway_pid" ]; then kill -TERM "$gateway_pid" 2>/dev/null || true; fi
  }
  trap terminate_gateway TERM INT
  setpriv --reuid=browser --regid=browser --clear-groups --inh-caps=-all "$0" "$@" &
  gateway_pid=$!
  # Every browser ends with the runtime and none can open without it, so its death stops the
  # container, and the restart policy brings both back. The shell's wait below reaps it.
  runtime_watch=
  if [ -n "$runtime_pid" ]; then
    (
      while kill -0 "$runtime_pid" 2>/dev/null; do sleep 1; done
      echo 'Profile network runtime stopped: stopping the server so that both start again.' >&2
      kill -TERM $$
    ) &
    runtime_watch=$!
  fi
  while :; do
    gateway_exit=0
    wait "$gateway_pid" || gateway_exit=$?
    if ! kill -0 "$gateway_pid" 2>/dev/null; then break; fi
  done
  browser_uid=$(id -u browser)
  pkill -TERM -u "$browser_uid" 2>/dev/null || true
  tries=0
  while pgrep -u "$browser_uid" >/dev/null && [ "$tries" -lt 50 ]; do
    tries=$((tries + 1)); sleep 0.1
  done
  pkill -KILL -u "$browser_uid" 2>/dev/null || true
  if [ -n "$runtime_pid" ]; then
    kill -TERM "$runtime_watch" 2>/dev/null || true
    kill -TERM "$runtime_pid" 2>/dev/null || true
    wait "$runtime_pid" 2>/dev/null || true
  fi
  if [ -r /tmp/egress-supervisor.pid ]; then
    tunnel_supervisor=$(cat /tmp/egress-supervisor.pid)
    kill -TERM "$tunnel_supervisor" 2>/dev/null || true
    tries=0
    while kill -0 "$tunnel_supervisor" 2>/dev/null && [ "$tries" -lt 60 ]; do
      tries=$((tries + 1)); sleep 0.1
    done
    /opt/remote-browser/egress-tunnel.sh "$browser_uid" cleanup
    echo 'Xray policy routing cleaned up.' >&2
  fi
  exit "$gateway_exit"
fi

umask 0077
mkdir -p "$HOME" "$CHROME_USER_DATA_DIR"
# Service processes use the configured zone; each Chrome receives the IANA zone detected through
# its own exit when it starts. Only service processes share /etc/localtime's writable target.
TZ=$(node /opt/remote-browser/timezone.mjs)
export TZ
# Only this container uses the profile, so a lock in it was left by a previous run. Chromium would
# take one from a container with another hostname to mean the profile is in use elsewhere.
for directory in "$CHROME_USER_DATA_DIR" "$CHROME_USER_DATA_DIR/browser-default"; do
  rm -f "$directory/SingletonLock" "$directory/SingletonSocket" "$directory/SingletonCookie"
done

display_number=${DISPLAY#:}
# Abstract sockets belong to the network namespace, which compose.hostnet.yml shares with the host.
# Chromium draws with its own SwiftShader, so GLX would only load Mesa's LLVM (about 45 MB). A black
# root leaves the unused screen as zero pages, which compressed swap stores for almost nothing.
# Every profile's Chrome, the default one's too, draws on a display of its own that the gateway
# starts at XVFB_SCREEN (browser/display.ts), so nothing draws here: it is kept small, since Xvfb
# holds its whole framebuffer from the start (a 12800x2880 screen is 141 MiB).
Xvfb "$DISPLAY" -screen 0 1280x800x24 -br -extension GLX \
  -nolisten tcp -nolisten local -noreset &
tries=0
until [ -S "/tmp/.X11-unix/X$display_number" ]; do
  tries=$((tries + 1))
  if [ "$tries" -gt 100 ]; then
    echo "Xvfb did not start" >&2
    exit 1
  fi
  sleep 0.1
done

# The gateway keeps about 130 MB live, but V8 sizes its heap from the host's memory and lets garbage
# pile up to several times that before a full collection. This has it collect once the heap is a third
# larger than what is used. --optimize-for-size saves 40 MB more, and makes all of the gateway's code
# take twice as long.
exec node --heap-growing-percent=30 dist/main.mjs
