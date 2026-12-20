/**
 * pi-mesh: every pi on every host can see the others, read their transcripts, message them,
 * and start new pis. Thin by design: the tools call ~/.rex-mesh/mesh/mesh.mjs fresh on every use,
 * so mesh logic updates without a reload. This file only keeps the registry entry, inbox, name,
 * and dashboard. When this file itself changes (mesh sync pushes it), the agent reloads itself
 * once it is idle with an empty input box.
 *
 * Hosts come from Rex or the enrolled Tailscale inventory.
 * State:  ~/.rex-mesh/mesh/agents/<instance>.json   registry, rewritten only when something changes
 *         ~/.rex-mesh/mesh/sock/<instance>.sock      unix socket: liveness (kernel closes it on death) + doorbell
 *         ~/.rex-mesh/mesh/inbox/<id>/*.json   incoming messages (durable letters)
 *         ~/.rex-mesh/mesh/state/              host cache, per-session task/lastReply, sync log
 *
 * Event-driven (v15): messages wake us through the socket knock and an fs.watch on the inbox (FSEvents/inotify);
 * self-reload through an fs.watch on this file; Rex tab name refreshes on each turn. A 5-minute inbox scan
 * stays as a safety net in case the OS drops a file event.
 */
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".rex-mesh");
const MESH = join(AGENT_DIR, "mesh");
const AGENTS = join(MESH, "agents");
const INBOX = join(MESH, "inbox");
const STATE = join(MESH, "state");
const SOCKS = join(MESH, "sock");
const CORE = join(MESH, "mesh.mjs");
const SELF_FILE = join(
  process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"),
  "extensions",
  "pi-mesh.ts",
);

type Agent = {
  launcher?: string;
  transport?: string;
  launchId?: string;
  harness?: string;
  id: string;
  name: string;
  host: string;
  cwd: string;
  pid: number;
  sessionFile?: string;
  status: "idle" | "busy";
  task?: string;
  lastReply?: string;
  model?: string;
  updatedAt: number;
  startedAt: number;
  instance: string;
  sock?: string;
  rex?: { session: string; window: string; block: string; tab?: string };
};

function atomicJSON(path: string, data: unknown) {
  const tmp = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw err;
  }
}

function rexBin(): string {
  for (const p of [
    process.env.REX_BIN_DIR && join(process.env.REX_BIN_DIR, "rex"),
    "/usr/bin/rex",
    "/usr/local/bin/rex",
    "/opt/homebrew/bin/rex",
    join(
      homedir(),
      "Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex",
    ),
  ]) {
    if (p && existsSync(p)) return p;
  }
  return "rex";
}
function run(file: string, args: string[], timeout = 30_000): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile(file, args, { timeout, maxBuffer: 20 * 1024 * 1024 }, (err, stdout, stderr) =>
      err
        ? reject(new Error((stderr || err.message).toString().trim().slice(0, 500)))
        : resolve(stdout.toString()),
    ),
  );
}
const core = async (args: string[], timeout = 60_000) =>
  (await run(process.execPath, [CORE, ...args], timeout)).trimEnd();
const short = (s = "", n = 140) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
};
const fileHash = (p: string) => {
  try {
    return createHash("sha1").update(readFileSync(p)).digest("hex");
  } catch {
    return "";
  }
};
const configured = () => {
  try {
    return JSON.parse(readFileSync(join(AGENT_DIR, "mesh.json"), "utf8"));
  } catch {
    return {};
  }
};
const selfHost = (): string => {
  if ((process.env.MESH_TRANSPORT || configured().transport) === "tailscale")
    return configured().self || "local";
  try {
    return JSON.parse(readFileSync(join(STATE, "hosts.json"), "utf8")).self || "local";
  } catch {}
  try {
    return JSON.parse(readFileSync(join(AGENT_DIR, "mesh.json"), "utf8")).self || "local";
  } catch {
    return "local";
  }
};

