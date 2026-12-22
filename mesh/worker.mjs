// Peer lifecycle for harnesses that run under a mesh-owned process.
// A driver implements turn(text, accepted) and close(). Only accepted turns
// leave the durable inbox. Work remains serialized until the turn settles.
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { once } from "node:events";
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  watch,
  writeFileSync,
} from "node:fs";
import { root } from "./core/paths.mjs";
import { join } from "node:path";
import { listAgents } from "./meshctl.mjs";
import { validName } from "./harnesses.mjs";
import * as core from "./core/routing.mjs";

const encode = (text) => Buffer.from(text).toString("base64");
const short = (text) => text.replace(/\s+/g, " ").slice(0, 200);
const string = { type: "string" };
function tool(name, description, properties = {}, required = Object.keys(properties)) {
  return {
    name,
    description,
    inputSchema: { type: "object", properties, required, additionalProperties: false },
  };
}
export const tools = [
  tool("mesh_list_agents", "List live Pi and Codex peers and unreachable hosts."),
  tool("mesh_send_message", "Send text to a host/name. End your turn after asking a question.", {
    to: string,
    text: string,
  }),
  tool(
    "mesh_read_agent",
    "Read recent conversation of a live host/name.",
    { agent: string, last: { type: "integer" } },
    ["agent"],
  ),
  tool(
    "mesh_spawn_agent",
    "Start a named agent in a Rex tab or tmux session on the given host.",
    {
      host: string,
      name: string,
      transport: { type: "string", enum: ["rex", "tailscale"] },
      launcher: { type: "string", enum: ["rex", "tmux"] },
      harness: { type: "string", enum: ["pi", "codex"] },
      cwd: string,
      prompt: string,
    },
    ["host", "name", "harness", "prompt"],
  ),
  tool("mesh_rename_self", "Rename this mesh peer.", { name: string }),
];

