#!/usr/bin/env node
// pi-mesh host helper. Runs on each host, locally or through `rex -S <host> run`.
//   meshctl list                      -> JSON array of live agents on this host
//   meshctl deliver <target> <b64>    -> write a message (base64 JSON) into target's inbox
//   meshctl read <target> <n>         -> last n transcript items of target, as text
// With --b64 the result is wrapped as MESH>base64<MESH so terminal capture can't corrupt it.
//
// Liveness (v14+): each agent listens on a unix socket (agent.sock). The kernel closes it when the process dies,
// so connect() answers "alive?" with no heartbeat: refused/missing = dead. Agents without a socket (older
// pi-mesh.ts) still use the old rule: registry file rewritten in the last 30s.
// Delivery: write the letter into inbox/<id>/ (durable), then knock on the socket (instant wake-up).
import { readFileSync, readdirSync, writeFileSync, mkdirSync, existsSync, renameSync, unlinkSync, realpathSync } from "node:fs";
import { transcriptItem } from './harnesses.mjs';
import { connect } from "node:net";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { homedir } from "node:os";

const MESH = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "mesh");
const AGENTS = join(MESH, "agents");
const INBOX = join(MESH, "inbox");
const STALE_MS = 30_000;

const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };

/** Send one line to an agent's socket. Resolves the reply line, "timeout", or null if the socket is gone (agent dead). */
export function knock(sock, line = "knock", timeout = 1500) {
	return new Promise((resolve) => {
		let buf = "", done = false;
		const finish = (v) => { if (!done) { done = true; c.destroy(); resolve(v); } };
		const c = connect(sock);
		c.setTimeout(timeout, () => finish("timeout")); // alive but busy: never treat a slow agent as dead
		c.on("connect", () => c.write(line + "\n"));
		c.on("data", (d) => { buf += d; const i = buf.indexOf("\n"); if (i >= 0) finish(buf.slice(0, i)); });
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
	await Promise.all(readdirSync(AGENTS).filter(f => f.endsWith(".json")).map(async f => {
		let a;
		try { a = JSON.parse(readFileSync(join(AGENTS, f), "utf8")); } catch { return; }
		if (!match(a)) return;
		if (await alive(a)) { out.push(a); return; }
		// Only v15 instance-specific paths are safe to reap. Never unlink a reusable v14 name.
		if (!/^[a-f0-9]{32}$/.test(a.instance) || f !== a.instance + ".json") return;
		try { unlinkSync(join(AGENTS, f)); } catch {}
		const path = join(MESH, "sock", a.instance + ".sock");
		if (a.sock === path) { try { unlinkSync(path); } catch {} }
	}));
	return out.sort((a,b) => b.startedAt - a.startedAt);
}

export async function listAgents() {
	return (await liveEntries()).sort((a,b) => a.name.localeCompare(b.name));
}

async function find(target) {
	const label = target.includes("/") ? target.split("/").slice(1).join("/") : target;
	const hits = await liveEntries(a => a.id === target || a.name === label);
	return hits.find(a => a.id === target) || hits[0];
}

export async function deliver(target, msg) {
	const a = await find(target);
	if (!a) return { ok: false, error: `no live agent "${target}" on this host` };
	const dir = join(INBOX, a.id);
	mkdirSync(dir, { recursive: true });
	const base = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`;
	writeFileSync(join(dir, `.${base}`), JSON.stringify(msg));
	renameSync(join(dir, `.${base}`), join(dir, base)); // atomic: readers never see partial files
	// Doorbell. The letter is already safe on disk; the agent's file watcher would also catch it.
	const rang = a.sock ? (await knock(a.sock, "knock")) === "ok" : false;
	return { ok: true, id: a.id, name: a.name, host: a.host, rang };
}

export async function readAgent(target, n) {
	const a = await find(target);
	if (!a) return `no live agent "${target}" on this host`;
	if (!a.sessionFile || !existsSync(a.sessionFile)) return `${a.host}/${a.name} has no session file yet`;
	const items = [];
	for (const line of readFileSync(a.sessionFile, "utf8").split("\n")) {
		if (!line.trim()) continue;
		let e; try { e = JSON.parse(line); } catch { continue; }
		const text = transcriptItem(a.harness, e);
		if (text) items.push(text);
	}
	const head = `${a.host}/${a.name} — ${a.status}${a.task ? ` — task: ${a.task}` : ""}`;
	return [head, ...items.slice(-n)].join("\n\n");
}

const starting = new Set();
export async function dispatch([cmd,...args], peer) {
	if (cmd === "ping") return "ok";
	if (cmd === "list") return listAgents();
	if (cmd === "read") return readAgent(args[0], Math.max(1, Math.min(100, Number(args[1]) || 20)));
	if (cmd === "deliver") {
		const message = JSON.parse(Buffer.from(args[1], "base64").toString("utf8"));
		if (typeof message.text !== "string") throw Error("Invalid message");
		if (peer && message.from?.host !== peer) throw Error("Sender host mismatch");
		return deliver(args[0], message);
	}
	if (cmd === "spawn") {
		const {launch, normalizeLaunch} = await import("./launchers.mjs");
		const spec = JSON.parse(Buffer.from(args[0],"base64").toString("utf8"));
		const {name,transport} = normalizeLaunch(spec);
		if (peer && transport !== "tailscale") throw Error("Unexpected transport");
		if (starting.has(name) || await find(name)) throw Error(name+" is taken");
		if (starting.has(name)) throw Error(name+" is starting");
		starting.add(name);
		try { return await launch(spec); } finally { starting.delete(name); }
	}
	throw Error("Unsupported mesh operation");
}

const isMain = () => { try { return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]); } catch { return false; } };
if (isMain()) {
	const args = process.argv.slice(2);
	const b64 = args.includes("--b64");
	const [cmd, ...rest] = args.filter((x) => x !== "--b64");
	let result;
	try { result = await dispatch([cmd,...rest]); }
	catch (error) {
		if (!b64) { console.error(error.message); process.exit(1); }
		result = {meshError:error.message};
	}
	const text = typeof result === "string" ? result : JSON.stringify(result);
	process.stdout.write(b64 ? `MESH>${Buffer.from(text).toString("base64")}<MESH` : text + "\n");
}
