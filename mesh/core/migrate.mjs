import { mkdirSync, existsSync, lstatSync, renameSync, symlinkSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { home, piDir } from "./paths.mjs";

// A v20 installation may still be serving live agents. Rename in place so their
// open directory watches and socket inodes remain valid, then link old paths.
export function migrate(dry) {
  if (home === piDir) return;
  const legacy = existsSync(join(piDir, "mesh/installed.json"));
  const plan = [];
  for (const item of ["mesh", "mesh.json", "bin/mesh-tool"]) {
    const src = join(piDir, item),
      dest = join(home, item);
    const stat = lstatSync(src, { throwIfNoEntry: false });
    if (!stat) continue;
    if (stat.isSymbolicLink() && readlinkSync(src) === dest) continue;
    if (!legacy || stat.isSymbolicLink() || existsSync(dest))
      throw Error("Cannot migrate conflicting path " + src);
    plan.push([src, dest]);
  }
  if (!plan.length) return;
  console.log("Migrate mesh to " + home + " with compatibility links");
  if (dry) return;
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(join(home, "bin"), { recursive: true });
  for (const [src, dest] of plan) {
    renameSync(src, dest);
    try {
      symlinkSync(dest, src);
    } catch (e) {
      renameSync(dest, src);
      throw e;
    }
  }
}
