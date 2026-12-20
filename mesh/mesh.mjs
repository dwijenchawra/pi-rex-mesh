#!/usr/bin/env node
// pi-mesh core. Same file on every host; pi-mesh.ts and Rex actions call it fresh on each use,
// so updating this file needs no pi reload.
//
// Hosts come from Rex (`hosts.list`): add a host in Rex and it joins the mesh. This host's own
// label is found by matching Rex host IDs. Cross-host calls run in a hidden Rex terminal (rexec.lua).
//
//   mesh.mjs hosts                         -> {self, hosts:[{label, self, ok, error?, version?}]}
//   mesh.mjs list                          -> {agents:[...], offline:[{host, error}], self}
//   mesh.mjs deliver <host/name> <b64 msg> -> {ok, ...}
//   mesh.mjs read <host/name> <n>          -> text
//   mesh.mjs spawn <host> <name> <cwd|-> <b64 prompt> -> {window_id, session_id, ...}
//   mesh.mjs sync [host...] [--force]      -> install on specified hosts (default: all peers)
//   mesh.mjs version                       -> this host's mesh VERSION
import * as tail from "./tailscale.mjs";
import { launchCommand, normalizeAgent } from "./harnesses.mjs";
import { FILES } from "./install.mjs";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
const MESH = join(AGENT_DIR, "mesh");
const STATE = join(MESH, "state");
const HERE = dirname(fileURLToPath(import.meta.url));
const REMOTE_PATH = "$HOME/.local/share/pi-node/current/bin:$HOME/.pi/agent/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:$HOME/.local/bin:$PATH";
const HOSTS_TTL_MS = 60_000;

// ---------- helpers ----------
export function rexBin() {
	const cands = [process.env.REX_BIN_DIR && join(process.env.REX_BIN_DIR, "rex"), "/usr/bin/rex", "/usr/local/bin/rex", "/opt/homebrew/bin/rex",
		join(homedir(), "Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex")];
	for (const p of cands) if (p && existsSync(p)) return p;
	return "rex";
}
const run = (file, args, timeout = 30_000) => new Promise((res, rej) =>
	execFile(file, args, { timeout, maxBuffer: 50 << 20 }, (e, so, se) =>
		e ? rej(new Error(((se || "").toString().trim() || e.message).split("\n").slice(0, 3).join(" ").slice(0, 400))) : res(so.toString())));
// Optional mesh-only routes for machines with different Rex server directories.
const configPath = join(AGENT_DIR, "mesh.json");
const config = existsSync(configPath) ? JSON.parse(readFileSync(configPath, "utf8")) : {};
export const transport = process.env.MESH_TRANSPORT || config.transport || "rex";
if (!["rex","tailscale"].includes(transport)) throw Error("Unknown mesh transport");
export const tailIdentity = () => tail.identity(config.self);
export async function serve() {
	const {dispatch} = await import("./meshctl.mjs");
	return tail.serve(tail.settings(config.self),dispatch);
}
const routes = new Map(Object.entries(config.routes ?? {}));
const rex = (args, timeout) => {
	if (args[0] === "-S" && routes.has(args[1])) args = ["-S", routes.get(args[1]), ...args.slice(2)];
	return run(rexBin(), args, timeout);
};
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const readJSON = (p, d) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return d; } };
const writeJSON = (p, v) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(v)); };
export const version = () => Number((readFileSync(join(MESH, "VERSION"), "utf8").match(/\d+/) || [0])[0]);
const meshctlLocal = async (args) => (await run(process.execPath, [join(MESH, "meshctl.mjs"), ...args])).trimEnd();

// ---------- hosts ----------
async function hostId(label) {
	const out = await rex(label ? ["-S", label, "--timeout", "6s", "whoami", "--json"] : ["whoami", "--json"], 10_000);
	return JSON.parse(out).host_id;
}

/** Hosts from Rex, which one is this machine, and which are reachable. Cached for HOSTS_TTL_MS. */
export async function hosts({ fresh = false, via = transport } = {}) {
	if (via === "rex") return rexHosts({fresh});
	const cfg = tail.settings(config.self);
	const hosts = await Promise.all([...cfg.peers.keys()].map(async label=>{
		const self = label === cfg.self;
		try {
			if (!self && fresh) await tail.request(cfg,label,"ping");
			return {label,self,ok:true};
		} catch (error) { return {label,self,ok:false,error:error.message}; }
	}));
	return {self:cfg.self,hosts,transport:via};
}

