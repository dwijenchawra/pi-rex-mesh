#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { realpathSync } from "node:fs";
import { hosts, list, deliver, read, spawnAgent } from "./core/routing.mjs";
import { discoverPeers as discover } from "./transports/discovery.mjs";
import { discover as discoverRex, sync, version } from "./transports/rex.mjs";
export * from "./core/routing.mjs";
export { sync, version, discover };
export { serveMesh as serve, tailIdentity, discoverPeers, approve, doctor } from "./transports/tailscale.mjs";
// ---------- CLI ----------
if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  const [cmd, ...a] = process.argv.slice(2);
  const out = (v) => process.stdout.write((typeof v === "string" ? v : JSON.stringify(v)) + "\n");
  try {
    if (cmd === "hosts") out(await hosts({ fresh: a.includes("--fresh") }));
    else if (cmd === "list") out(await list());
    else if (cmd === "deliver") out(await deliver(a[0], a[1]));
    else if (cmd === "read") out(await read(a[0], a[1]));
    else if (cmd === "spawn") out(await spawnAgent(a[0], a[1], a[2], a[3], a[4], a[5], a[6]));
    else if (cmd === "sync") {
      const result = await sync({ force: a.includes("--force"), targets: a.filter((x) => x !== "--force") });
      out(result);
      if (result.report.some((x) => x.error)) process.exitCode = 1;
    } else if (cmd === "version") out(String(version()));
    else if (cmd === "discover-rex") out(await discoverRex());
    else if (cmd === "discover") out(await discover());
    else {
      console.error("usage: mesh.mjs hosts|list|deliver|read|spawn|sync|version");
      process.exit(2);
    }
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
