import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, copyFileSync, rmSync, existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { home, piDir, config } from "./core/paths.mjs";
import { source, url, packageRoot, control } from "./core/package.mjs";
import { reserve } from "./core/reservations.mjs";
import { latest, verifyRelease, validateRequest } from "./release.mjs";
import { serviceFile } from "./service/manager.mjs";

export function allowRelease(peer, settings = config) {
  if (peer !== undefined && (!Array.isArray(settings.updatePeers) || !settings.updatePeers.includes(peer)))
    throw Error("Peer lacks update permission");
}
export async function receiveRelease(encoded, peer) {
  allowRelease(peer);
  if (typeof encoded !== "string" || encoded.length > 1024) throw Error("Invalid release payload");
  const request = JSON.parse(Buffer.from(encoded, "base64").toString());
  validateRequest(request);
  const installed = join(piDir, "git", source.slice(4));
  if (!existsSync(installed) || realpathSync(installed) !== packageRoot)
    throw Error("Requires the managed Git package");
  return reserve("release", async () => {
    const tmp = mkdtempSync(join(home, "update-"));
    try {
      const file = join(tmp, "release.mjs");
      copyFileSync(join(packageRoot, "mesh/release.mjs"), file);
      const opts = {
        root: packageRoot,
        home,
        source,
        url,
        request,
        managed: existsSync(serviceFile) || existsSync(control),
      };
      const result = await promisify(execFile)(process.execPath, [file, "apply", JSON.stringify(opts)], {
        cwd: tmp,
        timeout: 225000,
      });
      return JSON.parse(result.stdout);
    } catch (e) {
      throw Error(e.stderr?.trim() || e.message);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
}

export async function fleet(action, args) {
  const { hosts, meshctl, transport } = await import("./core/routing.mjs");
  let target,
    tag,
    dry = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--dry-run") dry = true;
    else if (arg === "--version" && action === "update" && args[i + 1])
      tag = "v" + args[++i].replace(/^v/, "");
    else if (!target && (arg === "--all" || !arg.startsWith("-"))) target = arg;
    else throw Error("Expected [--all|HOST] [--version X.Y.Z] [--dry-run]");
  }
  const local = config.self || "local";
  const h = target ? await hosts({ fresh: true }) : { self: local, hosts: [{ label: local, ok: true }] };
  const selected = h.hosts
    .filter((x) => !target || target === "--all" || x.label === target)
    .sort((a, b) => Number(a.label === h.self) - Number(b.label === h.self));
  if (!selected.length || (target === "--all" && !selected.some((x) => x.label === h.self)))
    throw Error("Unknown host or missing local identity");
  if (selected.some((x) => !x.ok))
    throw Error(
      "Unreachable: " +
        selected
          .filter((x) => !x.ok)
          .map((x) => x.label)
          .join(", "),
    );
  const pin =
    action === "update" ? verifyRelease(url, join(home, "release-signers"), tag || latest(url)) : {};
  const report = { transport, action, dry, ...pin, hosts: [] };
  for (const check of dry ? [true] : [true, false]) {
    const encoded = Buffer.from(JSON.stringify({ action, dry: check, ...pin })).toString("base64");
    for (const host of selected) {
      const row = { host: host.label, phase: check ? "preflight" : "apply" };
      try {
        Object.assign(row, JSON.parse(await meshctl(host.label, ["release", encoded], h.self)));
        if (!check && host.label !== h.self && (await meshctl(host.label, ["ping"], h.self)) !== "ok")
          throw Error("Post-update ping failed");
      } catch (e) {
        row.error = e.message;
        report.error = host.label + ": " + e.message;
      }
      report.hosts.push(row);
      if (report.error) return report;
    }
  }
  return report;
}
