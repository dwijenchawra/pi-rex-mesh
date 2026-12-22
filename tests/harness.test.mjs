import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchCommand, normalizeAgent, transcriptItem } from "../mesh/harnesses.mjs";

const root = mkdtempSync(join("/tmp", "mesh-test-"));
process.env.PI_CODING_AGENT_DIR = root;
mkdirSync(join(root, "mesh"));
const { knock } = await import("../mesh/core/registry.mjs");
const { startWorker } = await import("../mesh/worker.mjs");
const { listAgents, deliver, readAgent } = await import("../mesh/meshctl.mjs");
const { spawnAgent } = await import("../mesh/mesh.mjs");
test.after(() => rmSync(root, { recursive: true, force: true }));
async function until(fn) {
  for (let i = 0; i < 150; i++) {
    if (await fn()) return;
    await delay(20);
  }
  assert.fail("Timed out");
}

test("legacy registration and separate transcript formats", () => {
  assert.equal(normalizeAgent({ name: "alpha" }).harness, "pi");
  assert.equal(
    transcriptItem(undefined, { type: "message", message: { role: "assistant", content: "OK" } }),
    "agent: OK",
  );
  assert.equal(transcriptItem("codex", { role: "assistant", text: "Hello" }), "agent: Hello");
  assert.equal(transcriptItem("codex", { role: "reasoning", text: "private" }), undefined);
});

test("launcher selects only supported commands before contacting Rex", async () => {
  assert.match(launchCommand("pi", "a", ""), /exec pi$/);
  assert.match(launchCommand("codex", "c", ""), /mesh-tool" codex c$/);
  assert.throws(() => launchCommand("pi", "a", "bad;arg"));
  assert.throws(() => launchCommand("codex", "../path", ""));
  await assert.rejects(spawnAgent("host", "name", "-", "", "constructor"), /Unknown harness/);
});

test("worker accepts one turn at a time and leaves unaccepted input on disk", async (t) => {
  const jobs = [];
  let ctx;
  const options = {
    host: "here",
    name: "alpha",
    harness: "codex",
    log: () => {},
    createDriver: async (context) => {
      ctx = context;
      return {
        turn(text, accept) {
          const deferred = Promise.withResolvers();
          jobs.push({ text, accept, ...deferred });
          return deferred.promise;
        },
        close() {},
      };
    },
  };
  const worker = await startWorker(options);
  t.after(worker.close);
  const inbox = join(root, "mesh", "inbox", worker.me.id);
  const letters = () => readdirSync(inbox).filter((f) => f.endsWith(".json"));
  await assert.rejects(startWorker(options), /taken/);
  const from = { name: "sender", host: "there", id: "abc" };
  assert.equal((await deliver("alpha", { from, text: "one" })).ok, true);
  await until(() => jobs.length === 1);
  assert.equal((await listAgents())[0].status, "busy");
  await deliver("alpha", { from, text: "two" });
  assert.equal(letters().length, 2);
  assert.equal(jobs.length, 1);
  jobs[0].accept();
  assert.equal(letters().length, 1);
  ctx.record("assistant", "reply");
  jobs[0].resolve();
  await until(() => jobs.length === 2);
  assert.match(jobs[1].text, /there\/sender:\ntwo/);
  jobs[1].reject(Error("unavailable"));
  await until(() => worker.me.status === "idle");
  assert.equal(letters().length, 1);
  assert.equal(await knock(worker.me.sock, "knock"), "ok");
  assert.equal(jobs.length, 2);
  await ctx.call("mesh_rename_self", { name: "beta" });
  const history = await readAgent("beta", 10);
  assert.match(history, /agent: reply/);
  assert.match(history, /error: unavailable/);
  assert.doesNotMatch(history.split("\n\n").slice(1).join(" "), /two/);
  worker.close();
  assert.deepEqual(await listAgents(), []);
  assert.equal((await deliver("beta", { from, text: "three" })).ok, false);
});

test("Codex tool calls route through the shared inbox with real sender identity", async (t) => {
  writeFileSync(
    join(root, "mesh", "state", "hosts.json"),
    JSON.stringify({ self: "here", at: Date.now(), hosts: [{ label: "here", self: true, ok: true }] }),
  );
  const peers = {};
  for (const name of ["first", "second"]) {
    const worker = await startWorker({
      host: "here",
      name,
      harness: "codex",
      log: () => {},
      createDriver: async (ctx) => {
        peers[name] = ctx;
        return {
          async turn(text, accept) {
            accept();
            ctx.record("assistant", "received");
          },
          close() {},
        };
      },
    });
    t.after(worker.close);
  }
  const { call } = peers.first;
  assert.equal((await call("mesh_list_agents", {})).agents.length, 2);
  assert.equal((await call("mesh_send_message", { to: "here/second", text: "hi" })).ok, true);
  await until(() => peers.second.me.lastReply === "received");
  assert.match(await call("mesh_read_agent", { agent: "here/second" }), /Mesh message from here\/first:\nhi/);
  await assert.rejects(call("mesh_send_message", { to: "here/missing", text: "hi" }), /no live agent/);
});

test("Codex stdio driver handles dynamic calls, refuses approvals, and reuses a thread", async (t) => {
  const { codexDriver } = await import("../mesh/codex.mjs");
  const { tools } = await import("../mesh/worker.mjs");
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "codex"),
    `#!/usr/bin/env node
const send = msg => console.log(JSON.stringify(msg));
let count=0;
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const {method,id,params,result,error}=JSON.parse(line);
  const reply=result=>send({id,result});
  if(method==='initialize') reply({});
  else if(method==='account/read') reply({requiresOpenaiAuth:true,account:{type:'chatgpt'}});
  else if(method==='thread/start') {
    if(params.sandbox!=='read-only'||params.dynamicTools.length!==5||count) process.exit(2);
    reply({thread:{id:'dedicated'},model:'fake'});
  } else if(method==='turn/start') {
    if(params.threadId!=='dedicated') process.exit(3);
    reply({turn:{id:String(++count)}});
    send({id:100,method:'item/commandExecution/requestApproval',params:{}});
  } else if(id===100) {
    if(!error) process.exit(4);
    send({id:101,method:'item/tool/call',params:{threadId:'dedicated',tool:'mesh_list_agents',arguments:{}}});
  } else if(id===101) {
    if(!result.success) process.exit(5);
    for (const threadId of ['unrelated','dedicated'])
      send({method:'item/completed',params:{threadId,item:{type:'agentMessage',text:threadId}}});
    send({method:'turn/completed',params:{threadId:'dedicated',turn:{id:String(count),status:'completed'}}});
  }
});`,
    { mode: 0o755 },
  );
  const path = process.env.PATH;
  t.after(() => {
    process.env.PATH = path;
  });
  process.env.PATH = bin + ":" + path;
  const records = [],
    calls = [];
  const driver = await codexDriver(
    {
      tools,
      me: { name: "alpha", host: "here" },
      call: async (name) => {
        calls.push(name);
        return "ok";
      },
      record: (role, text) => records.push(text),
    },
    (error) => assert.fail(error),
  );
  t.after(() => driver.close());
  for (const text of ["one", "two"]) await driver.turn(text, () => records.push(text));
  assert.deepEqual(calls, ["mesh_list_agents", "mesh_list_agents"]);
  assert.deepEqual(records, ["one", "dedicated", "two", "dedicated"]);
});
