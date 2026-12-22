import { version } from "../core/package.mjs";
import { once } from "node:events";
import { PROTOCOL_VERSION } from "../core/protocol.mjs";
import { watchNetwork, coalesce } from "./events.mjs";
import tls from "node:tls";
import { X509Certificate, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { watch, existsSync, mkdirSync, readFileSync, chmodSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { root as meshRoot, config, atomicJSON } from "../core/paths.mjs";
import {
  directory as root,
  tailIP,
  loadedPeers,
  advertise,
  inventory,
  bind,
  verify,
  peerFile,
  info,
  pendingPeers,
  discoverPeers,
} from "./discovery.mjs";
export { tailIP, discoverPeers, approve } from "./discovery.mjs";
const keyPath = join(root, "private.pem"),
  certPath = join(root, "public.pem");
const defaultPort = 47639;
export function identity(self) {
  if (!/^[A-Za-z0-9_.-]+$/.test(self || "")) throw Error("Configure self in mesh.json first");
  const ip = execFileSync("tailscale", ["ip", "-4"], { encoding: "utf8" }).trim();
  if (!tailIP(ip)) throw Error("No Tailscale IPv4 address");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!existsSync(keyPath) && !existsSync(certPath)) {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:P-256",
        "-nodes",
        "-days",
        "365",
        "-subj",
        "/CN=" + self,
        "-keyout",
        keyPath,
        "-out",
        certPath,
      ],
      { stdio: "pipe" },
    );
    chmodSync(keyPath, 0o600);
  }
  return { self, ip, cert: readFileSync(certPath, "utf8") };
}
export function settings(self, entries = loadedPeers()) {
  const peers = new Map(),
    ips = new Set(),
    fingerprints = new Set();
  for (const { self: label, ip, cert, nodeId, requiredTag, unavailable } of entries) {
    if (unavailable) continue;
    const pin = new X509Certificate(cert).fingerprint256;
    if (
      typeof label !== "string" ||
      !/^[A-Za-z0-9_.-]+$/.test(label) ||
      !tailIP(ip) ||
      peers.has(label) ||
      ips.has(ip) ||
      fingerprints.has(pin)
    )
      throw Error("Invalid or duplicate tailnet identity");
    peers.set(label, { label, ip, cert, pin, nodeId, requiredTag });
    ips.add(ip);
    fingerprints.add(pin);
  }
  const me = peers.get(self);
  const cert = readFileSync(certPath);
  if (
    !me ||
    me.pin !== new X509Certificate(cert).fingerprint256 ||
    !Object.values(networkInterfaces())
      .flat()
      .some((a) => a.address === me.ip)
  )
    throw Error("Local Tailscale identity mismatch");
  return {
    self,
    me,
    peers,
    options: {
      cert,
      key: readFileSync(keyPath),
      minVersion: "TLSv1.3",
      ca: entries.map((p) => p.cert),
      rejectUnauthorized: true,
    },
  };
}

