import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

export const piDir = resolve(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"));
export const home = process.env.PI_CODING_AGENT_DIR ? piDir : join(homedir(), ".rex-mesh");
export const root = join(home, "mesh");
export const configPath = join(home, "mesh.json");
export const config = existsSync(configPath) ? JSON.parse(readFileSync(configPath, "utf8")) : {};
export function atomicJSON(path, data) {
  const tmp = path + "." + randomUUID() + ".tmp";
  writeFileSync(tmp, JSON.stringify(data) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
}