async function rexHosts({fresh=false}={}) {
	const cachePath = join(STATE, "hosts.json");
	const cached = readJSON(cachePath, null);
	if (!fresh && cached && Date.now() - cached.at < HOSTS_TTL_MS) return cached;
	const listed = routes.size ? Array.from(routes, ([label, url]) => ({label, endpoints:[url]}))
		: JSON.parse(await rex(["api", "call", "hosts.list"], 10_000)).hosts ?? [];
	// Prefer tailnet (https) entries over ssh ones when two entries lead to the same machine.
	listed.sort((a, b) => Number(!(a.endpoints || []).some((e) => e.startsWith("https"))) - Number(!(b.endpoints || []).some((e) => e.startsWith("https"))));
	const labels = listed.map((h) => h.label);
	const myId = await hostId().catch(() => undefined);
	try { writeJSON(join(STATE, "account.json"), { account: JSON.parse(await rex(["whoami", "--json"], 10_000)).account }); } catch {}
	const results = await Promise.all(labels.map(async (label) => {
		try { const id = await hostId(label); return { label, ok: true, self: !!myId && id === myId, id }; }
		catch (e) { return { label, ok: false, self: false, error: String(e.message).replace(/\s+/g, " ").slice(0, 200) }; }
	}));
	// Several labels can lead to the same machine (e.g. HTTPS and SSH): keep the first.
	const seenIds = new Set();
	for (let i = 0; i < results.length; i++) {
		const r = results[i];
		if (!r.id) continue;
		if (seenIds.has(r.id)) { results.splice(i--, 1); continue; }
		seenIds.add(r.id);
	}
	let self = (routes.has(config.self) && config.self) || results.find((h) => h.self)?.label;
	// Fallbacks when this machine can't reach itself over the tailnet: last known label, then mesh.json.
	if (!self) self = cached?.self || readJSON(join(AGENT_DIR, "mesh.json"), {}).self || "local";
	for (const h of results) if (h.label === self) { h.self = true; h.ok = true; delete h.error; }
	if (!results.some((h) => h.label === self)) results.unshift({ label: self, ok: true, self: true });
	const value = { at: Date.now(), self, hosts: results };
	writeJSON(cachePath, value);
	return value;
}

// ---------- remote execution (hidden Rex terminal) ----------
async function remoteSession(host) {
	const ss = JSON.parse(await rex(["-S", host, "session", "ls", "--json"], 10_000)).sessions ?? [];
	// Any session works: the command runs in a hidden (unplaced) terminal that is closed right after.
	if (ss[0]) return ss[0].session_id;
	// Only a host with no sessions at all needs one created.
	await rex(["-S", host, "new", "pi-mesh", "--keep-open", "--", "sh", "-c", "echo pi-mesh; sleep 2147483647"]);
	return remoteSession(host);
}

/** Run `sh -c <script>` on host; the script must print MESH>base64<MESH. Returns the decoded payload. */
export async function remoteSh(host, script, timeout = 30) {
	const session = await remoteSession(host);
	const argv = ["sh", "-c", `PATH=${REMOTE_PATH}; ${script}`];
	const out = await rex(["-S", host, "do", "-s", session, join(HERE, "rexec.lua"), "--args", JSON.stringify({ argv, timeout })], (timeout + 10) * 1000);
	return Buffer.from(JSON.parse(out), "base64").toString("utf8");
}

async function meshctl(host, args, self, via = transport) {
	if (host === self) return meshctlLocal(args);
	if (via === "tailscale") {
		const [op,...rest] = args;
		const value = await tail.request(tail.settings(config.self),host,op,rest);
		return typeof value === "string" ? value : JSON.stringify(value);
	}
	const text = await remoteSh(host, `node "$HOME/.pi/agent/mesh/meshctl.mjs" ${args.map(shq).join(" ")} --b64`);
	if (text.startsWith('{"meshError":')) throw Error(JSON.parse(text).meshError);
	return text;
}

function splitTarget(target, labels) {
	const i = target.indexOf("/");
	return i > 0 && labels.includes(target.slice(0, i)) ? { host: target.slice(0, i), name: target.slice(i + 1) } : { name: target };
}

