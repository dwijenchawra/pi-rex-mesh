# Changelog

## 24

- Force CLI mode for the macOS Tailscale subscription under launchd. Apply list permissions to dashboard change signals.

## 23

- Replace periodic discovery and address refresh with LocalAPI peer notifications, startup announcements and enrollment file watches.
- Replace inbox scans, heartbeat fallback, dashboard sweeps, launch and lock checks, and hidden Rex terminal polling with event-driven wakeups.
- Reconcile on startup and restart the managed service if its event stream fails.

## 22

- Retry transient launchd error 5 while macOS releases a previous service label.
- Read Codex sandbox settings through the shared configuration module.

## 21

- Discover same-owner Tailscale mesh services every minute and verify stable device IDs with WhoIs. New peers require fingerprint approval unless an administrator explicitly configures an enrollment tag.
- Keep direct agent traffic on pinned mutual TLS. Add per-host inbound operation grants, certificate expiry checks and protocol version checks.
- Separate core routing, transports, terminal launchers, harness adapters and service management.
- Reserve names during launch and wait for registration. Deduplicate retries with message IDs and support local replay of pending Codex messages.
- Move managed runtime files to `~/.rex-mesh` with links for existing installations. Keep the Pi extension in Pi's extension directory. Reinstall the direct service after upgrading.
- Add migration, discovery, concurrency and recovery tests. Run the suite on macOS and Linux with Node 22 and 24 in GitHub Actions.

## 20

- Allow Pi and Codex agents to communicate over Rex or pinned TLS on Tailscale and launch in Rex tabs or tmux sessions.
