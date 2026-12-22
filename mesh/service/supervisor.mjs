// Keep the authenticated caller connected to the old listener until the
// replacement has bound both ports. Only a local user can request a handoff.
import { fork } from "node:child_process";
import { createServer, connect } from "node:net";
import { existsSync, unlinkSync, chmodSync } from "node:fs";
import { once } from "node:events";
import { cli, control } from "../core/package.mjs";

function signal(child, expected) {
  return new Promise((resolve, reject) => {
    const done = (err, msg) => {
      clearTimeout(timer);
      child.off("exit", exited);
      child.off("message", read);
      child.off("error", done);
      if (err) reject(err);
      else resolve(msg);
    };
    function read(m) {
      if (m?.event === expected) done(null, m);
    }
    const exited = () => done(Error("Listener exited before " + expected));
    const timer = setTimeout(() => done(Error("Listener timeout: " + expected)), 20000);
    child.on("message", read).once("exit", exited).once("error", done);
  });
}
export async function supervise() {
  let current,
    busy = false,
    closing = false;
  const children = new Set();
  function quit(code) {
    closing = true;
    for (const child of children) child.kill();
    server.close();
    process.exitCode = code;
  }
  async function replace() {
    const old = current;
    if (old) {
      current = undefined;
      const drained = signal(old, "draining");
      old.send("drain");
      await drained;
    }
    const child = fork(cli, ["serve"], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
    children.add(child);
    child.once("exit", () => {
      children.delete(child);
      if (!closing && child === current) quit(1);
    });
    try {
      const ready = await signal(child, "ready");
      current = child;
      return ready.version;
    } catch (err) {
      child.kill();
      throw err;
    }
  }
  const server = createServer((socket) => {
    socket.setTimeout(35000, () => socket.destroy());
    socket.on("error", () => {});
    socket.once("data", async (data) => {
      if (data.toString() !== "reload\n" || busy) return socket.end("error: busy or invalid request\n");
      busy = true;
      try {
        socket.end((await replace()) + "\n");
      } catch (e) {
        socket.end("error: " + e.message + "\n");
      } finally {
        busy = false;
      }
    });
  });
  for (const sig of ["SIGTERM", "SIGINT"]) process.once(sig, () => quit(0));
  if (existsSync(control)) {
    const probe = connect(control);
    try {
      await once(probe, "connect");
      probe.destroy();
      throw Error("Already supervised");
    } catch (e) {
      if (e.code !== "ECONNREFUSED") throw e;
      unlinkSync(control);
    }
  }
  server.listen(control);
  await once(server, "listening");
  chmodSync(control, 0o600);
  busy = true;
  try {
    await replace();
  } catch (e) {
    quit(1);
    throw e;
  } finally {
    busy = false;
  }
}