// ---------- commands ----------
export async function list() {
	const h = await hosts();
	const offline = [];
	const lists = await Promise.all(h.hosts.map(async ({ label, ok, error }) => {
		if (!ok) { offline.push({ host: label, error }); return []; }
		try { return JSON.parse(await meshctl(label, ["list"], h.self)).map((a) => ({ ...normalizeAgent(a), host: label })); }
		catch (e) { offline.push({ host: label, error: String(e.message).slice(0, 200) }); return []; }
	}));
	return { self: h.self, agents: lists.flat(), offline };
}

async function resolveTarget(target) {
	const h = await hosts();
	const labels = h.hosts.map((x) => x.label);
	let { host, name } = splitTarget(target, labels);
	if (!host) {
		const { agents } = await list();
		const hit = agents.filter((a) => a.name === name || a.id === name);
		if (hit.length > 1) throw new Error(`ambiguous name "${name}": ${hit.map((a) => `${a.host}/${a.name}`).join(", ")}`);
		if (!hit.length) throw new Error(`no agent named "${name}". Call list_agents to see names.`);
		host = hit[0].host;
	}
	return { host, name, self: h.self };
}

export async function deliver(target, msgB64) {
	const { host, name, self } = await resolveTarget(target);
	return JSON.parse(await meshctl(host, ["deliver", name, msgB64], self));
}

export async function read(target, n) {
	const { host, name, self } = await resolveTarget(target);
	return meshctl(host, ["read", name, String(n || 20)], self);
}

export async function spawnAgent(host,name,cwd,promptB64,harness="pi",launcher=config.launcher || "rex",via=transport) {
	launchCommand(harness,name,promptB64);
	if (!["tmux","rex"].includes(launcher)) throw Error("Unknown launcher");
	if (!["rex","tailscale"].includes(via)) throw Error("Unknown transport");
	const h = await hosts({via});
	if (!h.hosts.some(a=>a.label===host)) throw Error("Unknown mesh host: "+host);
	const spec = {name,cwd,prompt:promptB64,harness,launcher,transport:via};
	const payload = Buffer.from(JSON.stringify(spec)).toString("base64");
	return JSON.parse(await meshctl(host,["spawn",payload],h.self,via));
}

// ---------- discovery: find my Rex servers on the tailnet and put them in every host list ----------
function tailscaleBin() {
	for (const p of ["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/usr/bin/tailscale", "/usr/local/bin/tailscale", "/opt/homebrew/bin/tailscale"])
		if (existsSync(p)) return p;
}

/** Candidate Rex servers: online Tailscale peers owned by me (whatever their name). discover() probes each one. */
async function tailnetRexServers() {
	const ts = tailscaleBin();
	if (!ts) return [];
	const st = JSON.parse(await run(ts, ["status", "--json"], 15_000));
	const me = st.Self?.UserID;
	return Object.values(st.Peer ?? {})
		.filter((p) => p.UserID === me && p.Online && p.DNSName)
		.map((p) => p.DNSName.replace(/\.$/, ""));
}

const hostList = async (label) => JSON.parse(await rex([...(label ? ["-S", label] : []), "api", "call", "hosts.list"], 15_000)).hosts ?? [];