export async function startWorker({ harness, name, host, createDriver, prompt, log = console.log }) {
  const instance = randomUUID().replaceAll("-", "");
  const me = {
    id: randomUUID(),
    instance,
    harness,
    name: validName(name),
    host,
    transport: core.transport,
    launcher: process.env.MESH_LAUNCHER || "manual",
    launchId: process.env.MESH_LAUNCH_ID,
    pid: process.pid,
    cwd: process.cwd(),
    status: "idle",
    startedAt: Date.now(),
  };
  const inbox = join(root, "inbox", me.id);
  const registration = join(root, "agents", instance + ".json");
  const preferred = join(root, "sock", instance + ".sock");
  const socket = Buffer.byteLength(preferred) > 103 ? join("/tmp", "mesh-" + instance + ".sock") : preferred;
  const history = join(root, "state", me.id + ".jsonl");
  for (const dir of [inbox, ...["agents", "sock", "state"].map((d) => join(root, d))])
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  let driver,
    server,
    watcher,
    closed = false,
    active = false;
  const input = prompt ? [prompt] : [];
  const sent = new Map();
  function save() {
    if (closed) return;
    me.updatedAt = Date.now();
    writeFileSync(registration + ".tmp", JSON.stringify(me), { mode: 0o600 });
    renameSync(registration + ".tmp", registration);
  }
  function record(role, text) {
    // A normalized transcript, never the app server log or internal reasoning.
    appendFileSync(history, JSON.stringify({ role, text, ts: Date.now() }) + "\n", { mode: 0o600 });
    log(role + ": " + text.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, ""));
    if (role === "assistant") me.lastReply = short(text);
  }
  async function checkName(value) {
    validName(value);
    if ((await listAgents()).some((a) => a.instance !== instance && a.name === value))
      throw Error(host + "/" + value + " is taken");
  }
  async function call(tool, args) {
    if (closed) throw Error("Peer stopped");
    record("tool", tool);
    switch (tool) {
      case "mesh_list_agents": {
        const { agents, offline } = await core.list();
        return {
          self: host + "/" + me.name,
          offline,
          agents: agents.map(({ host, name, harness, launcher, transport, status, task, lastReply }) => ({
            host,
            name,
            harness,
            launcher,
            transport,
            status,
            task,
            lastReply,
          })),
        };
      }
      case "mesh_read_agent":
        return core.read(args.agent, Math.max(1, Math.min(100, args.last || 20)));
      case "mesh_spawn_agent":
        return core.spawnAgent(
          args.host,
          args.name,
          args.cwd || "-",
          encode(args.prompt),
          args.harness,
          args.launcher,
          args.transport,
        );
      case "mesh_rename_self":
        await checkName(args.name);
        me.name = args.name;
        writeFileSync(join(inbox, ".worker"), JSON.stringify({ name: me.name, host, harness, cwd: me.cwd }), {
          mode: 0o600,
        });
        save();
        return host + "/" + me.name;
      case "mesh_send_message": {
        const { to, text } = args;
        if (!to || typeof text !== "string" || !text.trim()) throw Error("Missing target or message");
        const ts = Date.now();
        const recent = (sent.get(to) || []).filter((t) => ts - t < 60000);
        if (recent.length >= 10) throw Error("Limit of 10 messages per minute per peer");
        sent.set(to, [...recent, ts]);
        const from = { host, name: me.name, id: me.id };
        const result = await core.deliver(to, encode(JSON.stringify({ from, text, ts })));
        if (!result.ok) throw Error(result.error);
        return result;
      }
      default:
        throw Error("Unknown mesh tool");
    }
  }
  // A socket knock and delayed filesystem events may describe the same delivery.
  // Retry a rejected turn only when the queue changes or the operator submits input.
  const letters = () =>
    readdirSync(inbox)
      .filter((f) => !f.startsWith(".") && f.endsWith(".json"))
      .sort();
  let rejected;
  function next() {
    if (input.length) return { text: input.shift() };
    const queue = letters();
    if (rejected && rejected === JSON.stringify(queue)) return;
    rejected = undefined;
    for (const file of queue) {
      const path = join(inbox, file);
      try {
        const { from, text } = JSON.parse(readFileSync(path, "utf8"));
        if (typeof text !== "string") throw Error("Invalid message");
        const source =
          !from || ["rex", "mesh-tool"].includes(from.id)
            ? "CLI notice (one-way)"
            : "Mesh message from " + from.host + "/" + from.name;
        return { text: source + ":\n" + text, path };
      } catch (error) {
        log("Unreadable letter: " + error.message);
        renameSync(path, path + ".invalid");
      }
    }
  }
  async function drain() {
    if (active || closed || !driver) return;
    active = true;
    try {
      while (!closed) {
        const job = next();
        if (!job) break;
        me.status = "busy";
        me.task = short(job.text);
        save();
        let accepted = false;
        try {
          await driver.turn(job.text, () => {
            if (accepted) return;
            accepted = true;
            record("user", job.text);
            if (job.path) rmSync(job.path, { force: true });
          });
          if (!accepted) throw Error("Turn was not accepted");
        } catch (error) {
          record("error", error.message);
          if (!accepted && job.path) {
            rejected = JSON.stringify(letters());
            break;
          }
        }
      }
    } finally {
      active = false;
      me.status = "idle";
      save();
    }
  }
  function wake() {
    drain().catch((error) => log(error.message));
  }
  function close() {
    if (closed) return;
    closed = true;
    watcher?.close();
    server?.close();
    rmSync(registration, { force: true });
    if (me.sock) rmSync(me.sock, { force: true });
    driver?.close();
  }
  try {
    await checkName(name);
    driver = await createDriver({ call, record, tools, me });
    await checkName(name);
    me.sessionFile = history;
    writeFileSync(join(inbox, ".worker"), JSON.stringify({ name, host, harness, cwd: me.cwd }), {
      mode: 0o600,
    });
    me.model = driver.model;
    {
      server = createServer((client) => {
        client.on("error", () => {});
        client.setTimeout(2000, () => client.destroy());
        client.once("data", (data) => {
          client.end("ok\n");
          if (String(data).startsWith("knock")) wake();
        });
      });
      server.listen(socket);
      await once(server, "listening");
      me.sock = socket;
    }
    function subscribe() {
      watcher = watch(inbox, wake);
      watcher.once("error", (e) => {
        log(e.message);
        watcher.close();
        if (closed) return;
        try {
          subscribe();
        } catch (err) {
          log(err.message);
        }
        wake();
      });
    }
    subscribe();
    save();
    log("Ready: " + host + "/" + name + " (" + harness + ")");
    wake();
    return {
      me,
      close,
      submit(text) {
        if (!closed && text.trim()) {
          rejected = undefined;
          input.push(text);
          wake();
        }
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}
