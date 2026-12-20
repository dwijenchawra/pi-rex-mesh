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

The spawn transport carries the request and becomes the new agent's outbound transport. Peers using different transports can reply to each other when their host labels agree. Local delivery uses the same filesystem and socket path for both. A launch returns a terminal handle. Check registration with `list` before sending work.

## Transport and launcher settings

Choose `--transport` before the command or within the spawn options. For existing sessions launch `MESH_TRANSPORT=tailscale pi` or `mesh-tool --transport tailscale codex reviewer`. In `~/.pi/agent/mesh.json`, optional `transport` and `launcher` set defaults. Put them alongside the existing `self` and `routes` fields. The transport flag overrides the environment, which overrides the config. The launcher flag overrides the config. The caller chooses the target launcher. A request never silently fails over to another transport or retries a spawn.

**tmux** runs on a dedicated socket called `rex-mesh`. Use the attach command printed by spawn on the receiving computer. For example, `tmux -L rex-mesh attach -t mesh-reviewer`. Detach with Ctrl+B then D. Use `tmux -L rex-mesh ls` to list sessions or type `/quit` in the agent to exit. Detached sessions can survive terminal disconnections but do not automatically restart after reboot.

**Rex** uses a hidden terminal for remote operations. The Rex launcher opens a tab in the receiving computer's local `pi-agents` session. A direct request with the Rex launcher uses Rex only for the terminal. A direct request with tmux needs no Rex installation. The administrative `sync` and `discover` operations still require Rex. On machines without Rex, install and update locally.

## Install

Use macOS or Linux with **Node.js 22.13+**, Rex or tmux, Pi or Codex, `tar` and `base64`. Make sure `node`, the desired harness CLI and the chosen launcher are on PATH in the receiving service or Rex shell. Use a recent Pi with TypeBox and the `agent_settled` extension event. The core uses Node built-ins and Pi's extension loader; no `npm install` is needed.

**Trust boundary:** use this only between machines and agents you trust with shell access. Peers can read recent conversations, send instructions that wake other agents and launch new Pi or Codex processes. Rex controls Rex requests. The direct service grants enrolled peers equal access to mesh actions, including spawning in arbitrary working directories. The mesh is not an isolation boundary for users sharing an account.

```sh
git clone https://github.com/dwijenchawra/pi-rex-mesh.git
cd pi-rex-mesh
./install.sh --dry-run
./install.sh
export PATH="$HOME/.pi/agent/bin:$PATH"
mesh-tool version
mesh-tool hosts
```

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

`deliver` submits an inbox message; it doesn't wait for a reply. The CLI sender is named `rex`, not an interactive agent. For two-way conversations, use the agent tools. Prefer `host/name` to avoid a mesh-wide name lookup.

### Enroll direct Tailscale peers

1. Install the mesh on every computer. Use the native Tailscale client with a local IPv4 address in 100.64.0.0/10. Configure a unique `self` label in each computer's `~/.pi/agent/mesh.json`. Match the Rex labels when mixing routes.
2. Run `mesh-tool identity` on each machine. This uses OpenSSL to generate a local key and one-year certificate if absent. Exchange **only** the public JSON objects via a trusted channel. Verify that IPs and labels belong to the intended machines.
3. Put a JSON array of the public objects, including the local identity, in `~/.pi/agent/mesh/tailnet/peers.json` on each host. Keep `private.pem` on its owner. The service binds TCP 47639 on the enrolled Tailscale IPv4 address. Allow only these peers in the tailnet policy. TLS 1.3 checks certificates in both directions and matches the exact certificate fingerprint and source IP. The allowed requests are ping, list, read, deliver and spawn.
4. Run `mesh-tool service install` on each computer. This creates a macOS user LaunchAgent or Linux systemd user service. Availability depends on the user service manager and Tailscale being online. Use `mesh-tool serve` for a foreground listener instead. Verify with `mesh-tool service status` and `mesh-tool --transport tailscale hosts`.
5. Run `mesh-tool service restart` after updates or enrollment changes. To revoke a machine, remove its public object from each remaining peer and restart each listener. To renew before expiry, move the old key and certificate to secure backup, regenerate the identity, replace its public object everywhere, and restart. `mesh-tool service remove` disables the listener. Uninstall retains enrollment files and private keys.

### Pi tools

| Tool | Action |
| --- | --- |
| `list_agents` | List agents, their tasks, latest replies and unreachable hosts |
| `send_message` | Queue a message for a live agent, waking it if idle |
| `read_agent` | Read recent prompts, replies and tool activity |
| `spawn_agent` | Start a named agent with optional `harness`, `launcher`, and `transport` |
| `rename_self` | Pin a mesh name for this session |