/** Add newly found Rex servers, then make every reachable host's list contain every host. */
export async function discover() {
	const added = [], mirrored = [];
	let mine = await hostList();
	const knownEndpoints = new Set(mine.flatMap((h) => h.endpoints || []).map((e) => e.replace(/^https?:\/\//, "").replace(/[:/].*$/, "")));
	const account = (() => { try { return JSON.parse(readFileSync(join(STATE, "account.json"), "utf8")).account; } catch { return ""; } })();
	for (const dns of await tailnetRexServers().catch(() => [])) {
		if (knownEndpoints.has(dns)) continue;
		const url = `https://${dns}`;
		// Only Rex servers answer this; other devices of mine fail fast. Skip machines already listed under another name.
		let id;
		try { id = JSON.parse(await rex(["-S", url, "--timeout", "4s", "whoami", "--json"], 8_000)).host_id; } catch { continue; }
		const known = (await hosts()).hosts.some((x) => x.id === id);
		if (known) continue;
		let label = dns.split(".")[0].replace(/^rex-/, "").replace(/-rex$/, "");
		if (account && label.startsWith(account + "-")) label = label.slice(account.length + 1);
		const taken = new Set(mine.map((h) => h.label.toLowerCase()));
		for (let n = 2, base = label; taken.has(label.toLowerCase()); n++) label = `${base}-${n}`;
		await rex(["hosts", "add", label, url], 15_000);
		added.push({ label, url });
		mine = await hostList();
	}
	// Mirror: every reachable host gets every host this machine knows (same IDs, so re-sending is a no-op).
	const h = await rexHosts({ fresh: true });
	for (const { label, ok, self } of h.hosts) {
		if (self || !ok) continue;
		let theirs;
		try { theirs = await hostList(label); } catch { continue; }
		const have = new Set(theirs.map((x) => x.label.toLowerCase()));
		for (const host of mine) {
			if (have.has(host.label.toLowerCase())) continue;
			const body = JSON.stringify({ host: { id: host.id, label: host.label, endpoints: host.endpoints } });
			try { await rex(["-S", label, "api", "call", "hosts.put", body], 15_000); mirrored.push(`${host.label} -> ${label}`); } catch {}
		}
	}
	if (added.length) await hosts({ fresh: true });
	return { added, mirrored };
}

// Explicit pushes only. Listing agents never installs software or changes Rex's host list.
export async function sync({ force = false, targets = [] } = {}) {
	const h = await rexHosts({ fresh: true });
	for (const target of targets) {
		if (!h.hosts.some(x => !x.self && x.label === target)) throw Error("Unknown remote Rex host: " + target);
	}
	const archive = execFileSync("tar", ["-czf", "-", "-C", AGENT_DIR, ...FILES],
		{ env: { ...process.env, COPYFILE_DISABLE: "1" } }).toString("base64");
	const report = [];
	for (const {label, self, ok} of h.hosts) {
		if (self || (targets.length && !targets.includes(label))) continue;
		if (!ok) { report.push({host:label,error:"unreachable"}); continue; }
		try {
			const script = `set -e
				cd "$HOME"
				unset PI_CODING_AGENT_DIR
				old=0
				if test -f .pi/agent/mesh/VERSION; then old=$(cat .pi/agent/mesh/VERSION); fi
				if test ${force ? 1 : 0} = 0 && test "$old" -ge ${version()}; then echo "Already at v$old"; exit 0; fi
				tmp=$(mktemp -d)
				trap 'rm -rf "$tmp"' EXIT
				printf %s ${archive} | base64 -d | tar -xzf - -C "$tmp"
				node "$tmp/mesh/install.mjs" install ${force ? "--force" : ""}`;
			const output = await remoteSh(label, `result=$(sh -c ${shq(script)} 2>&1); status=$?; printf 'MESH>%s<MESH\\n' "$(printf '%s:%s' "$status" "$result" | base64 | tr -d '\\n')"`, 60);
			if (!output.startsWith("0:")) throw Error(output || "Missing installer response");
			report.push({host:label, result:output.slice(2)});
		} catch (err) { report.push({host:label,error:err.message}); }
	}
	return {report};
}

// ---------- CLI ----------
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	const [cmd, ...a] = process.argv.slice(2);
	const out = (v) => process.stdout.write((typeof v === "string" ? v : JSON.stringify(v)) + "\n");
	try {
		if (cmd === "hosts") out(await hosts({ fresh: a.includes("--fresh") }));
		else if (cmd === "list") out(await list());
		else if (cmd === "deliver") out(await deliver(a[0], a[1]));
		else if (cmd === "read") out(await read(a[0], a[1]));
		else if (cmd === "spawn") out(await spawnAgent(a[0], a[1], a[2], a[3], a[4], a[5], a[6]));
		else if (cmd === "sync") {
			const result = await sync({ force:a.includes("--force"), targets:a.filter(x=>x!=="--force") });
			out(result);
			if (result.report.some(x=>x.error)) process.exitCode=1;
		}
		else if (cmd === "version") out(String(version()));
		else if (cmd === "discover") out(await discover());
		else { console.error("usage: mesh.mjs hosts|list|deliver|read|spawn|sync|version"); process.exit(2); }
	} catch (e) { console.error(e.message); process.exit(1); }
}
