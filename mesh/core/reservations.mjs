import { mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { root } from "./paths.mjs";

// Both the long-running listener and one-shot Rex helpers share this lease.
export async function reserve(key, work, wait = 0) {
  const dir = join(root, "reservations");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = join(dir, key);
  const deadline = Date.now() + wait;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      const info = statSync(lock, { throwIfNoEntry: false });
      if (!info) continue;
      if (Date.now() - info.mtimeMs > 120000) {
        const stale = lock + ".expired-" + randomUUID();
        try {
          renameSync(lock, stale);
          rmSync(stale, { recursive: true });
        } catch (err) {
          if (err.code !== "ENOENT") throw err;
        }
        continue;
      }
      if (Date.now() >= deadline) throw Error(key + " is already reserved");
      await delay(20);
    }
  }
  const inode = statSync(lock).ino;
  try {
    return await work();
  } finally {
    if (statSync(lock, { throwIfNoEntry: false })?.ino === inode) rmSync(lock, { recursive: true });
  }
}
export async function confirmedSpawn(spec, find, launch, timeout = 16000) {
  return reserve("spawn-" + spec.name, async () => {
    if (await find(spec.name)) throw Error(spec.name + " is taken");
    const launchId = randomUUID();
    const handle = await launch({ ...spec, launchId });
    const until = Date.now() + timeout;
    do {
      const peer = await find(spec.name);
      if (peer?.launchId === launchId && peer.harness === spec.harness)
        return { ...handle, id: peer.id, registered: true };
      await delay(120);
    } while (Date.now() < until);
    throw Error(
      "Registration timed out for " +
        spec.name +
        " in " +
        handle.session_id +
        ". Inspect the terminal before retrying.",
    );
  });
}