// One bounded JSON frame per authenticated connection. Never retry a mutation automatically.
function receive(socket, max, callback) {
  let bytes = 0,
    buffers = [];
  const data = (chunk) => {
    bytes += chunk.length;
    if (bytes > max) return socket.destroy(Error("Frame too large"));
    buffers.push(chunk);
    if (!chunk.includes(10)) return;
    socket.off("data", data);
    try {
      callback(JSON.parse(Buffer.concat(buffers).toString("utf8")));
    } catch {
      socket.destroy(Error("Invalid frame"));
    }
  };
  socket.on("data", data);
}
export function request(cfg, label, operation, args = [], port = defaultPort) {
  const peer = cfg.peers.get(label);
  if (!peer) throw Error("Unenrolled host " + label);
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const socket = tls.connect({
      ...cfg.options,
      host: peer.ip,
      localAddress: cfg.me.ip,
      port,
      checkServerIdentity: (_host, cert) =>
        cert.fingerprint256 === peer.pin ? undefined : Error("Peer certificate mismatch"),
    });
    const deadline = setTimeout(
      () => socket.destroy(Error("Tailscale request timed out")),
      operation === "release" ? 240000 : operation === "spawn" ? 45000 : 8000,
    );
    socket.on("error", reject);
    socket.on("close", () => {
      clearTimeout(deadline);
      reject(Error("Tailscale connection closed"));
    });
    socket.once("secureConnect", () => {
      if (!socket.authorized || socket.getPeerCertificate().fingerprint256 !== peer.pin)
        return socket.destroy(Error("Untrusted server"));
      receive(socket, 8 << 20, (reply) => {
        if (reply.id !== id) reject(Error("Unexpected response ID"));
        else if (reply.error) reject(Error(reply.error));
        else resolve(reply.result);
        socket.destroy();
      });
      socket.write(JSON.stringify({ v: PROTOCOL_VERSION, id, operation, args }) + "\n");
    });
  });
}
export function serve(cfg, dispatch, port = defaultPort) {
  const server = tls.createServer({ ...cfg.options, requestCert: true, handshakeTimeout: 5000 }, (socket) => {
    socket.on("error", () => {});
    socket.setTimeout(12000, () => socket.destroy());
    const peer = [...cfg.peers.values()].find((p) => p.ip === socket.remoteAddress);
    if (!socket.authorized || !peer || socket.getPeerCertificate().fingerprint256 !== peer.pin)
      return socket.destroy();
    receive(socket, 256 << 10, (frame) => {
      const { v, id, operation, args } = frame;
      if (v !== PROTOCOL_VERSION || typeof id !== "string" || !Array.isArray(args)) return socket.destroy();
      socket.setTimeout(operation === "release" ? 240000 : 50000);
      const reply = (data) => socket.end(JSON.stringify({ id, ...data }) + "\n");
      Promise.resolve()
        .then(() => cfg.authorize?.(peer, operation))
        .then(() => dispatch([operation, ...args], peer.label))
        .then(
          (result) => reply({ result }),
          (error) => reply({ error: error.message }),
        );
    });
  });
  server.maxConnections = 48;
  return server.listen(port, cfg.me.ip, () =>
    console.log("Mesh listening on " + cfg.me.ip + ":" + server.address().port),
  );
}

export async function tailIdentity() {
  const { me } = await inventory();
  return { ...identity(config.self), nodeId: me.id };
}
// Upgrade v20 pins once. Afterwards stable IDs, never stale IPs, select routes.
async function snapshot(network) {
  const { nodes, me } = network ?? (await inventory());
  let original = loadedPeers();
  if (!original.length) {
    original = [await tailIdentity()];
    atomicJSON(peerFile, original);
  }
  const entries = bind(original, nodes);
  if (entries.find((p) => p.self === config.self)?.nodeId !== me.id)
    throw Error("Local node ID does not match enrollment");
  if (original.some((p) => !p.nodeId)) {
    for (const entry of entries) {
      if (entry.unavailable) throw Error("Cannot identify legacy pin " + entry.self);
      if (entry.nodeId !== me.id) await verify(entry.ip, entry.nodeId);
    }
    atomicJSON(peerFile, entries);
  }
  const cfg = settings(config.self, entries);
  cfg.authorize = (peer, operation) => {
    if (config.permissions && !["ping", "release"].includes(operation)) {
      const grants = Object.hasOwn(config.permissions, peer.label) ? config.permissions[peer.label] : [];
      if (!Array.isArray(grants) || !grants.includes(operation === "changed" ? "list" : operation))
        throw Error("Operation denied by mesh permissions");
    }
    return verify(peer.ip, peer.nodeId, peer.requiredTag);
  };
  return { entries, me, cfg };
}
export async function hosts({ fresh = false } = {}) {
  const { entries, cfg } = await snapshot();
  const hosts = await Promise.all(
    entries.map(async (p) => {
      const self = p.self === config.self;
      const row = { label: p.self, self, ip: p.ip, nodeId: p.nodeId };
      try {
        if (p.unavailable) throw Error("Not visible in Tailscale");
        if (fresh && !self) await request(cfg, p.self, "ping");
        return { ...row, ok: true };
      } catch (e) {
        return { ...row, ok: false, error: e.message };
      }
    }),
  );
  return { self: config.self, transport: "tailscale", hosts, pending: pendingPeers() };
}
export async function doctor() {
  const { entries } = await snapshot();
  const certificates = entries.map(info);
  return {
    ...(await hosts({ fresh: true })),
    certificates,
    renew: certificates.filter((c) => c.daysLeft < 30).map((c) => c.self),
  };
}
export async function route(label, [op, ...args]) {
  const { cfg } = await snapshot();
  return request(cfg, label, op, args);
}

