# pi-rex-mesh

[Pi](https://pi.dev) and Codex peers can discover, message, inspect and launch one another. Each host owns its local registry, sockets and inboxes. No central coordinator is needed.

| Choice | Options | Default |
| --- | --- | --- |
| Transport between machines | Rex remote execution or direct TLS over Tailscale | Rex |
| Launcher on the target machine | Rex tab or detached tmux session | Rex |
| Harness inside the terminal | Pi extension or Codex worker | Pi |

```sh
mesh-tool spawn --transport tailscale --launcher tmux --harness codex desktop reviewer '~'
mesh-tool spawn --transport rex --launcher tmux --harness pi desktop helper '~'
mesh-tool --transport tailscale list
mesh-tool --transport tailscale read desktop/reviewer 5
```

The spawn transport carries the request and becomes the new agent's outbound transport. Peers using different transports can reply to each other when their host labels agree. Local delivery uses the same filesystem and socket path for both. A successful launch returns a terminal handle and a matching live registration ID. On timeout, inspect the terminal before retrying. A delayed process may still start.

## Transport and launcher settings

Choose `--transport` before the command or within the spawn options. For existing sessions launch `MESH_TRANSPORT=tailscale pi` or `mesh-tool --transport tailscale codex reviewer`. In `~/.rex-mesh/mesh.json`, optional `transport` and `launcher` set defaults. Put them alongside the existing `self` and `routes` fields. The transport flag overrides the environment, which overrides the config. The launcher flag overrides the config. The caller chooses the target launcher. A request never silently fails over to another transport or retries a spawn.

**tmux** runs on a dedicated socket called `rex-mesh`. Use the attach command printed by spawn on the receiving computer. For example, `tmux -L rex-mesh attach -t mesh-reviewer`. Detach with Ctrl+B then D. Use `tmux -L rex-mesh ls` to list sessions or type `/quit` in the agent to exit. Detached sessions can survive terminal disconnections but do not automatically restart after reboot.

**Rex** uses a hidden terminal for remote operations. The Rex launcher opens a tab in the receiving computer's local `mesh-agents` session. A direct request with the Rex launcher uses Rex only for the terminal. A direct request with tmux needs no Rex installation. `mesh-tool sync` uses Rex. Tailscale discovery and local installation work independently of Rex.

## Install

Use macOS or Linux with **Node.js 22.13+**, Rex or tmux, Pi or Codex, `tar` and `base64`. Make sure `node`, the desired harness CLI and the chosen launcher are on PATH in the receiving service or Rex shell. Use a recent Pi with TypeBox and the `agent_settled` extension event. The core uses Node built-ins and Pi's extension loader; no `npm install` is needed.

**Trust boundary** — Only enroll computers you trust with shell access. By default a trusted peer can inspect recent conversations, wake agents and launch processes in arbitrary working directories. Rex uses its own access controls. Tailscale lets you restrict which mesh operations each peer can request. Sending instructions to an agent can still trigger its tools.

```sh
git clone https://github.com/dwijenchawra/pi-rex-mesh.git
cd pi-rex-mesh
./install.sh --dry-run
./install.sh
export PATH="$HOME/.rex-mesh/bin:$PATH"
mesh-tool version
```

Use the Rex setup below for an existing Rex network. For direct connections, follow the Tailscale setup on each host. The installer leaves runtime configuration local.

Start `pi` in a Rex tab, or run `/reload` in an existing session. Ask Pi to **list agents**. For a predictable name, start it as `PI_MESH_NAME=planner pi`. Otherwise the agent follows its Pi session or Rex tab name. You can ask it to rename itself later.

### Add a second machine with Rex

Configure Rex so each machine can reach the other, using consistent labels, including a label for the local host. Check `mesh-tool hosts` on the source. For a peer named `worker`:

```sh
rex -S worker whoami --json
mesh-tool sync worker
```

Start or reload Pi on `worker`. Verify with `mesh-tool list`. Alternatively, clone and run the installer independently on both machines. There is no permanent primary node.

```sh
mesh-tool spawn worker reviewer '~' 'Review the current project instructions and summarize them.'
mesh-tool list
mesh-tool deliver worker/reviewer 'What did you find?'
```

`deliver` returns a queue receipt. The CLI sender `mesh-tool` cannot receive replies. For two-way conversations, use agent tools. Prefer `host/name` to avoid a mesh-wide lookup. Use `mesh-tool deliver --id ticket-42 worker/reviewer "Check the build"` to retry the same message safely. IDs are scoped to a sender and receiving session. Reusing an ID with different text fails.

### Discover peers over Tailscale

Install the native Tailscale CLI and OpenSSL on every host. Each needs a local Tailscale IPv4 address and inbound access from intended peers on TCP 47639 for mutual TLS and 47640 for discovery. Limit both ports with tailnet policy. No public listener or central coordinator is required.

On each new machine, choose a unique label. `init` writes a new `~/.rex-mesh/mesh.json` with Tailscale and tmux defaults. If you already have a configuration, preserve it and set `self` to the existing mesh label.

```sh
mesh-tool init worker
mesh-tool doctor
mesh-tool service install
mesh-tool discover
```

1. The service subscribes to the Tailscale LocalAPI event stream using `tailscale debug watch-ipn --initial-status --peer-changes --peer-patches=false`. Use a client that supports these options. On startup and relevant changes it reads `tailscale status --json` to reconcile the inventory. It asks eligible online peers for `GET /v1/identity` over the private tailnet. This endpoint exposes only a public certificate, device ID, label and IP. Both ends check the peer with `tailscale whois --json`. By default, only untagged devices with the same owner qualify.
2. Compare the pending fingerprint and device ID with the remote computer's own entry in `mesh-tool doctor` through a trusted channel. Run `mesh-tool approve NODE_ID SHA256_FINGERPRINT` with those exact values. Repeat on the other end. Approval fetches the current advertisement again. Each communicating pair needs reciprocal trust.
3. Listeners watch the enrollment directory and reload pins when the file changes. Run `mesh-tool --transport tailscale hosts` to check connectivity. The stable Tailscale ID follows address changes. Reusing an IP or changing a certificate cannot silently replace an enrolled identity.
4. For optional automatic enrollment, set `"autoEnrollTag": "tag:mesh"` on participating hosts and apply that restricted tag to those devices in Tailscale. Anyone able to grant the tag can authorize new mesh peers. Losing the tag blocks access for tag-enrolled peers. Leave this setting absent for manual approval.
5. To restrict inbound direct operations, add e.g. `"permissions": {"worker": ["list", "read"]}`. With this field present, unlisted hosts have only authenticated ping access. Available grants are `list`, `read`, `deliver` and `spawn`. Even `list` can reveal tasks and recent replies. Restart the service after changing configuration.

`mesh-tool service install` manages a user LaunchAgent on macOS or a systemd user unit on Linux. Use `mesh-tool service status`, `restart` or `remove` as needed. `mesh-tool serve` runs in the foreground. `mesh-tool doctor` reports reachability and certificates with fewer than 30 days remaining. Certificates last one year. Renewal is manual.

To revoke a peer, remove any automatic enrollment tag first, then remove its object from `~/.rex-mesh/mesh/tailnet/peers.json` on every other host. To rotate a certificate, stop the affected service with `mesh-tool service remove`, move its `private.pem` and `public.pem` together to a secure backup, and move its `peers.json` aside. Revoke the previous pin on other machines. Run `doctor`, reinstall the service and reapprove the affected pairs. Never transfer private keys between hosts.

### Event delivery and recovery

- At startup the listener announces itself to eligible online devices through the identity request. The receiving service verifies the device, then requests its identity without echoing the announcement. This covers starting mesh on a device that was already online. An announcement cannot approve a pin.
- The mesh has no periodic discovery, inbox scans, registry heartbeat or dashboard refresh. Peer events trigger reconciliation. Enrollment file changes trigger a listener refresh. Registered direct hosts send authenticated registry change notices so a local `master` dashboard can refresh. Rex-only dashboards refresh on local changes, messages and settled turns.
- Agents check their inbox on startup and use socket notifications and filesystem watches thereafter. Launchers wait for matching registration events. Hidden Rex commands wait for `terminal.child_exited`. Timeouts bound individual requests and waits. Short debounce timers combine bursts of changes.
- If the LocalAPI stream or service watcher fails, the service exits. The installed supervisor restarts it with a fresh snapshot. Restart a foreground `mesh-tool serve` manually. If both a socket notification and a filesystem event are silently lost, delivery may wait until the next wake or agent restart. Use `mesh-tool discover` to refresh discovery on demand.
- For an upgrade from v22, restart the service and existing workers and reload Pi to retire any old timers.

### Pi tools

| Tool | Action |
| --- | --- |
| `list_agents` | List agents, their tasks, latest replies and unreachable hosts |
| `send_message` | Queue a message for a live agent, waking it if idle |
| `read_agent` | Read recent prompts, replies and tool activity |
| `spawn_agent` | Start a named agent with optional `harness`, `launcher`, and `transport` |
| `rename_self` | Pin a mesh name for this session |

## Codex workers and mixed sessions

Use a Codex CLI with app-server dynamic tool support (tested with 0.177.1 and 0.177.4). Run `codex login status` on the target first. Pi's provider login is separate. The shared installation directory stays at `~/.rex-mesh` even on Codex-only machines.

```sh
# Start a dedicated Codex worker in this terminal. Type a prompt or /quit.
mesh-tool codex reviewer

# From another terminal, start either harness in a Rex tab.
mesh-tool spawn --harness codex worker engineer '~' 'List mesh agents.'
mesh-tool spawn --harness pi worker checker '~' 'List mesh agents.'
mesh-tool list
mesh-tool read worker/engineer 10
```

Only explicitly launched Codex workers join. Each runs its own local `codex app-server` over stdio, owns one thread, and exposes five tools inside that thread: `mesh_list_agents`, `mesh_send_message`, `mesh_read_agent`, `mesh_spawn_agent`, and `mesh_rename_self`. The worker runs a line-oriented terminal and does not attach to other CLI, app or editor sessions. No global MCP configuration is required. This uses experimental app-server APIs. Restart the worker after upgrades.

The default Codex sandbox is read-only. A host owner can set `"codexSandbox": "workspace-write"` in that host's `~/.rex-mesh/mesh.json` to enable workspace edits for new workers. The adapter refuses interactive approval requests. Mesh tools still have access to trusted peers, including cross-host spawning. Treat every sender as trusted. Never use this mesh as a security boundary.

A Codex worker serializes messages behind the current turn. The adapter removes an inbox file after Codex accepts a turn. Unaccepted input stays on disk until another wake or explicit recovery. A stopped worker leaves its thread and normalized history on disk. A replacement gets a fresh ID. To replay unaccepted messages, run `mesh-tool pending` on the original computer, start a replacement with the same name, harness and working directory, then run `mesh-tool recover OLD_ID NAME` there. Recovery does not resume a Codex thread. `mesh-tool read` exposes user and assistant text, tool names and errors from that worker, excluding internal reasoning. Agent names must be unique on a host. Use the full `host/name` when multiple hosts have the same name.

If Rex address books differ, put a `routes` object mapping mesh labels to existing Rex endpoints and a `self` label in each machine's `~/.rex-mesh/mesh.json`. Routes override host discovery. This file stays local and is never synced. Run `mesh-tool hosts` to refresh the cache.

### Manual interoperability test

1. Start one Pi peer and one Codex worker under unique names. Confirm both `harness` fields with `mesh-tool list`.
2. Ask Pi to send Codex a unique token and request an echo through `mesh_send_message`. End the turn. Check the returned message with `mesh-tool read`.
3. Reverse the roles with another token. Ask each peer to spawn the other harness. Verify the returned registration IDs against `mesh-tool list`.
4. Exit the temporary peers and check that their names disappear from the list.

## Updates and removal

When upgrading v20, run `./install.sh --dry-run` and inspect the plan. Installation moves the managed mesh directory, CLI and configuration from `~/.pi/agent` to `~/.rex-mesh` and leaves compatibility links. The Pi extension stays in `~/.pi/agent/extensions`. Existing keys, session data, routes and inboxes move with the installation. Conflicting paths stop migration. Keep all hosts on the same version. On each direct host run `mesh-tool service install` again to update its service paths, then `mesh-tool doctor`. The first refresh associates legacy pins with visible Tailscale IDs using their previous addresses. Check the reported identities and resolve missing or reassigned addresses before migration.

```sh
git pull --ff-only
./install.sh
mesh-tool sync worker     # one named peer
mesh-tool sync            # all other configured Rex hosts
./uninstall.sh --dry-run
./uninstall.sh            # local only; repeat on other hosts as needed
```

- Sync is **explicit**. Listing agents does not distribute code or turn on Tailscale. Sync ships the installed files, not the checkout, and skips peers with the same or a higher `mesh/VERSION`. `--force` permits downgrades and replacement of modified files. Review targets first.
- Installation records hashes in `~/.rex-mesh/mesh/installed.json`. Conflicting unmanaged files or local edits stop installation or removal. Inspect first; `./install.sh --force` can migrate an older manual install. Replaced and removed files are backed up under `mesh/backups/`. A backup is not automatically restored by uninstall.
- Restart Pi or run `/reload` after changes. Uninstall does not stop running agents, remove runtime data or modify Rex configuration. An installed peer can reinstall the package if explicitly synced to this host.
- Local installs honor `PI_CODING_AGENT_DIR`. Remote operations assume the default `~/.rex-mesh` on the target. Long socket paths use a random short path under `/tmp`. A failed socket bind stops registration.
- This package excludes Slack, journal tooling, personal Rex menus, credentials, transcripts and host configuration. No `master` agent is required.

## Internals

`mesh/core` handles routing, registration, launch reservations and durable delivery. `mesh/transports` implements Rex and direct Tailscale transport. `mesh/launchers` opens terminals. `mesh/harnesses` builds commands and normalizes transcripts. `extensions/pi-mesh.ts` owns the Pi lifecycle. `mesh/worker.mjs` manages the Codex inbox and `mesh/codex.mjs` drives app-server. `mesh/install.mjs` defines the sync allowlist.

Protocol v1 uses bounded JSON requests over mutual TLS. Each agent instance has a registry entry and Unix socket. A sender stages the message, records a receipt, then atomically publishes it before signaling the socket. A retry can complete an interrupted publish. Receipt files persist under `mesh/receipts`. A receipt confirms queueing only. An interrupted turn may replay. Sending to an offline agent fails.

## Development

```sh
node --test mesh/ipc.test.mjs tests/*.test.mjs
sh tests/package.sh
```

The transport tests use a local TLS server and temporary identities. The harness tests cover command selection, queue ordering, sender identity, transcript parsing and a simulated Codex stdio protocol. The IPC tests load the extension with a stub Pi API. The package test runs the real installer, CLI and remote payload against a fake Rex in temporary home directories, including a path with spaces. Neither test needs a live agent. Bump `mesh/VERSION` for each distributed release; it is installed last.
