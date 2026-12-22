// node --test mesh/ipc.test.mjs (Node 22.13+). No real Pi, Rex or network.
import test from "node:test";
import assert from "node:assert/strict";
import { stripTypeScriptTypes } from "node:module";
import { createServer } from "node:net";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  existsSync,
  rmSync,
  writeFileSync,
  renameSync,
} from "node:fs";

const root = mkdtempSync("/tmp/pi-ipc-");
process.env.PI_CODING_AGENT_DIR = root;
delete process.env.REX_BLOCK;
delete process.env.PI_MESH_NAME;
const { deliver, listAgents, readAgent } = await import("./meshctl.mjs");
const source = readFileSync(new URL("../extensions/pi-mesh.ts", import.meta.url), "utf8")
  .replace('import { Type } from "typebox";', "const Type = new Proxy({}, {get: () => () => ({})});")
  .replace(
    'import { execFile } from "node:child_process";',
    'const execFile = (...args) => args.at(-1)(null, "");',
  );
const { default: extension } = await import(
  "data:text/javascript;base64," +
    Buffer.from(
      stripTypeScriptTypes(
        source.replace(
          "import.meta.url",
          JSON.stringify(new URL("../extensions/pi-mesh.ts", import.meta.url).href),
        ),
      ),
    ).toString("base64")
);
const reg = root + "/mesh/agents/",
  inbox = root + "/mesh/inbox/test/";
const json = (dir) => readdirSync(dir).filter((f) => f.endsWith(".json"));
const until = async (fn) => {
  for (let i = 0; i < 100; i++) {
    if (fn()) return;
    await delay(20);
  }
  assert.fail("event not received");
};
const ctx = {
  cwd: root,
  hasUI: false,
  isIdle: () => true,
  sessionManager: {
    getSessionId: () => "test",
    getSessionName: () => "alpha",
    getSessionFile: () => undefined,
    getBranch: () => [],
  },
};
async function start() {
  const hooks = {},
    messages = [];
  extension({
    on: (k, v) => (hooks[k] = v),
    registerTool: () => {},
    registerCommand: () => {},
    sendUserMessage: (text) => messages.push(text),
  });
  await hooks.session_start({}, ctx);
  return {
    hooks,
    messages,
    stop: () => hooks.session_shutdown({}, ctx),
    ack: (text) => hooks.message_end({ message: { role: "user", content: [{ type: "text", text }] } }),
  };
}

test("mesh integration", async (t) => {
  let agent = await start();
  const slow = createServer((c) => {
    connections++;
    c.resume();
  });
  let connections = 0;
  t.after(async () => {
    await agent.stop();
    slow.close();
    rmSync(root, { recursive: true, force: true });
  });
  const first = (await listAgents())[0];
  assert.ok(first.sock);
  assert.ok(first.instance);
  const path = root + "/slow.sock";
  slow.listen(path);
  await once(slow, "listening");
  writeFileSync(
    reg + "slow.json",
    JSON.stringify({ name: "slow", id: "slow", pid: process.pid, sock: path }),
  );
  await t.test("targeted delivery and read never touch unrelated listener", async () => {
    assert.equal((await deliver("alpha", { text: "one" })).rang, true);
    assert.match(await readAgent("test", 1), /no session file/);
    assert.equal(connections, 0);
    rmSync(reg + "slow.json");
    await until(() => agent.messages.length === 1);
  });
  await t.test("file survives until matching user event; restart replays it", async () => {
    agent.ack("unrelated");
    assert.equal(json(inbox).length, 1);
    await agent.stop();
    agent = await start();
    await until(() => agent.messages.length === 1);
    assert.match(agent.messages[0], /one/);
    agent.ack(agent.messages[0]);
    assert.equal(json(inbox).length, 0);
  });
  await t.test("stale instance cannot delete replacement socket or registration", async () => {
    writeFileSync(reg + first.instance + ".json", JSON.stringify(first));
    const all = await listAgents();
    assert.equal(all.length, 1);
    assert.notEqual(all[0].sock, first.sock);
    assert.ok(existsSync(all[0].sock));
    assert.deepEqual(json(reg), [all[0].instance + ".json"]);
  });
  await t.test("watch alone wakes; duplicate content gets one ack per file", async () => {
    for (const f of ["a", "b"]) {
      writeFileSync(inbox + ".tmp", JSON.stringify({ text: "repeat" }));
      renameSync(inbox + ".tmp", inbox + f + ".json");
    }
    await until(() => agent.messages.length === 3);
    agent.ack(agent.messages[1]);
    assert.equal(json(inbox).length, 1);
    agent.ack(agent.messages[2]);
    assert.equal(json(inbox).length, 0);
  });
  await t.test("status transitions, legacy discovery and clean shutdown", async () => {
    await agent.hooks.before_agent_start({ prompt: "go", messageType: "user" }, ctx);
    assert.equal((await listAgents())[0].status, "busy");
    await agent.hooks.agent_settled({}, ctx);
    assert.equal((await listAgents())[0].status, "idle");
    assert.equal(readdirSync(reg).length, 1);
    await agent.stop();
    assert.equal(json(reg).length, 0);
    assert.equal((await deliver("alpha", {})).ok, false);
    writeFileSync(
      reg + "legacy.json",
      JSON.stringify({ pid: process.pid, id: "v13", name: "old", updatedAt: Date.now() }),
    );
    assert.equal((await listAgents())[0].name, "old");
  });
});
