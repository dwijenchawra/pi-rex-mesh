import { execFile, execFileSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { existsSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { config, root as MESH, home as AGENT_DIR, piDir } from "../core/paths.mjs";
import { FILES } from "../install.mjs";
const HERE = dirname(dirname(fileURLToPath(import.meta.url)));
const STATE = join(MESH, "state");
const REMOTE_PATH =
  "$HOME/.local/share/pi-node/current/bin:$HOME/.pi/agent/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:$HOME/.local/bin:$PATH";
const HOSTS_TTL_MS = 60_000;

// ---------- helpers ----------
export function rexBin() {
  const cands = [
    process.env.REX_BIN_DIR && join(process.env.REX_BIN_DIR, "rex"),
    "/usr/bin/rex",
    "/usr/local/bin/rex",
    "/opt/homebrew/bin/rex",
    join(
      homedir(),
      "Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex",
    ),
  ];
  for (const p of cands) if (p && existsSync(p)) return p;
  return "rex";
}
const run = (file, args, timeout = 30_000) =>
  new Promise((res, rej) =>
    execFile(file, args, { timeout, maxBuffer: 50 << 20 }, (e, so, se) =>
      e
        ? rej(
            new Error(
              ((se || "").toString().trim() || e.message).split("\n").slice(0, 3).join(" ").slice(0, 400),
            ),
          )
        : res(so.toString()),
    ),
  );
const routes = new Map(Object.entries(config.routes ?? {}));
const rex = (args, timeout) => {
  if (args[0] === "-S" && routes.has(args[1])) args = ["-S", routes.get(args[1]), ...args.slice(2)];
  return run(rexBin(), args, timeout);
};
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const readJSON = (p, d) => {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return d;
  }
};
const writeJSON = (p, v) => {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(v));
};
export const version = () => Number((readFileSync(join(MESH, "VERSION"), "utf8").match(/\d+/) || [0])[0]);
// ---------- hosts ----------
async function hostId(label) {
  const out = await rex(
    label ? ["-S", label, "--timeout", "6s", "whoami", "--json"] : ["whoami", "--json"],
    10_000,
  );
  return JSON.parse(out).host_id;
}

export async function rexHosts({ fresh = false } = {}) {
  const cachePath = join(STATE, "hosts.json");
  const cached = readJSON(cachePath, null);
  if (!fresh && cached && Date.now() - cached.at < HOSTS_TTL_MS) return cached;
  const listed = routes.size
    ? Array.from(routes, ([label, url]) => ({ label, endpoints: [url] }))
    : (JSON.parse(await rex(["api", "call", "hosts.list"], 10_000)).hosts ?? []);
  // Prefer tailnet (https) entries over ssh ones when two entries lead to the same machine.
  listed.sort(
    (a, b) =>
      Number(!(a.endpoints || []).some((e) => e.startsWith("https"))) -
      Number(!(b.endpoints || []).some((e) => e.startsWith("https"))),
  );
  const labels = listed.map((h) => h.label);
  const myId = await hostId().catch(() => undefined);
  try {
    writeJSON(join(STATE, "account.json"), {
      account: JSON.parse(await rex(["whoami", "--json"], 10_000)).account,
    });
  } catch {}
  const results = await Promise.all(
    labels.map(async (label) => {
      try {
        const id = await hostId(label);
        return { label, ok: true, self: !!myId && id === myId, id };
      } catch (e) {
        return { label, ok: false, self: false, error: String(e.message).replace(/\s+/g, " ").slice(0, 200) };
      }
    }),
  );
  // Several labels can lead to the same machine (e.g. HTTPS and SSH): keep the first.
  const seenIds = new Set();
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (!r.id) continue;
    if (seenIds.has(r.id)) {
      results.splice(i--, 1);
      continue;
    }
    seenIds.add(r.id);
  }
  let self = (routes.has(config.self) && config.self) || results.find((h) => h.self)?.label;
  // Fallbacks when this machine can't reach itself over the tailnet: last known label, then mesh.json.
  if (!self) self = cached?.self || readJSON(join(AGENT_DIR, "mesh.json"), {}).self || "local";
  for (const h of results)
    if (h.label === self) {
      h.self = true;
      h.ok = true;
      delete h.error;
    }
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
  await rex([
    "-S",
    host,
    "new",
    "pi-mesh",
    "--keep-open",
    "--",
    "sh",
    "-c",
    "echo pi-mesh; sleep 2147483647",
  ]);
  return remoteSession(host);
}

/** Run `sh -c <script>` on host; the script must print MESH>base64<MESH. Returns the decoded payload. */
export async function remoteSh(host, script, timeout = 30) {
  const session = await remoteSession(host);
  const argv = ["sh", "-c", `PATH=${REMOTE_PATH}; ${script}`];
  const out = await rex(
    [
      "-S",
      host,
      "do",
      "-s",
      session,
      join(HERE, "transports/rexec.lua"),
      "--args",
      JSON.stringify({ argv, timeout }),
    ],
    (timeout + 10) * 1000,
  );
  return Buffer.from(JSON.parse(out), "base64").toString("utf8");
}