// A broken subscription invalidates the local view. Stop serving it and let
// launchd/systemd restart with an initial snapshot and fresh watches.
export async function serveMesh() {
  const { dispatch, knock } = await import("../meshctl.mjs");
  const { find } = await import("../core/registry.mjs");
  const agents = join(meshRoot, "agents");
  for (const dir of [agents, root]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  let key,
    topology,
    listener,
    beacon,
    current,
    notice,
    draining = false;
  const loadedVersion = version();
  const fatal = (err) => {
    console.error("Mesh subscription stopped:", err.message);
    process.exit(1);
  };
  const warn = (err) => console.error(err.message);
  async function dashboard() {
    const master = await find("master");
    if (master?.sock) await knock(master.sock, "changed");
  }
  function handle(args, peer) {
    if (args[0] === "changed") return dashboard().then(() => "ok");
    return dispatch(args, peer);
  }
  // Send invalidations only to hosts allowed to read this registry.
  function changed() {
    clearTimeout(notice);
    notice = setTimeout(() => {
      if (!current) return;
      for (const label of current.peers.keys()) {
        if (label === current.self) continue;
        if (config.permissions && !config.permissions[label]?.includes?.("list")) continue;
        request(current, label, "changed").catch(() => {});
      }
    }, 150);
  }
  let announce = false;
  const discover = coalesce(async () => {
    const hello = announce;
    announce = false;
    await discoverPeers({ announce: hello });
  }, warn);
  const refresh = coalesce(async () => {
    const network = await inventory();
    const { entries, me, cfg } = await snapshot(network);
    if (draining) return;
    const next = JSON.stringify([entries, me]);
    const view = JSON.stringify(network.nodes.sort((a, b) => a.id.localeCompare(b.id)));
    const pinsChanged = next !== key;
    if (pinsChanged) {
      listener?.close();
      beacon?.close();
      current = cfg;
      listener = serve(cfg, handle);
      beacon = advertise(
        me,
        entries.find((p) => p.self === config.self),
        () => discover(),
      );
      await Promise.all([once(listener, "listening"), once(beacon, "listening")]);
      if (!key) process.send?.({ event: "ready", version: loadedVersion });
      key = next;
    }
    if (pinsChanged || view !== topology) {
      announce = true;
      topology = view;
      void discover();
      dashboard().catch(warn);
      changed();
    }
  }, fatal);
  const pins = watch(root, (_, file) => {
    if (!file || file === "peers.json") void refresh();
  });
  pins.on("error", fatal);
  const registry = watch(agents, (_, file) => {
    if (!file || file.endsWith(".json")) changed();
  });
  registry.on("error", fatal);
  const stop = watchNetwork(() => void refresh(), fatal);
  if (process.send) {
    process.once("disconnect", () => {
      stop();
      process.exit(0);
    });
    process.on("message", (command) => {
      if (command !== "drain" || draining) return;
      draining = true;
      pins.close();
      registry.close();
      stop();
      clearTimeout(notice);
      // close() releases the listening port synchronously, draining in-flight requests.
      beacon.close();
      let flushed = false,
        closed = false;
      listener.close(() => {
        closed = true;
        if (flushed) process.exit(0);
      });
      process.send({ event: "draining" }, () => {
        flushed = true;
        if (closed) process.exit(0);
      });
    });
  }
  for (const signal of ["SIGINT", "SIGTERM"])
    process.once(signal, () => {
      stop();
      process.exit(0);
    });
}
