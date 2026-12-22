import { execFileSync } from "node:child_process";
import { homedir, hostname } from "node:os";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import {
  existsSync,
  readFileSync,
  mkdirSync,
  renameSync,
  symlinkSync,
  readlinkSync,
  lstatSync,
  unlinkSync,
  copyFileSync,
  realpathSync,
} from "node:fs";
import { home, piDir, root, config, configPath, atomicJSON } from "./core/paths.mjs";
import { source, packageRoot, version, cli, control } from "./core/package.mjs";
import { validName } from "./harnesses.mjs";
import { service, serviceFile } from "./service/manager.mjs";

const mkdir = (p) => mkdirSync(p, { recursive: true, mode: 0o700 });
const hash = (b) => createHash("sha256").update(b).digest("hex");
const stat = (p) => lstatSync(p, { throwIfNoEntry: false });
const read = (p) => JSON.parse(readFileSync(p));
const receipt = join(root, "installed.json");
const extension = join(piDir, "extensions/pi-mesh.ts");
const trust = join(home, "release-signers");
const local = join(homedir(), ".local/bin/mesh-tool");
const link = join(home, "bin/mesh-tool");
const wrapper =
  '#!/bin/sh\nexport PATH="$HOME/.pi/agent/bin:$PATH"\nexec "$HOME/.pi/agent/bin/mesh-tool" "$@"\n';
const isWrapper = (p) =>
  p === local &&
  stat(p)?.isFile() &&
  stat(p).size === Buffer.byteLength(wrapper) &&
  readFileSync(p, "utf8") === wrapper;
const piLink = join(piDir, "bin/mesh-tool");
const links = new Map([
  ...["mesh/mesh.mjs", "mesh/meshctl.mjs", "mesh/codex.mjs", "mesh/VERSION", "bin/mesh-tool"].map((f) => [
    join(home, f),
    join(packageRoot, f),
  ]),
  [piLink, link],
  [local, piLink],
]);
function legacyFiles() {
  if (!existsSync(receipt)) {
    if (stat(extension)) throw Error("Unmanaged Pi extension at " + extension);
    return new Map();
  }
  const files = read(receipt);
  if (hash(JSON.stringify(files)) !== "8cd0376d76a5f3f95df9fea8df6f39c31d36e92bba0fdfd5c773cf38bb66956a")
    throw Error("Expected the v24 installer receipt");
  const moves = new Map();
  for (const [f, digest] of Object.entries(files)) {
    const p = f === "extensions/pi-mesh.ts" ? extension : join(home, f);
    if (!stat(p)?.isFile() || hash(readFileSync(p)) !== digest)
      throw Error("Modified or missing v24 file: " + p);
    moves.set(p, f);
  }
  moves.set(receipt, "mesh/installed.json");
  return moves;
}
function registered() {
  const settings = join(piDir, "settings.json");
  return (
    existsSync(settings) &&
    read(settings)
      .packages?.map((p) => (typeof p === "string" ? p : p.source))
      .find((s) => s === source || s?.startsWith(source + "@"))
  );
}
function status() {
  return {
    version: version(),
    host: config.self,
    transport: config.transport || "rex",
    package: registered() || null,
    cli:
      existsSync(local) &&
      (realpathSync(local) === cli ||
        (isWrapper(local) && existsSync(piLink) && realpathSync(piLink) === cli)),
    service: existsSync(serviceFile),
    supervisor: existsSync(control),
    trusted: existsSync(trust),
    updatePeers: config.updatePeers || [],
  };
}
export async function manage(action, args) {
  if (action === "status") return status();
  if (
    process.env.PI_CODING_AGENT_DIR ||
    !registered() ||
    realpathSync(join(piDir, "git", source.slice(4))) !== packageRoot
  )
    throw Error("Requires the default Pi Git installation");
  if (action === "uninstall") {
    if (args.length) throw Error("Expected uninstall without arguments");
    await service("remove");
    const managed = [...links].filter(
      ([p, to]) => isWrapper(p) || (stat(p)?.isSymbolicLink() && readlinkSync(p) === to),
    );
    execFileSync("pi", ["remove", registered(), "--no-approve"], { cwd: homedir(), stdio: "pipe" });
    for (const [p] of managed) unlinkSync(p);
    return { removed: source, retained: home };
  }
  const rex = args.includes("--rex-only");
  const labels = args.filter((a) => a !== "--rex-only");
  if (labels.length > 1 || (labels[0] && config.self && config.self !== labels[0]))
    throw Error("Invalid or conflicting host label");
  const self = validName(config.self || labels[0] || hostname().split(".")[0]);
  const moves = legacyFiles();
  for (const [p, to] of links) {
    if (stat(p) && !moves.has(p) && !isWrapper(p) && (!stat(p).isSymbolicLink() || readlinkSync(p) !== to))
      throw Error("Unmanaged file: " + p);
  }
  mkdir(root);
  if (!existsSync(configPath)) {
    Object.assign(config, rex ? { self } : { self, transport: "tailscale", launcher: "tmux" });
    atomicJSON(configPath, config);
  }
  if (!existsSync(trust)) copyFileSync(join(packageRoot, "release-signers"), trust);
  const backup = moves.size ? join(root, "backups", "v24-" + Date.now()) : undefined;
  const moved = [],
    created = [];
  try {
    for (const [p, f] of moves) {
      const dest = join(backup, f);
      mkdir(dirname(dest));
      renameSync(p, dest);
      moved.push([p, dest]);
    }
    for (const [p, to] of links)
      if (!stat(p)) {
        mkdir(dirname(p));
        symlinkSync(to, p);
        created.push(p);
      }
  } catch (e) {
    for (const p of created.reverse()) unlinkSync(p);
    for (const [p, dest] of moved.reverse()) renameSync(dest, p);
    throw e;
  }
  if (!rex) await service("install");
  return { ...status(), backup };
}
