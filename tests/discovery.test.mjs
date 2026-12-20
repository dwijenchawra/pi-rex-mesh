import { test, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, unlinkSync, rmSync } from "node:fs";
const home = mkdtempSync("/tmp/mesh-discovery-");
after(() => rmSync(home, { recursive: true, force: true }));
process.env.PI_CODING_AGENT_DIR = home;
const { allowed, bind, verify, inventory, admit } = await import("../mesh/transports/discovery.mjs");
const { confirmedSpawn } = await import("../mesh/core/reservations.mjs");
const { deliver, recover, pending } = await import("../mesh/core/messaging.mjs");
const root = join(home, "mesh");
test("Tailscale inventory and WhoIs must agree on the device and required tag", async () => {
  const local = { ID: "a", TailscaleIPs: ["100.88.1.1"], UserID: 1, Online: true };
  const peer = { ...local, ID: "b", TailscaleIPs: ["100.88.1.2"] };
  const status = { BackendState: "Running", Self: local, Peer: { b: peer } };
  writeFileSync(
    join(home, "tailscale"),
    '#!/bin/sh\ncase "$1" in\nstatus) echo \'' +
      JSON.stringify(status) +
      '\';;\nwhois) echo \'{"Node":{"StableID":"b","Tags":["tag:mesh"]}}\';;\nesac\n',
    { mode: 0o700 },
  );
  process.env.PATH = home + ":" + process.env.PATH;
  const { me, nodes } = await inventory();
  assert.equal(me.id, "a");
  assert.ok(allowed(nodes[1], me));
  assert.ok(!allowed({ ...nodes[1], owner: 2 }, me));
  assert.ok(allowed({ ...nodes[1], owner: 2, tags: ["tag:mesh"] }, me, "tag:mesh"));
  await verify(nodes[1].ip, "b", "tag:mesh");
  await assert.rejects(verify(nodes[1].ip, "a"), /mismatch/);
  await assert.rejects(verify(nodes[1].ip, "b", "tag:other"), /mismatch/);
});
test("pin follows stable ID, rejects IP reuse, label conflict and lost tag", () => {
  const p = { nodeId: "a", self: "alpha", ip: "100.64.1.1" };
  const nodes = [
    { id: "other", ip: p.ip, tags: [] },
    { id: "a", ip: "100.64.1.2", tags: [] },
  ];
  assert.equal(bind([p], nodes)[0].ip, nodes[1].ip);
  assert.equal(bind([p], nodes.slice(0, 1))[0].unavailable, true);
  assert.equal(bind([{ ...p, requiredTag: "tag:mesh" }], nodes)[0].unavailable, true);
  assert.throws(() => admit([p], { ...p, nodeId: "other" }), /Conflicting/);
});
test("simultaneous launches cannot both claim a name and stale registrations cannot acknowledge it", async () => {
  const spec = { name: "alpha", harness: "pi" };
  let current;
  const find = async () => current;
  const first = confirmedSpawn(spec, find, async (s) => {
    current = { ...s, id: "ok" };
    return {};
  });
  await assert.rejects(
    confirmedSpawn(spec, find, () => assert.fail()),
    /reserved/,
  );
  assert.equal((await first).id, "ok");
  current = null;
  await assert.rejects(
    confirmedSpawn(
      spec,
      find,
      async () => {
        current = { ...spec, launchId: "stale" };
        return {};
      },
      1,
    ),
    /timed out/,
  );
});
test("delivery survives retries after consumption and recovery requires a matching replacement", async () => {
  const agents = join(root, "agents");
  mkdirSync(agents, { recursive: true });
  const a = { name: "worker", host: "alpha", cwd: "/tmp", harness: "codex" };
  const live = { ...a, id: "new", pid: process.pid, updatedAt: Date.now() };
  writeFileSync(join(agents, "new.json"), JSON.stringify(live));
  const msg = { messageId: "id1", from: { host: "beta", id: "sender" }, text: "hello" };
  const inbox = join(root, "inbox", "new");
  const outcomes = await Promise.all([deliver("worker", msg), deliver("worker", msg)]);
  assert.equal(outcomes.filter((x) => x.duplicate).length, 1);
  unlinkSync(join(inbox, readdirSync(inbox)[0]));
  assert.equal((await deliver("worker", msg)).duplicate, true);
  assert.deepEqual(readdirSync(inbox), []);
  await assert.rejects(deliver("worker", { ...msg, text: "other" }), /reused/);
  await assert.rejects(deliver("worker", { ...msg, version: 42 }), /protocol/);
  const old = join(root, "inbox", "old");
  mkdirSync(old);
  writeFileSync(join(old, ".worker"), JSON.stringify({ ...a, cwd: "/elsewhere" }));
  writeFileSync(join(old, "msg.json"), JSON.stringify({ ...msg, messageId: "id2" }));
  assert.equal((await pending())[0].count, 1);
  await assert.rejects(recover("old", "worker"), /same name/);
  writeFileSync(join(old, ".worker"), JSON.stringify(a));
  assert.equal((await recover("old", "worker")).count, 1);
  assert.deepEqual(await pending(), []);
  assert.equal(readdirSync(inbox).length, 1);
});