export default function (pi: ExtensionAPI) {
  let ctxRef: ExtensionContext | undefined;
  let me: Agent | undefined;
  let timer: NodeJS.Timeout | undefined; // 5-minute safety-net inbox scan (and master's remote dashboard refresh)
  let server: Server | undefined;
  let heartbeat: NodeJS.Timeout | undefined;
  const watchers: FSWatcher[] = [];
  let pinned = false; // name set by PI_MESH_NAME, a pi session name, or rename_self; otherwise follows the Rex tab
  let rexSyncing = false;
  const loadedHash = fileHash(SELF_FILE);
  const sent: Record<string, number[]> = {};

  const fullName = (a: { host: string; name: string }) => `${a.host}/${a.name}`;
  const save = () => {
    if (!me) return;
    me.updatedAt = Date.now();
    mkdirSync(AGENTS, { recursive: true });
    atomicJSON(join(AGENTS, `${me.instance}.json`), me);
    // Survives session_shutdown (which removes the registry entry), so /reload keeps task/lastReply.
    try {
      mkdirSync(STATE, { recursive: true });
      atomicJSON(join(STATE, `${me.id}.json`), { name: me.name, task: me.task, lastReply: me.lastReply });
    } catch {}
  };

  function autoName(cwd: string): string {
    const taken = new Set(
      readdirSync(AGENTS).flatMap((f) => {
        try {
          return [JSON.parse(readFileSync(join(AGENTS, f), "utf8")).name];
        } catch {
          return [];
        }
      }),
    );
    const base = (basename(cwd) || "agent").toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
    for (let n = 1; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
  }

  // ---------- Rex tab: location + name ----------
  async function rexLocate(): Promise<
    { session: string; window: string; block: string; label?: string } | undefined
  > {
    const block = process.env.REX_BLOCK;
    if (!block) return;
    const sessions: string[] = process.env.REX_SESSION
      ? [process.env.REX_SESSION]
      : (JSON.parse(await run(rexBin(), ["session", "ls", "--json"], 5_000)).sessions ?? []).map(
          (s: any) => s.session_id,
        );
    for (const session of sessions) {
      const wins = JSON.parse(await run(rexBin(), ["window", "ls", "-s", session, "--json"], 5_000));
      const win = wins.windows?.find((w: any) =>
        w.layers?.some((l: any) => l.blocks?.some((b: any) => b.block_id === block)),
      );
      if (win) return { session, window: win.window_id, block, label: win.label };
    }
  }
  const cleanLabel = (label?: string) =>
    !label || /^window [0-9a-f]+$/i.test(label) || label === "shell"
      ? undefined
      : label
          .toLowerCase()
          .replace(/[^a-z0-9._-]+/g, "-")
          .replace(/^-+|-+$/g, "") || undefined;

  async function syncRex() {
    if (rexSyncing || !me) return;
    rexSyncing = true;
    try {
      const host = selfHost();
      let changed = host !== me.host;
      me.host = host;
      const current = me;
      const loc = await rexLocate();
      if (me !== current) return;
      if (loc) {
        const prev = JSON.stringify(me.rex);
        me.rex = { session: loc.session, window: loc.window, block: loc.block, tab: loc.label };
        changed ||= prev !== JSON.stringify(me.rex);
        const label = cleanLabel(loc.label);
        if (label && !pinned) {
          const others = new Set(
            readdirSync(AGENTS).flatMap((f) => {
              try {
                const a = JSON.parse(readFileSync(join(AGENTS, f), "utf8"));
                return a.id === me!.id ? [] : [a.name];
              } catch {
                return [];
              }
            }),
          );
          let name = label;
          for (let n = 2; others.has(name); n++) name = `${label}-${n}`;
          if (name !== me.name) {
            me.name = name;
            changed = true;
          }
        }
      }
      if (changed) save();
    } catch {
    } finally {
      rexSyncing = false;
    }
  }

  // ---------- self-reload when this file is updated ----------
  let reloading = false;
  let reloadRetry: NodeJS.Timeout | undefined;
  async function maybeSelfReload() {
    const ctx = ctxRef as any;
    if (reloading || !ctx?.hasUI || !me?.rex || fileHash(SELF_FILE) === loadedHash || !loadedHash) return;
    if (!ctx.isIdle?.() || ctx.hasPendingMessages?.() || (ctx.ui.getEditorText?.() ?? "x") !== "") {
      // Busy or the user is typing: try again later (also retried on every agent_settled). Only runs while an update is pending.
      if (!reloadRetry)
        reloadRetry = setTimeout(() => {
          reloadRetry = undefined;
          maybeSelfReload();
        }, 30_000);
      return;
    }
    reloading = true;
    try {
      ctx.ui.setEditorText("/reload");
      await new Promise((r) => setTimeout(r, 150));
      await run(rexBin(), ["send", "-s", me.rex.session, "-b", me.rex.block, "\r"], 5_000);
    } catch {
      reloading = false;
    }
  }

  // ---------- dashboard: master shows every agent as a child status record ----------
  const dashIds = new Set<string>();
  let dashBusy = false;
  async function reportDashboard() {
    if (
      dashBusy ||
      !me ||
      me.name !== "master" ||
      !process.stdout.isTTY ||
      !(process.env.REX_BLOCK || process.env.TERM_PROGRAM === "rex")
    )
      return;
    dashBusy = true;
    try {
      const { agents, offline } = JSON.parse(await core(["list"]));
      const b64 = (s: string) =>
        Buffer.from(
          s
            .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
            .trim()
            .slice(0, 200),
          "utf8",
        ).toString("base64");
      const seen = new Set<string>();
      let out = "";
      for (const a of agents as Agent[]) {
        if (a.id === me.id) continue;
        const id = `mesh/${a.host}.${a.name}`.replace(/[^A-Za-z0-9_.+/-]/g, "-").slice(0, 120);
        seen.add(id);
        const state = a.status === "busy" ? "working" : "idle";
        const msg = a.status === "busy" ? a.task || "working" : a.lastReply || a.task || "idle";
        out += `\x1b]7501;state=${state}:id=${id}:app=pi:title=${b64(`${a.host}/${a.name}`)}:msg=${b64(msg)}\x1b\\`;
      }
      for (const o of offline as { host: string; error?: string }[]) {
        const id = `mesh/${o.host}`.replace(/[^A-Za-z0-9_.+/-]/g, "-");
        seen.add(id);
        out += `\x1b]7501;state=error:id=${id}:app=pi:title=${b64(`${o.host} unreachable`)}:msg=${b64(o.error || "unreachable")}\x1b\\`;
      }
      for (const id of dashIds) if (!seen.has(id)) out += `\x1b]7501;state=clear:id=${id}\x1b\\`;
      dashIds.clear();
      for (const id of seen) dashIds.add(id);
      if (out) process.stdout.write(out);
    } catch {
    } finally {
      dashBusy = false;
    }
  }

  // ---------- event triggers ----------
  // Coalesce bursts (a knock and a file event for the same letter) into one run on the next tick.
  const debounce = (fn: () => void, ms = 0) => {
    let t: NodeJS.Timeout | undefined;
    return () => {
      if (!t)
        t = setTimeout(() => {
          t = undefined;
          fn();
        }, ms);
    };
  };
  const drainSoon = debounce(() => drainInbox());
  const dashSoon = debounce(() => reportDashboard(), 1500);
  const reloadSoon = debounce(() => maybeSelfReload(), 500);

  function startSocket(path: string): Promise<void> {
    return new Promise((resolve, reject) => {
      server = createServer((c) => {
        let buf = "";
        c.setTimeout(3000, () => c.destroy());
        c.on("error", () => {});
        c.on("data", (d) => {
          buf += d;
          if (buf.length > 64) return c.destroy();
          if (!buf.includes("\n")) return;
          c.removeAllListeners("data");
          const cmd = buf.trim();
          if (cmd === "knock") drainSoon();
          c.end(cmd === "knock" || cmd === "ping" ? "ok\n" : "?\n");
        });
      });
      server.once("error", reject);
      server.listen(path, () => resolve());
      server.unref();
    });
  }

  function watchDir(dir: string, onChange: (file: string | null) => void) {
    try {
      mkdirSync(dir, { recursive: true });
      const w = watch(dir, (_ev, f) => onChange(f ? String(f) : null));
      w.on("error", () => {});
      w.unref();
      watchers.push(w);
    } catch {}
  }

  // sendUserMessage returns void, not a receipt. Hold each file until Pi emits
  // its user message. Identical texts are matched in submission order.
  const pending = new Map<string, { text: string; since: number }>();
  pi.on("message_end", (event) => {
    const m = event.message;
    if (m.role !== "user" || !pending.size) return;
    const text =
      typeof m.content === "string"
        ? m.content
        : m.content.map((p) => (p.type === "text" ? p.text : "")).join("");
    for (const [path, expected] of pending) {
      if (text !== expected.text) continue;
      try {
        unlinkSync(path);
      } catch (err) {
        console.warn("mesh: inbox cleanup failed", err);
      }
      pending.delete(path);
      break;
    }
  });

  function drainInbox() {
    if (!me || !ctxRef) return;
    const dir = join(INBOX, me.id);
    if (!existsSync(dir)) return;
    for (const f of readdirSync(dir).sort()) {
      if (!f.endsWith(".json") || f.startsWith(".")) continue;
      const p = join(dir, f);
      const attempt = pending.get(p);
      // Pi may reject asynchronously without emitting message_end. Retry only
      // once idle and after the safety interval, never during a long turn.
      if (attempt && (!ctxRef.isIdle() || Date.now() - attempt.since < 300_000)) continue;
      let msg: any;
      try {
        msg = JSON.parse(readFileSync(p, "utf8"));
      } catch {
        continue;
      }
      const from = msg.from ? fullName(msg.from) : "unknown";
      const text =
        msg.from?.id === "rex"
          ? `CLI notice (one-way) from ${from}:\n\n${msg.text}`
          : `📨 Message from ${from}:\n\n${msg.text}\n\n(To reply, call send_message with to="${from}".)`;
      pending.set(p, { text, since: Date.now() });
      try {
        pi.sendUserMessage(text, { deliverAs: "steer" });
      } catch (err) {
        pending.delete(p);
        console.warn("mesh: submission failed, leaving letter in inbox", err);
        break;
      }
      if (me.name === "master") dashSoon();
    }
  }

  // ---------- lifecycle ----------
  pi.on("session_start", async (_e, ctx) => {
    ctxRef = ctx;
    mkdirSync(AGENTS, { recursive: true });
    const id = ctx.sessionManager.getSessionId();
    let prevState: any = {};
    try {
      prevState = JSON.parse(readFileSync(join(STATE, `${id}.json`), "utf8"));
    } catch {}
    // Keep the previous name across reloads/restarts instead of picking a new number.
    const prevFree =
      prevState.name &&
      !readdirSync(AGENTS).some((f) => {
        try {
          const a = JSON.parse(readFileSync(join(AGENTS, f), "utf8"));
          return a.name === prevState.name && a.id !== id;
        } catch {
          return false;
        }
      });
    const name =
      process.env.PI_MESH_NAME ||
      ctx.sessionManager.getSessionName() ||
      (prevFree ? prevState.name : autoName(ctx.cwd));
    me = {
      launchId: process.env.MESH_LAUNCH_ID,
      harness: "pi",
      launcher:
        process.env.MESH_LAUNCHER || (process.env.TMUX ? "tmux" : process.env.REX_BLOCK ? "rex" : "manual"),
      transport: process.env.MESH_TRANSPORT || configured().transport || "rex",
      id,
      instance: randomUUID().replaceAll("-", ""),
      name,
      host: selfHost(),
      cwd: ctx.cwd,
      pid: process.pid,
      sessionFile: ctx.sessionManager.getSessionFile(),
      status: "idle",
      model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
      startedAt: Date.now(),
      updatedAt: Date.now(),
    };
    me.task = prevState.task;
    me.lastReply = prevState.lastReply;
    if (process.env.PI_MESH_NAME) pi.setSessionName(name);
    pinned = !!(process.env.PI_MESH_NAME || ctx.sessionManager.getSessionName());
    // Socket first, then announce: a registry entry with `sock` must always have a listener behind it.
    try {
      mkdirSync(SOCKS, { recursive: true, mode: 0o700 });
      const path = join(SOCKS, `${me.instance}.sock`);
      if (Buffer.byteLength(path) > 103) throw new Error("socket path too long");
      await startSocket(path);
      me.sock = path;
    } catch (err) {
      const warning = `mesh: socket unavailable; using legacy heartbeat: ${err}`;
      if (ctx.hasUI) ctx.ui.notify(warning, "warning");
      else console.warn(warning);
      heartbeat = setInterval(() => {
        save();
        drainInbox();
      }, 1000);
      heartbeat.unref();
    }
    save();
    watchDir(join(INBOX, id), () => drainSoon());
    watchDir(join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "extensions"), (f) => {
      if (!f || f === "pi-mesh.ts") reloadSoon();
    }); // sync replaces via rename
    if (me.name === "master") {
      watchDir(AGENTS, () => dashSoon());
      dashSoon();
    } // local agents changed status
    drainSoon(); // letters that arrived while we were down
    core(["hosts"])
      .then(() => syncRex())
      .catch(() => syncRex());
    // Safety net only (a dropped FS event, or legacy senders without a knock). Master also refreshes remote hosts here.
    timer = setInterval(() => {
      drainInbox();
      if (me?.name === "master") reportDashboard();
      maybeSelfReload();
    }, 300_000);
    timer.unref();
  });

  pi.on("session_shutdown", async () => {
    if (timer) clearInterval(timer);
    if (heartbeat) clearInterval(heartbeat);
    pending.clear();
    if (reloadRetry) clearTimeout(reloadRetry);
    for (const w of watchers.splice(0)) {
      try {
        w.close();
      } catch {}
    }
    if (server) {
      try {
        server.close();
      } catch {}
      server = undefined;
    }
    if (me?.sock) {
      try {
        unlinkSync(me.sock);
      } catch {}
    }
    if (dashIds.size && process.stdout.isTTY) {
      try {
        process.stdout.write(`\x1b]7501;state=clear:id=mesh\x1b\\`);
      } catch {}
    }
    if (me) {
      try {
        unlinkSync(join(AGENTS, `${me.instance}.json`));
      } catch {}
    }
    me = undefined;
    ctxRef = undefined;
  });

  pi.on("before_agent_start", async (e) => {
    if (!me) return;
    me.status = "busy";
    if (!me.task && e.messageType === "user" && e.prompt && !e.prompt.startsWith("📨"))
      me.task = short(e.prompt, 200);
    save();
    syncRex(); // pick up a renamed Rex tab, once per turn instead of every 10s
  });

  pi.on("agent_settled", async (_e, ctx) => {
    if (!me) return;
    me.status = "idle";
    const last = [...ctx.sessionManager.getBranch()]
      .reverse()
      .find((x: any) => x.type === "message" && x.message?.role === "assistant");
    const t = (last as any)?.message?.content
      ?.filter?.((p: any) => p.type === "text")
      .map((p: any) => p.text)
      .join(" ");
    if (t) me.lastReply = short(t, 200);
    me.sessionFile = ctx.sessionManager.getSessionFile();
    save();
    syncRex();
    drainSoon(); // anything that queued up during the turn
    maybeSelfReload(); // an update that landed while we were busy
  });

  pi.on("session_info_changed", async (e: any) => {
    if (me && e.name) {
      pinned = true;
      if (e.name !== me.name) {
        me.name = e.name;
        save();
      }
    }
  });

  // ---------- tools (all logic in mesh.mjs) ----------
  pi.registerTool({
    name: "list_agents",
    label: "List agents",
    description:
      "List every mesh agent on every host in the mesh, with its name, host, status (idle/busy), task, and latest reply. Also reports hosts that are unreachable. Use it to find which agent to talk to.",
    promptSnippet: "List all mesh agents on all hosts (name, status, task)",
    parameters: Type.Object({}),
    async execute() {
      const { self, agents, offline } = JSON.parse(await core(["list"]));
      const lines = (agents as Agent[]).map((a) => {
        const you = me && a.id === me.id ? " (you)" : "";
        return `- ${fullName(a)}${you} [${a.harness ?? "pi"}, ${a.launcher ?? "manual"}, ${a.transport ?? "rex"}, ${a.status}] cwd=${a.cwd}${a.task ? `\n    task: ${a.task}` : ""}${a.lastReply ? `\n    last reply: ${a.lastReply}` : ""}`;
      });
      const off = (offline as any[]).map((o) => `- ${o.host}: UNREACHABLE (${short(o.error || "", 160)})`);
      const text = `${agents.length} agents (you are on ${self}):\n${lines.join("\n")}${off.length ? `\nUnreachable hosts:\n${off.join("\n")}` : ""}`;
      return { content: [{ type: "text", text }], details: { agents, offline } };
    },
  });

  pi.registerTool({
    name: "send_message",
    label: "Send message",
    description:
      'Send a message to another mesh agent by name (e.g. "worker/build" or just "build"). It arrives in that agent\'s conversation and wakes it if idle. Replies arrive in your conversation as 📨 messages — end your turn to wait for one.',
    promptSnippet: "Message another mesh agent (any host); replies arrive as 📨 messages",
    promptGuidelines: [
      "Find agents with list_agents before messaging. Names are host/label.",
      "After sending a question, end your turn; the reply arrives automatically as a 📨 message.",
      "Answer 📨 messages with send_message to the sender, not with plain text.",
    ],
    parameters: Type.Object({
      to: Type.String({ description: "Agent name, e.g. thor/gpu-monitor" }),
      text: Type.String({ description: "Message text" }),
    }),
    async execute(_id, params) {
      if (!me) throw new Error("mesh not started");
      const now = Date.now();
      const hist = (sent[params.to] = (sent[params.to] || []).filter((t) => now - t < 60_000));
      if (hist.length >= 10) throw new Error(`rate limit: 10 messages/minute to ${params.to}`);
      const msg = { from: { id: me.id, name: me.name, host: me.host }, text: params.text, ts: now };
      const res = JSON.parse(
        await core(["deliver", params.to, Buffer.from(JSON.stringify(msg)).toString("base64")]),
      );
      if (!res.ok) throw new Error(res.error);
      hist.push(now);
      return { content: [{ type: "text", text: `Queued for ${res.host}/${res.name}.` }], details: res };
    },
  });

  pi.registerTool({
    name: "read_agent",
    label: "Read agent",
    description:
      "Read another agent's recent conversation (its prompts, replies and tool calls) to see what it is doing or has found.",
    parameters: Type.Object({
      agent: Type.String({ description: "Agent name, e.g. thor/gpu-monitor" }),
      last: Type.Optional(Type.Number({ description: "How many recent items (default 20)" })),
    }),
    async execute(_id, params) {
      const text = await core(["read", params.agent, String(params.last ?? 20)]);
      return { content: [{ type: "text", text }], details: {} };
    },
  });

  pi.registerTool({
    name: "spawn_agent",
    label: "Spawn agent",
    description:
      "Start a new Pi or Codex agent on a mesh host in Rex or tmux, with an initial task. It joins the mesh immediately under the given name; message it with send_message.",
    parameters: Type.Object({
      transport: Type.Optional(
        Type.Union([Type.Literal("rex"), Type.Literal("tailscale")], {
          description: "Transport for launch and the new peer. Defaults to the current transport.",
        }),
      ),
      launcher: Type.Optional(Type.Union([Type.Literal("rex"), Type.Literal("tmux")])),
      harness: Type.Optional(
        Type.Union([Type.Literal("pi"), Type.Literal("codex")], { description: "Runtime, defaults to pi" }),
      ),
      host: Type.String({ description: "A mesh host label (see list_agents)" }),
      name: Type.String({ description: "Short unique label, e.g. gpu-monitor" }),
      prompt: Type.String({ description: "Initial task for the new agent" }),
      cwd: Type.Optional(Type.String({ description: "Working directory on that host (default: home)" })),
    }),
    async execute(_id, params) {
      await core(
        [
          "spawn",
          params.host,
          params.name,
          params.cwd || "-",
          Buffer.from(params.prompt).toString("base64"),
          params.harness || "pi",
          params.launcher || configured().launcher || "rex",
          params.transport || process.env.MESH_TRANSPORT || configured().transport || "rex",
        ],
        90_000,
      );
      return {
        content: [{ type: "text", text: `Started ${params.host}/${params.name}. Registration confirmed.` }],
        details: {},
      };
    },
  });

  pi.registerTool({
    name: "rename_self",
    label: "Rename self",
    description: "Change your own agent name in the mesh, so others can find you by a meaningful label.",
    parameters: Type.Object({ name: Type.String({ description: "New label, e.g. gpu-monitor" }) }),
    async execute(_id, params) {
      if (!me) throw new Error("mesh not started");
      const label = params.name
        .split("/")
        .pop()!
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-");
      const clash = readdirSync(AGENTS).some((f) => {
        try {
          const a = JSON.parse(readFileSync(join(AGENTS, f), "utf8"));
          return a.name === label && a.id !== me!.id;
        } catch {
          return false;
        }
      });
      if (clash) throw new Error(`${me.host}/${label} is taken`);
      pinned = true;
      me.name = label;
      pi.setSessionName(label);
      save();
      return { content: [{ type: "text", text: `You are now ${fullName(me)}.` }], details: {} };
    },
  });
}
