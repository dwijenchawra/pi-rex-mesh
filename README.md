# pi-rex-mesh

Let [Pi](https://pi.dev) agents find, message, inspect and start one another across machines connected through Rex. Every agent is a peer. There is no coordinator, separate daemon, database or mesh network port.

```text
  laptop                                      worker
  Pi + pi-mesh.ts                             Pi + pi-mesh.ts
       |                                           ^
  mesh.mjs                                        | watch + socket
       |                                     inbox/<session>/
       +---- Rex remote execution ----------> meshctl.mjs
```

## Install

Use macOS or Linux with **Node.js 22.13+**, Pi, Rex, `tar` and `base64`. Make sure `node`, `pi` and `rex` are on PATH, including in a non-interactive Rex shell on each target. Use a recent Pi with TypeBox and the `agent_settled` extension event. The core uses Node built-ins and Pi's extension loader; no `npm install` is needed.

**Trust boundary:** use this only between machines and agents you trust with shell access. Peers can read recent conversations, send instructions that wake other agents and launch new Pi processes. Rex controls remote access. The mesh is not an isolation boundary for users sharing an account.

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

### Add a second machine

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

`deliver` submits an inbox message; it doesn't wait for a reply. The CLI sender is named `rex`, not an interactive agent. For two-way conversations, use the Pi tools. Prefer `host/name` to avoid a mesh-wide name lookup.

### Pi tools

| Tool | Action |
| --- | --- |
| `list_agents` | List agents, their tasks, latest replies and unreachable hosts |
| `send_message` | Queue a message for a live agent, waking it if idle |
| `read_agent` | Read recent prompts, replies and tool activity |
| `spawn_agent` | Start a named Pi in a Rex tab on a chosen host |
| `rename_self` | Pin a mesh name for this session |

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
node --test mesh/ipc.test.mjs
sh tests/package.sh
```

The IPC tests load the extension with a stub Pi API. The package test runs the real installer, CLI and remote payload against a fake Rex in temporary home directories, including a path with spaces. Neither test needs a live agent. Bump `mesh/VERSION` for each distributed release; it is installed last.
