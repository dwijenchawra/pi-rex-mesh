#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { listAgents, find, readAgent } from "./core/registry.mjs";
import { deliver } from "./core/messaging.mjs";
import { confirmedSpawn } from "./core/reservations.mjs";
export { listAgents, readAgent, deliver };
export { knock } from "./core/registry.mjs";
export async function dispatch([cmd, ...args], peer) {
  if (cmd === "release") {
    const { receiveRelease } = await import("./fleet.mjs");
    return receiveRelease(args[0], peer);
  }
  if (cmd === "ping") return "ok";
  if (cmd === "list") return listAgents();
  if (cmd === "read") return readAgent(args[0], Math.max(1, Math.min(100, Number(args[1]) || 20)));
  if (cmd === "deliver") {
    const message = JSON.parse(Buffer.from(args[1], "base64").toString("utf8"));
    if (typeof message.text !== "string") throw Error("Invalid message");
    if (peer && message.from?.host !== peer) throw Error("Sender host mismatch");
    return deliver(args[0], message);
  }
  if (cmd === "spawn") {
    const { launch, normalizeLaunch } = await import("./launchers.mjs");
    const spec = JSON.parse(Buffer.from(args[0], "base64").toString("utf8"));
    const { name, transport } = normalizeLaunch(spec);
    if (peer && transport !== "tailscale") throw Error("Unexpected transport");
    return confirmedSpawn({ ...spec, name, harness: spec.harness ?? "pi" }, find, launch);
  }
  throw Error("Unsupported mesh operation");
}

const isMain = () => {
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
};
if (isMain()) {
  const args = process.argv.slice(2);
  const b64 = args.includes("--b64");
  const [cmd, ...rest] = args.filter((x) => x !== "--b64");
  let result;
  try {
    result = await dispatch([cmd, ...rest]);
  } catch (error) {
    if (!b64) {
      console.error(error.message);
      process.exit(1);
    }
    result = { meshError: error.message };
  }
  const text = typeof result === "string" ? result : JSON.stringify(result);
  process.stdout.write(b64 ? `MESH>${Buffer.from(text).toString("base64")}<MESH` : text + "\n");
}
