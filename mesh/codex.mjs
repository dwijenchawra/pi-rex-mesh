// One private stdio app-server per explicitly launched Codex peer.
import { config } from "./core/paths.mjs";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { hosts } from "./mesh.mjs";
import { startWorker } from "./worker.mjs";

export async function codexDriver({ tools, call, record, me }, onExit) {
  // Only the receiving host controls its permission policy.
  const sandbox = config.codexSandbox === "workspace-write" ? "workspace-write" : "read-only";
  const child = spawn("codex", ["app-server", "--listen", "stdio://"], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const requests = new Map();
  let seq = 0,
    threadId,
    pending,
    stopped = false;
  const send = (payload) => child.stdin.write(JSON.stringify(payload) + "\n");
  function rpc(method, params) {
    if (stopped) return Promise.reject(Error("Codex stopped"));
    return new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        requests.delete(id);
        reject(Error("Timeout: " + method));
      }, 60000);
      requests.set(id, { resolve, reject, timer });
      send({ id, method, params });
    });
  }
  function close(error) {
    if (stopped) return;
    stopped = true;
    const reason = error || Error("Codex stopped");
    for (const request of requests.values()) {
      clearTimeout(request.timer);
      request.reject(reason);
    }
    requests.clear();
    pending?.reject(reason);
    child.stdin.end();
    child.kill();
    if (error) onExit(error);
  }
  child.on("error", close);
  child.stdin.on("error", close);
  child.on("exit", (code, signal) => close(Error("Codex exited: " + (signal || code))));
  async function handle({ id, method, params, result, error }) {
    if (!method) {
      const req = requests.get(id);
      if (!req) return;
      requests.delete(id);
      clearTimeout(req.timer);
      if (error) req.reject(Error(error.message));
      else req.resolve(result);
      return;
    }
    if (id != null) {
      // Never auto-approve shell, filesystem, credential or permission requests.
      if (method !== "item/tool/call" || !threadId || params.threadId !== threadId) {
        send({ id, error: { code: -32601, message: "Unsupported request: " + method } });
        return;
      }
      const reply = (success, text) =>
        send({ id, result: { success, contentItems: [{ type: "inputText", text }] } });
      try {
        const output = await call(params.tool, params.arguments);
        reply(true, typeof output === "string" ? output : JSON.stringify(output));
      } catch (e) {
        reply(false, e.message);
      }
      return;
    }
    if (!threadId || params?.threadId !== threadId) return;
    if (method === "item/completed" && params.item.type === "agentMessage")
      record("assistant", params.item.text);
    if (method === "turn/completed" && pending) {
      const turn = params.turn;
      if (pending.id && turn.id !== pending.id) return;
      if (turn.status === "completed") pending.resolve();
      else pending.reject(Error(turn.error?.message || turn.status));
    }
  }
  createInterface({ input: child.stdout }).on("line", (line) => {
    try {
      handle(JSON.parse(line)).catch(close);
    } catch (error) {
      close(error);
    }
  });
  try {
    await rpc("initialize", {
      clientInfo: { name: "rex_mesh", title: "Rex Mesh", version: "1.0.0" },
      capabilities: { experimentalApi: true },
    });
    send({ method: "initialized", params: {} });
    const account = await rpc("account/read", { refreshToken: false });
    if (account.requiresOpenaiAuth && !account.account) throw Error("Run codex login on this host first");
    const started = await rpc("thread/start", {
      cwd: process.cwd(),
      sandbox,
      approvalPolicy: "on-request",
      dynamicTools: tools.map((t) => ({ ...t, type: "function", deferLoading: false })),
      developerInstructions:
        "You are a Codex mesh peer at " +
        me.host +
        "/" +
        me.name +
        ". Use mesh tools for cross-machine tasks. For a Mesh message from host/name, send requested answers via mesh_send_message to that host/name. Do not reply to acknowledgments or CLI notices. End your turn after sending a question. Do not use native subagents for mesh operations.",
    });
    threadId = started.thread.id;
    return {
      model: started.model,
      close,
      async turn(text, accepted) {
        if (pending) throw Error("Codex turn already active");
        pending = Promise.withResolvers();
        const done = pending.promise;
        done.catch(() => {}); // A disconnect can arrive before the start response.
        try {
          const { turn } = await rpc("turn/start", { threadId, input: [{ type: "text", text }] });
          pending.id = turn.id;
          accepted();
          await done;
        } finally {
          pending = undefined;
        }
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}

export async function main(name, prompt) {
  let worker,
    terminal,
    stopped = false;
  function stop(error) {
    stopped = true;
    if (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
    terminal?.close();
    worker?.close();
  }
  const { self } = await hosts();
  worker = await startWorker({
    harness: "codex",
    name,
    host: self,
    prompt,
    createDriver: (ctx) => codexDriver(ctx, stop),
  });
  if (stopped) return worker.close();
  for (const signal of ["SIGHUP", "SIGTERM", "SIGINT"]) process.once(signal, () => stop());
  if (process.stdin.isTTY) {
    console.log("Enter a prompt or /quit to leave.");
    terminal = createInterface({ input: process.stdin, output: process.stdout });
    terminal.on("line", (text) => (text === "/quit" ? stop() : worker.submit(text)));
    terminal.on("close", () => worker.close());
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url))
  main(process.argv[2], process.argv[3]).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
