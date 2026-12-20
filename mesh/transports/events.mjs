import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

// The CLI handles LocalAPI authentication and the different socket locations
// on macOS and Linux. watch-ipn writes one indented JSON notification at a time.
export async function readBus(input, notify) {
  let frame = "";
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    if (!frame && (!line.trim() || line === "Connected.")) continue;
    frame += line + "\n";
    if (frame.length > 32 * 1024 * 1024) throw Error("Oversize Tailscale notification");
    if (line !== "}" && !line.startsWith('{"')) continue;
    const event = JSON.parse(frame);
    frame = "";
    if (
      event.InitialStatus ||
      event.State != null ||
      event.SelfChange ||
      event.PeersChanged?.length ||
      event.PeersRemoved?.length ||
      event.PeerChangedPatch?.length ||
      event.NetMap
    )
      notify(event);
  }
  if (frame) throw Error("Incomplete Tailscale notification");
}

export function watchNetwork(notify, fail) {
  const mac = "/Applications/Tailscale.app/Contents/MacOS/tailscale";
  const child = spawn(
    process.platform === "darwin" && existsSync(mac) ? mac : "tailscale",
    ["debug", "watch-ipn", "--initial-status", "--peer-changes", "--peer-patches=false"],
    {
      // The macOS app defaults to GUI mode under launchd without a shell.
      env: { ...process.env, TAILSCALE_BE_CLI: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stopped = false;
  function stop() {
    if (stopped) return;
    stopped = true;
    child.kill();
    process.off("exit", stop);
  }
  function lost(err) {
    if (stopped) return;
    stop();
    fail(err);
  }
  process.once("exit", stop);
  child.once("error", lost);
  child.stderr.on("data", (chunk) => {
    const message = String(chunk).trim();
    if (message && message !== "Connected.") console.error(message.slice(0, 300));
  });
  readBus(child.stdout, notify).then(() => lost(Error("Tailscale event stream closed")), lost);
  return stop;
}

// Serialize updates without losing a change received during a slow lookup.
export function coalesce(work, fail) {
  let running = false,
    dirty = false;
  return async function signal() {
    dirty = true;
    if (running) return;
    running = true;
    try {
      while (dirty) {
        dirty = false;
        await work();
      }
    } catch (err) {
      fail(err);
    } finally {
      running = false;
    }
  };
}
