import { readFileSync, readdirSync, existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { connect } from "node:net";
import { root as MESH } from "./paths.mjs";
import { transcriptItem } from "../harnesses.mjs";
const AGENTS = join(MESH, "agents");
const STALE_MS = 30_000;

const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};

/** Send one line to an agent's socket. Resolves the reply line, "timeout", or null if the socket is gone (agent dead). */
export function knock(sock, line = "knock", timeout = 1500) {
  return new Promise((resolve) => {
    let buf = "",
      done = false;
    const finish = (v) => {
      if (!done) {
        done = true;
        c.destroy();
        resolve(v);
      }
    };
    const c = connect(sock);
    c.setTimeout(timeout, () => finish("timeout")); // alive but busy: never treat a slow agent as dead
    c.on("connect", () => c.write(line + "\n"));
    c.on("data", (d) => {
      buf += d;
      const i = buf.indexOf("\n");
      if (i >= 0) finish(buf.slice(0, i));
    });
    c.on("end", () => finish(buf || "ok"));
    c.on("error", (e) => finish(["ECONNREFUSED", "ENOENT", "ENOTSOCK"].includes(e.code) ? null : "timeout"));
  });
}

async function alive(a) {
  if (!pidAlive(a.pid)) return false;
  if (a.sock) return (await knock(a.sock, "ping")) !== null;
  return Date.now() - (a.updatedAt || 0) <= STALE_MS; // legacy heartbeat agent
}

// Registry entries are tiny. Read locally; only probe sockets matching the request.
async function liveEntries(match = () => true) {
  if (!existsSync(AGENTS)) return [];
  const out = [];
  await Promise.all(
    readdirSync(AGENTS)
      .filter((f) => f.endsWith(".json"))
      .map(async (f) => {
        let a;
        try {
          a = JSON.parse(readFileSync(join(AGENTS, f), "utf8"));
        } catch {
          return;
        }
        if (!match(a)) return;
        if (await alive(a)) {
          out.push(a);
          return;
        }
        // Only v15 instance-specific paths are safe to reap. Never unlink a reusable v14 name.
        if (!/^[a-f0-9]{32}$/.test(a.instance) || f !== a.instance + ".json") return;
        try {
          unlinkSync(join(AGENTS, f));
        } catch {}
        const path =
          a.sock === join("/tmp", "mesh-" + a.instance + ".sock")
            ? a.sock
            : join(MESH, "sock", a.instance + ".sock");
        if (a.sock === path) {
          try {
            unlinkSync(path);
          } catch {}
        }
      }),
  );
  return out.sort((a, b) => b.startedAt - a.startedAt);
}

export async function listAgents() {
  return (await liveEntries()).sort((a, b) => a.name.localeCompare(b.name));
}

export async function find(target) {
  const label = target.includes("/") ? target.split("/").slice(1).join("/") : target;
  const hits = await liveEntries((a) => a.id === target || a.name === label);
  const exact = hits.find((a) => a.id === target);
  if (!exact && hits.length > 1) throw Error("Duplicate agent name: " + label);
  return exact || hits[0];
}

export async function readAgent(target, n) {
  const a = await find(target);
  if (!a) return `no live agent "${target}" on this host`;
  if (!a.sessionFile || !existsSync(a.sessionFile)) return `${a.host}/${a.name} has no session file yet`;
  const items = [];
  for (const line of readFileSync(a.sessionFile, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    const text = transcriptItem(a.harness, e);
    if (text) items.push(text);
  }
  const head = `${a.host}/${a.name} — ${a.status}${a.task ? ` — task: ${a.task}` : ""}`;
  return [head, ...items.slice(-n)].join("\n\n");
}