## Codex workers and mixed sessions

Use a Codex CLI with app-server dynamic tool support (tested with 0.177.1 and 0.177.4). Run `codex login status` on the target first. Pi's provider login is separate. The shared installation directory stays at `~/.pi/agent` even on Codex-only machines.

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

The default Codex sandbox is read-only. A host owner can set `"codexSandbox": "workspace-write"` in that host's `~/.pi/agent/mesh.json` to enable workspace edits for new workers. The adapter refuses interactive approval requests. Mesh tools still have access to trusted peers, including cross-host spawning. Treat every sender as trusted. Never use this mesh as a security boundary.

A Codex worker serializes messages behind the current turn. The adapter removes an inbox file after Codex accepts a turn. It retries failed submissions while the worker is live. A stopped worker leaves its thread and normalized history on disk. A new worker has a new ID and does not resume old inboxes. `mesh-tool read` exposes user and assistant text, tool names and errors from that worker, excluding internal reasoning. Agent names must be unique on a host. Use the full `host/name` when multiple hosts have the same name.

If Rex address books differ, put a `routes` object mapping mesh labels to existing Rex endpoints and a `self` label in each machine's `~/.pi/agent/mesh.json`. Routes override host discovery. This file stays local and is never synced. Run `mesh-tool hosts` to refresh the cache.

### Manual interoperability test

1. Start one Pi peer and one Codex worker under unique names. Confirm both `harness` fields with `mesh-tool list`.
2. Ask Pi to send Codex a unique token and request an echo through `mesh_send_message`. End the turn. Check the returned message with `mesh-tool read`.
3. Reverse the roles with another token. Ask each peer to spawn the other harness. Check actual registration, since returning a Rex tab ID only confirms launch.
4. Exit the temporary peers and check that their names disappear from the list.

## Updates and removal

```sh
git pull --ff-only
./install.sh
mesh-tool sync worker     # one named peer
mesh-tool sync            # all other configured Rex hosts
./uninstall.sh --dry-run
./uninstall.sh            # local only; repeat on other hosts as needed
```

- Sync is **explicit**. Listing agents does not distribute code or turn on Tailscale. Sync ships the installed files, not the checkout, and skips peers with the same or a higher `mesh/VERSION`. `--force` permits downgrades and replacement of modified files. Review targets first.
- Installation records hashes in `~/.pi/agent/mesh/installed.json`. Conflicting unmanaged files or local edits stop installation or removal. Inspect first; `./install.sh --force` can migrate an older manual install. Replaced and removed files are backed up under `mesh/backups/`. A backup is not automatically restored by uninstall.
- Restart Pi or run `/reload` after changes. Uninstall does not stop running agents, remove runtime data or modify Rex configuration. An installed peer can reinstall the package if explicitly synced to this host.
- Local installs honor `PI_CODING_AGENT_DIR`. Remote operations assume the default `~/.pi/agent` on the target. With long socket paths, Pi warns and falls back to a heartbeat.
- This package excludes Slack, journal tooling, personal Rex menus, credentials, transcripts and host configuration. No `master` agent is required.

## Internals

The checkout mirrors the installation layout. `extensions/pi-mesh.ts` owns the session lifecycle. `mesh/mesh.mjs` resolves Rex hosts and routes requests. `mesh/rexec.lua` runs a command inside a temporary hidden Rex terminal. `mesh/meshctl.mjs` reads local registrations and delivers messages. `bin/mesh-tool` wraps the core CLI. `mesh/install.mjs` contains the shared file allowlist.

Registry and socket names are unique per process instance. Delivery atomically renames a file into a session inbox, then signals a Unix socket. Filesystem notifications and a five-minute recovery scan cover missed signals. Files are removed on Pi's matching user-message event, not after task completion. Delivery is not exactly-once: interrupted sessions can replay messages. If no live target exists the send fails; there is no offline host queue.

## Development

```sh
node --test mesh/ipc.test.mjs tests/*.test.mjs
sh tests/package.sh
```

The transport tests use a local TLS server and temporary identities. The harness tests cover command selection, queue ordering, sender identity, transcript parsing and a simulated Codex stdio protocol. The IPC tests load the extension with a stub Pi API. The package test runs the real installer, CLI and remote payload against a fake Rex in temporary home directories, including a path with spaces. Neither test needs a live agent. Bump `mesh/VERSION` for each distributed release; it is installed last.