export async function request(host, args) {
  const text = await remoteSh(
    host,
    `node "$HOME/.rex-mesh/mesh/meshctl.mjs" ${args.map(shq).join(" ")} --b64`,
    args[0] === "spawn" ? 50 : 30,
  );
  if (text.startsWith('{"meshError":')) throw Error(JSON.parse(text).meshError);
  return text;
}

// ---------- discovery: find my Rex servers on the tailnet and put them in every host list ----------
function tailscaleBin() {
  for (const p of [
    "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
    "/usr/bin/tailscale",
    "/usr/local/bin/tailscale",
    "/opt/homebrew/bin/tailscale",
  ])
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

const hostList = async (label) =>
  JSON.parse(await rex([...(label ? ["-S", label] : []), "api", "call", "hosts.list"], 15_000)).hosts ?? [];

/** Add newly found Rex servers, then make every reachable host's list contain every host. */
export async function discover() {
  const added = [],
    mirrored = [];
  let mine = await hostList();
  const knownEndpoints = new Set(
    mine.flatMap((h) => h.endpoints || []).map((e) => e.replace(/^https?:\/\//, "").replace(/[:/].*$/, "")),
  );
  const account = (() => {
    try {
      return JSON.parse(readFileSync(join(STATE, "account.json"), "utf8")).account;
    } catch {
      return "";
    }
  })();
  for (const dns of await tailnetRexServers().catch(() => [])) {
    if (knownEndpoints.has(dns)) continue;
    const url = `https://${dns}`;
    // Only Rex servers answer this; other devices of mine fail fast. Skip machines already listed under another name.
    let id;
    try {
      id = JSON.parse(await rex(["-S", url, "--timeout", "4s", "whoami", "--json"], 8_000)).host_id;
    } catch {
      continue;
    }
    const known = (await rexHosts()).hosts.some((x) => x.id === id);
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
    try {
      theirs = await hostList(label);
    } catch {
      continue;
    }
    const have = new Set(theirs.map((x) => x.label.toLowerCase()));
    for (const host of mine) {
      if (have.has(host.label.toLowerCase())) continue;
      const body = JSON.stringify({ host: { id: host.id, label: host.label, endpoints: host.endpoints } });
      try {
        await rex(["-S", label, "api", "call", "hosts.put", body], 15_000);
        mirrored.push(`${host.label} -> ${label}`);
      } catch {}
    }
  }
  if (added.length) await rexHosts({ fresh: true });
  return { added, mirrored };
}

// Explicit pushes only. Listing agents never installs software or changes Rex's host list.
export async function sync({ force = false, targets = [] } = {}) {
  const h = await rexHosts({ fresh: true });
  for (const target of targets) {
    if (!h.hosts.some((x) => !x.self && x.label === target))
      throw Error("Unknown remote Rex host: " + target);
  }
  const archive = execFileSync(
    "tar",
    [
      "-czf",
      "-",
      "-C",
      AGENT_DIR,
      ...FILES.filter((f) => !f.startsWith("extensions/")),
      "-C",
      piDir,
      "extensions/pi-mesh.ts",
    ],
    { env: { ...process.env, COPYFILE_DISABLE: "1" } },
  ).toString("base64");
  const report = [];
  for (const { label, self, ok } of h.hosts) {
    if (self || (targets.length && !targets.includes(label))) continue;
    if (!ok) {
      report.push({ host: label, error: "unreachable" });
      continue;
    }
    try {
      const script = `set -e
				cd "$HOME"
				unset PI_CODING_AGENT_DIR
				old=0
				if test -f .rex-mesh/mesh/VERSION; then old=$(cat .rex-mesh/mesh/VERSION); elif test -f .pi/agent/mesh/VERSION; then old=$(cat .pi/agent/mesh/VERSION); fi
				if test ${force ? 1 : 0} = 0 && test "$old" -ge ${version()}; then echo "Already at v$old"; exit 0; fi
				tmp=$(mktemp -d)
				trap 'rm -rf "$tmp"' EXIT
				printf %s ${archive} | base64 -d | tar -xzf - -C "$tmp"
				node "$tmp/mesh/install.mjs" install ${force ? "--force" : ""}`;
      const output = await remoteSh(
        label,
        `result=$(sh -c ${shq(script)} 2>&1); status=$?; printf 'MESH>%s<MESH\\n' "$(printf '%s:%s' "$status" "$result" | base64 | tr -d '\\n')"`,
        60,
      );
      if (!output.startsWith("0:")) throw Error(output || "Missing installer response");
      report.push({ host: label, result: output.slice(2) });
    } catch (err) {
      report.push({ host: label, error: err.message });
    }
  }
  return { report };
}
