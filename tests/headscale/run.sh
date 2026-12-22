#!/usr/bin/env bash
# Run on Linux with Docker Compose, /dev/net/tun and jq.
set -euo pipefail
cd "$(dirname "$0")"
export COMPOSE_PROJECT_NAME="mesh-test-$$"
dc() { docker compose "$@"; }
on() { dc exec -T "$@"; }

cleanup() {
  if (( $? != 0 )); then
    for peer in alice bob; do
      on "$peer" cat /tmp/mesh.log /tmp/model.log || true
      on "$peer" mesh-tool doctor || true
    done
  fi
  dc down --timeout 2 --volumes --rmi local
}
trap cleanup EXIT

# Bound readiness checks in the test only. Never retry a mutation.
await_ready() {
  local deadline=$((SECONDS + 30))
  until "$@"; do
    if (( SECONDS >= deadline )); then echo "Timed out: $*" >&2; return 1; fi
    sleep 1
  done
}

dc up --build -d
await_ready on control headscale health
user=$(on control headscale users create mesh -o json | jq -er .id)
key=$(on control headscale preauthkeys create --user "$user" --reusable -o json | jq -er .key)
for peer in alice bob; do
  on "$peer" tailscale up --login-server=http://control:8080 --auth-key="$key" --hostname="$peer" --accept-dns=false --timeout=20s
  on "$peer" mesh-tool init "$peer"
done
# Peer IPs can be reachable before Headscale reports the peer online.
online() {
  on "$1" tailscale status --json | jq -e '.Peer[].Online' >/dev/null
}
await_ready online alice
await_ready online bob
await_ready on alice tailscale ping --peerapi --timeout=15s --c 1 bob
await_ready on bob tailscale ping --peerapi --timeout=15s --c 1 alice
for peer in alice bob; do
  dc exec -d "$peer" sh -c 'node model.mjs >/tmp/model.log 2>&1 & exec mesh-tool serve >/tmp/mesh.log 2>&1'
done

# No manual discovery. Check each candidate against the other machine's own certificate.
pending() {
  on "$1" mesh-tool doctor | jq -e --arg peer "$2" \
    '(.hosts | length) == 1 and .pending[0].self == $peer' >/dev/null
}
await_ready pending alice bob
await_ready pending bob alice
approve() {
  local id pin
  read -r id pin < <(on "$2" mesh-tool doctor | jq -er --arg label "$2" '.certificates[] | select(.self==$label) | [.nodeId,.fingerprint] | @tsv')
  on "$1" mesh-tool approve "$id" "$pin" >/dev/null
}
approve alice bob
approve bob alice

connected() {
  on "$1" mesh-tool hosts | jq -e '(.hosts | length) == 2 and all(.hosts[]; .ok)' >/dev/null
}
await_ready connected alice
await_ready connected bob
on alice mesh-tool spawn bob receiver
on bob mesh-tool spawn alice sender
on alice mesh-tool deliver alice/sender start-test
received() {
  on alice mesh-tool read bob/receiver | grep -Fx 'agent: delivery-confirmed'
}
await_ready received
