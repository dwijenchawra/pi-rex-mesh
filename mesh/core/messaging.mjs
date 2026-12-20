import { readFileSync, readdirSync, existsSync, renameSync, mkdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { root, atomicJSON } from "./paths.mjs";
import { envelope } from "./protocol.mjs";
import { find, knock } from "./registry.mjs";
import { reserve } from "./reservations.mjs";

const inbox = join(root, "inbox");
const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export async function deliver(target, input) {
  const a = await find(target);
  if (!a) return { ok: false, error: 'no live agent "' + target + '" on this host' };
  const msg = envelope(input);
  const { messageId } = msg;
  const key = digest([a.id, msg.from?.host, msg.from?.id, messageId]);
  const content = digest([msg.from?.name, msg.text]);
  const dir = join(inbox, a.id);
  const receipts = join(root, "receipts", a.id);
  for (const path of [dir, receipts]) mkdirSync(path, { recursive: true, mode: 0o700 });
  const receipt = join(receipts, key);
  const duplicate = await reserve(
    "msg-" + key,
    () => {
      // Prepare the hidden file before recording the receipt. Renaming it is the
      // commit point. A retry can finish an interrupted rename, never requeue it.
      const staged = join(dir, "." + key);
      if (existsSync(receipt)) {
        const saved = JSON.parse(readFileSync(receipt, "utf8"));
        if (saved.content !== content) throw Error("Message ID reused with different content");
        if (existsSync(staged)) renameSync(staged, join(dir, saved.base));
        return true;
      }
      const base = Date.now() + "-" + key + ".json";
      atomicJSON(staged, msg);
      atomicJSON(receipt, { base, content });
      renameSync(staged, join(dir, base));
      return false;
    },
    1500,
  );
  const rang = a.sock ? (await knock(a.sock, "knock")) === "ok" : false;
  return { ok: true, id: a.id, name: a.name, host: a.host, rang, messageId, duplicate };
}

export async function pending() {
  if (!existsSync(inbox)) return [];
  const result = [];
  for (const id of readdirSync(inbox)) {
    const dir = join(inbox, id);
    if (!existsSync(join(dir, ".worker"))) continue;
    const count = readdirSync(dir).filter((f) => !f.startsWith(".") && f.endsWith(".json")).length;
    if (count && !(await find(id)))
      result.push({ id, count, ...JSON.parse(readFileSync(join(dir, ".worker"), "utf8")) });
  }
  return result;
}

// Only a local operator can replay pending messages into a replacement worker.
export async function recover(id, name) {
  const old = (await pending()).find((a) => a.id === id);
  const current = await find(name);
  if (
    !old ||
    !current ||
    old.name !== current.name ||
    old.host !== current.host ||
    old.cwd !== current.cwd ||
    old.harness !== current.harness
  )
    throw Error("Recovery requires the same name, host, harness and working directory");
  const dir = join(inbox, id);
  let count = 0;
  for (const file of readdirSync(dir).sort()) {
    if (file.startsWith(".") || !file.endsWith(".json")) continue;
    const path = join(dir, file);
    const msg = JSON.parse(readFileSync(path, "utf8"));
    const result = await deliver(current.id, msg);
    if (!result.ok) throw Error(result.error);
    unlinkSync(path);
    count++;
  }
  return { count };
}
