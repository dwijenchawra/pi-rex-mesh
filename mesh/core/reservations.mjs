import { watch, writeFileSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import { root } from "./paths.mjs";

// Subscribe before checking, and coalesce events during an asynchronous check.
export function waitForChange(dir, check, timeout, error, match = () => true) {
  return new Promise((resolve, reject) => {
    let busy = false,
      dirty = false,
      done = false;
    const observer = watch(dir, (_type, file) => {
      if (!file || match(file)) void run();
    });
    const end = (err, value) => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      observer.close();
      if (err) reject(err);
      else resolve(value);
    };
    const deadline = setTimeout(() => end(error), timeout);
    observer.on("error", end);
    async function run() {
      if (done) return;
      if (busy) {
        dirty = true;
        return;
      }
      busy = true;
      try {
        do {
          dirty = false;
          const value = await check();
          if (value) return end(null, value);
        } while (dirty && !done);
      } catch (e) {
        end(e);
      } finally {
        busy = false;
      }
    }
    // Let libuv arm the watch before reconciling an immediate release on macOS.
    setImmediate(run);
  });
}

// Both the long-running listener and one-shot Rex helpers share this lease.
export async function reserve(key, work, wait = 0) {
  const dir = join(root, "reservations");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = join(dir, key);
  const deadline = Date.now() + wait;
  for (;;) {
    try {
      writeFileSync(lock, randomUUID(), { flag: "wx", mode: 0o600 });
      break;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      const info = statSync(lock, { throwIfNoEntry: false });
      if (!info) continue;
      if (Date.now() - info.mtimeMs > (key === "release" ? 300000 : 120000)) {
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
      try {
        await waitForChange(
          lock,
          () => statSync(lock, { throwIfNoEntry: false })?.ino !== info.ino,
          deadline - Date.now(),
          Error(key + " is already reserved"),
        );
      } catch (err) {
        if (err.code !== "ENOENT") throw err;
      }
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
    const dir = join(root, "agents");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const peer = await waitForChange(
      dir,
      async () => {
        const agent = await find(spec.name);
        if (agent?.launchId === launchId && agent.harness === spec.harness) return agent;
      },
      timeout,
      Error(
        "Registration timed out for " +
          spec.name +
          " in " +
          handle.session_id +
          ". Inspect the terminal before retrying.",
      ),
      (file) => file.endsWith(".json"),
    );
    return { ...handle, id: peer.id, registered: true };
  });
}
