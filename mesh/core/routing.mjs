import { envelope } from "./protocol.mjs";
import { config } from "./paths.mjs";
import * as rex from "../transports/rex.mjs";
import * as tail from "../transports/tailscale.mjs";
import { dispatch } from "../meshctl.mjs";
import { launchCommand, normalizeAgent } from "../harnesses.mjs";
export const transport = process.env.MESH_TRANSPORT || config.transport || "rex";
const transports = new Map([
  ["rex", { hosts: rex.rexHosts, request: rex.request }],
  ["tailscale", { hosts: tail.hosts, request: tail.route }],
]);
function adapter(via) {
  if (!transports.has(via)) throw Error("Unknown transport: " + via);
  return transports.get(via);
}
export function hosts({ fresh = false, via = transport } = {}) {
  return adapter(via).hosts({ fresh });
}
export async function meshctl(host, args, self, via = transport) {
  const result = host === self ? await dispatch(args) : await adapter(via).request(host, args);
  return typeof result === "string" ? result : JSON.stringify(result);
}
function splitTarget(target, labels) {
  const i = target.indexOf("/");
  return i > 0 && labels.includes(target.slice(0, i))
    ? { host: target.slice(0, i), name: target.slice(i + 1) }
    : { name: target };
}

// ---------- commands ----------
export async function list() {
  const h = await hosts();
  const offline = [];
  const lists = await Promise.all(
    h.hosts.map(async ({ label, ok, error }) => {
      if (!ok) {
        offline.push({ host: label, error });
        return [];
      }
      try {
        return JSON.parse(await meshctl(label, ["list"], h.self)).map((a) => ({
          ...normalizeAgent(a),
          host: label,
        }));
      } catch (e) {
        offline.push({ host: label, error: String(e.message).slice(0, 200) });
        return [];
      }
    }),
  );
  return { self: h.self, agents: lists.flat(), offline };
}

async function resolveTarget(target) {
  const h = await hosts();
  const labels = h.hosts.map((x) => x.label);
  let { host, name } = splitTarget(target, labels);
  if (!host) {
    const { agents } = await list();
    const hit = agents.filter((a) => a.name === name || a.id === name);
    if (hit.length > 1)
      throw new Error(`ambiguous name "${name}": ${hit.map((a) => `${a.host}/${a.name}`).join(", ")}`);
    if (!hit.length) throw new Error(`no agent named "${name}". Call list_agents to see names.`);
    host = hit[0].host;
  }
  return { host, name, self: h.self };
}

export async function deliver(target, msgB64) {
  const { host, name, self } = await resolveTarget(target);
  const msg = envelope(JSON.parse(Buffer.from(msgB64, "base64").toString("utf8")));
  return JSON.parse(
    await meshctl(host, ["deliver", name, Buffer.from(JSON.stringify(msg)).toString("base64")], self),
  );
}

export async function read(target, n) {
  const { host, name, self } = await resolveTarget(target);
  return meshctl(host, ["read", name, String(n || 20)], self);
}

export async function spawnAgent(
  host,
  name,
  cwd,
  promptB64,
  harness = "pi",
  launcher = config.launcher || "rex",
  via = transport,
) {
  launchCommand(harness, name, promptB64);
  if (!["tmux", "rex"].includes(launcher)) throw Error("Unknown launcher");
  if (!["rex", "tailscale"].includes(via)) throw Error("Unknown transport");
  const h = await hosts({ via });
  if (!h.hosts.some((a) => a.label === host)) throw Error("Unknown mesh host: " + host);
  const spec = { name, cwd, prompt: promptB64, harness, launcher, transport: via };
  const payload = Buffer.from(JSON.stringify(spec)).toString("base64");
  return JSON.parse(await meshctl(host, ["spawn", payload], h.self, via));
}
