// Public identity advertisements run on the private network only. This endpoint
// cannot accept RPCs or grant trust. All agent traffic still requires mTLS.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { X509Certificate } from "node:crypto";
import { createServer, get } from "node:http";
import { isIPv4 } from "node:net";
import { existsSync, readFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { reserve } from "../core/reservations.mjs";
import { root, config, atomicJSON } from "../core/paths.mjs";
const run = promisify(execFile);
export const directory = join(root, "tailnet");
export const peerFile = join(directory, "peers.json");
const candidatesFile = join(directory, "candidates.json");
const port = 47640;
const labelOK = (s) => typeof s === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(s);
export function tailIP(ip) {
  return (
    typeof ip === "string" &&
    isIPv4(ip) &&
    ip.startsWith("100.") &&
    +ip.split(".")[1] >= 64 &&
    +ip.split(".")[1] <= 127
  );
}
async function ts(...args) {
  const { stdout } = await run("tailscale", args, { timeout: 5000, maxBuffer: 8 << 20 });
  return JSON.parse(stdout);
}
export async function inventory() {
  const status = await ts("status", "--json");
  if (!status.Self?.ID || status.BackendState !== "Running") throw Error("Tailscale is not running");
  const nodes = [status.Self, ...Object.values(status.Peer ?? {})]
    .filter((p) => p.ID && p.TailscaleIPs?.some(tailIP))
    .map((p) => ({
      id: p.ID,
      ip: p.TailscaleIPs.find(tailIP),
      dns: p.DNSName,
      online: p.Online,
      owner: p.UserID,
      tags: p.Tags ?? [],
    }));
  const me = nodes.find((n) => n.id === status.Self.ID);
  if (!me) throw Error("No local Tailscale IPv4 address");
  return { me, nodes };
}
export async function verify(ip, id, tag) {
  if (!tailIP(ip) || !id) throw Error("Missing device identity");
  const { Node } = await ts("whois", "--json", ip);
  if (Node?.StableID !== id || (tag && !Node.Tags?.includes(tag)))
    throw Error("Tailscale device identity mismatch");
  return Node;
}
export function allowed(node, me, tag = config.autoEnrollTag) {
  return (
    !!(node.owner && node.owner === me.owner && !node.tags.length && !me.tags.length) ||
    !!(tag && /^tag:[\w-]+$/.test(tag) && node.tags.includes(tag))
  );
}
export function bind(entries, nodes) {
  // Never transfer a pin to another machine when an IP gets recycled.
  return entries.map((entry) => {
    const node = nodes.find((n) => (entry.nodeId ? n.id === entry.nodeId : n.ip === entry.ip));
    if (!node || (entry.requiredTag && !node.tags.includes(entry.requiredTag)))
      return { ...entry, unavailable: true };
    return { ...entry, ip: node.ip, nodeId: node.id };
  });
}
export function info(entry) {
  const cert = new X509Certificate(entry.cert);
  return {
    self: entry.self,
    nodeId: entry.nodeId,
    ip: entry.ip,
    fingerprint: cert.fingerprint256,
    expires: cert.validTo,
    daysLeft: Math.floor((Date.parse(cert.validTo) - Date.now()) / 86400000),
  };
}
function checked(entry, node) {
  if (!labelOK(entry.self) || entry.nodeId !== node.id || entry.ip !== node.ip)
    throw Error("Incorrect advertisement");
  const cert = new X509Certificate(entry.cert);
  if (
    cert.subject !== "CN=" + entry.self ||
    !cert.verify(cert.publicKey) ||
    Date.parse(cert.validFrom) > Date.now() ||
    Date.parse(cert.validTo) <= Date.now()
  )
    throw Error("Invalid identity certificate");
  return { self: entry.self, ip: node.ip, nodeId: node.id, cert: cert.toString() };
}
export function advertise(me, local, onHello) {
  const server = createServer({ maxHeaderSize: 2048, requestTimeout: 3000 }, async (req, res) => {
    try {
      if (req.method !== "GET" || req.url !== "/v1/identity") throw Error("Bad request");
      const ip = req.socket.remoteAddress;
      const { nodes } = await inventory();
      const client = nodes.find((n) => n.ip === ip);
      if (!client || !allowed(client, me)) throw Error("Unknown device");
      await verify(ip, client.id);
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(local));
      if (req.headers["x-mesh-hello"] === "1" && !loadedPeers().some((p) => p.nodeId === client.id))
        onHello?.(client);
    } catch {
      res.writeHead(403).end();
    }
  });
  server.maxConnections = 16;
  server.setTimeout(4000, (s) => s.destroy());
  return server.listen(port, me.ip);
}
async function fetchIdentity(me, node, announce) {
  const entry = await new Promise((resolve, reject) => {
    const req = get(
      {
        host: node.ip,
        localAddress: me.ip,
        port,
        path: "/v1/identity",
        headers: announce ? { "X-Mesh-Hello": "1" } : {},
        agent: false,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(Error("Discovery refused"));
          return;
        }
        let body = "";
        res.on("error", reject);
        res.on("data", (chunk) => {
          body += chunk;
          if (body.length > 8192) res.destroy(Error("Oversized advertisement"));
        });
        res.on("end", () => {
          try {
            resolve(JSON.parse(body));
          } catch {
            reject(Error("Invalid advertisement"));
          }
        });
      },
    );
    const timer = setTimeout(() => req.destroy(Error("Discovery timeout")), 3000);
    req.on("close", () => clearTimeout(timer));
    req.on("error", reject);
  });
  await verify(node.ip, node.id);
  return checked(entry, node);
}
export function loadedPeers() {
  return existsSync(peerFile) ? JSON.parse(readFileSync(peerFile, "utf8")) : [];
}
export function admit(entries, entry) {
  if (
    entries.some(
      (p) =>
        p.nodeId === entry.nodeId ||
        p.self === entry.self ||
        p.ip === entry.ip ||
        info(p).fingerprint === info(entry).fingerprint,
    )
  )
    throw Error("Conflicting enrollment. Review existing pins.");
  return [...entries, entry];
}
export async function discoverPeers({ approveId, pin, announce = false, network } = {}) {
  const { me, nodes } = network ?? (await inventory());
  const entries = loadedPeers();
  if (!entries.some((p) => p.nodeId === me.id && p.self === config.self))
    throw Error("Run mesh-tool doctor to initialize the local identity first");
  if (entries.some((p) => !p.nodeId)) throw Error("Run mesh-tool doctor to upgrade legacy pins");
  const candidates = nodes.filter(
    (n) =>
      n.id !== me.id && n.online && allowed(n, me) && (announce || !entries.some((p) => p.nodeId === n.id)),
  );
  const found = [];
  for (let i = 0; i < candidates.length; i += 6) {
    await Promise.all(
      candidates.slice(i, i + 6).map(async (n) => {
        try {
          found.push({ entry: await fetchIdentity(me, n, announce), node: n });
        } catch {
          /* most tailnet devices do not run mesh */
        }
      }),
    );
  }
  return reserve(
    "enrollment",
    () => {
      let current = loadedPeers();
      const pending = [],
        added = [];
      for (const { entry, node } of found) {
        if (current.some((p) => p.nodeId === node.id)) continue;
        const summary = info(entry);
        const explicit = approveId === node.id && pin === summary.fingerprint;
        const tag = config.autoEnrollTag;
        if (!explicit && !(tag && /^tag:[\w-]+$/.test(tag) && node.tags.includes(tag))) {
          pending.push(summary);
          continue;
        }
        try {
          current = admit(current, explicit ? entry : { ...entry, requiredTag: tag });
          added.push(summary);
        } catch (e) {
          pending.push({ ...summary, error: e.message });
        }
      }
      if (approveId && !added.some((p) => p.nodeId === approveId))
        throw Error("No matching live candidate and fingerprint");
      if (added.length) atomicJSON(peerFile, current);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      atomicJSON(candidatesFile, { at: Date.now(), pending });
      return { enrolled: bind(current, nodes).map(info), pending, added };
    },
    2000,
  );
}
export async function approve(id, pin) {
  if (!id || !pin) throw Error("approve NODE_ID SHA256_FINGERPRINT");
  return discoverPeers({ approveId: id, pin });
}
export function pendingPeers() {
  if (!existsSync(candidatesFile)) return [];
  const value = JSON.parse(readFileSync(candidatesFile, "utf8"));
  return value.pending;
}
