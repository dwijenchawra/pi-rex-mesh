import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { readBus, coalesce } from "../mesh/transports/events.mjs";
const tmp = mkdtempSync("/tmp/mesh-events-");
after(() => rmSync(tmp, { recursive: true, force: true }));
process.env.PI_CODING_AGENT_DIR = tmp;
const { reserve, confirmedSpawn } = await import("../mesh/core/reservations.mjs");

test("process initial snapshot and peer deltas, ignore engine noise and reject truncated input", async () => {
  const events = [
    { InitialStatus: { Self: { ID: "a" } } },
    { Engine: {} },
    { PeersChanged: [{}] },
    { PeersRemoved: [4] },
    { SelfChange: {} },
    { State: 0 },
  ];
  const wire = events.map((e) => JSON.stringify(e, null, "\t") + "\n").join("");
  const seen = [];
  await readBus(Readable.from(["Connected.\n", wire.slice(0, 9), wire.slice(9)]), (e) => seen.push(e));
  assert.deepEqual(
    seen,
    events.filter((e) => !e.Engine),
  );
  await assert.rejects(
    readBus(Readable.from(["{\n"]), () => {}),
    /Incomplete/,
  );
});

test("a change during reconciliation schedules one follow-up without overlap", async () => {
  const gate = Promise.withResolvers();
  let count = 0;
  const notify = coalesce(async () => {
    count++;
    await gate.promise;
  }, assert.fail);
  const running = notify();
  await notify();
  await notify();
  assert.equal(count, 1);
  gate.resolve();
  await running;
  assert.equal(count, 2);
});

test("lock release wakes a contender, idle waits do not recheck", async () => {
  const gate = Promise.withResolvers();
  const first = reserve("shared", () => gate.promise);
  const second = reserve("shared", () => 42, 2000);
  gate.resolve();
  await first;
  assert.equal(await second, 42);
});
test("waiters wake on a later lock deletion", async () => {
  const gate = Promise.withResolvers();
  const first = reserve("delayed", () => gate.promise);
  const second = reserve("delayed", () => 42, 2000);
  setTimeout(gate.resolve, 70);
  await first;
  assert.equal(await second, 42);
});
test("registration after launch wakes the waiter without scans between events", async () => {
  let reads = 0,
    peer;
  const spec = { name: "delayed", harness: "pi" };
  const dir = join(tmp, "mesh", "agents");
  mkdirSync(dir, { recursive: true });
  const result = await confirmedSpawn(
    spec,
    async () => {
      reads++;
      return peer;
    },
    async (launch) => {
      setTimeout(() => {
        peer = { ...launch, id: "confirmed" };
        writeFileSync(join(dir, "registration.json"), JSON.stringify(peer));
      }, 280);
      return { session_id: "test" };
    },
    2000,
  );
  assert.equal(result.id, "confirmed");
  assert.equal(reads, 3);
});
test("production sources contain no interval, file polling or Rex sleep loop", () => {
  const base = new URL("../", import.meta.url);
  const files = [
    "extensions/pi-mesh.ts",
    "bin/mesh-tool",
    ...readdirSync(new URL("mesh", base), { recursive: true })
      .filter((f) => /\.(lua|mjs)$/.test(f) && !f.endsWith(".test.mjs"))
      .map((f) => "mesh/" + f),
  ];
  for (const f of files)
    assert.doesNotMatch(
      readFileSync(new URL(f, base), "utf8"),
      /\b(?:setInterval|watchFile|rex\.sleep)\b/,
      f,
    );
});
