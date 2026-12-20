import { rexTab } from "./launchers/rex.mjs";
import { tmuxSession } from "./launchers/tmux.mjs";
// Executed on the target host. The network cannot supply executables or shell fragments.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { reserve } from "./core/reservations.mjs";
import { statSync } from "node:fs";
import { harnesses, validName, launchCommand } from "./harnesses.mjs";

const exec = promisify(execFile);
const binDir = join(homedir(), ".pi/agent/bin");
const path = [
  binDir,
  join(homedir(), ".local/share/pi-node/current/bin"),
  join(homedir(), ".local/bin"),
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
  process.env.PATH,
].join(":");
const env = { ...process.env, PATH: path };
const run = async (file, args) => (await exec(file, args, { timeout: 15000, env })).stdout.trim();
const q = (value) => "'" + value.replaceAll("'", "'\\''") + "'";

export function normalizeLaunch(spec) {
  const { name, harness = "pi", launcher = "rex", transport = "rex", cwd = "-", prompt = "" } = spec;
  validName(name);
  if (!Object.hasOwn(harnesses, harness) || typeof harness !== "string") throw Error("Unknown harness");
  if (!["tmux", "rex"].includes(launcher)) throw Error("Unknown launcher");
  if (!["rex", "tailscale"].includes(transport)) throw Error("Unknown transport");
  if (typeof cwd !== "string" || cwd.includes("\0") || cwd.length > 4096) throw Error("Invalid cwd");
  if (typeof prompt !== "string" || prompt.length > 64000 || !/^[A-Za-z0-9+/]*={0,2}$/.test(prompt))
    throw Error("Invalid prompt encoding or length");
  const dir = resolve(homedir(), cwd === "-" || cwd === "~" ? "." : cwd.replace(/^~\//, ""));
  return { name, harness, launcher, transport, dir, prompt };
}

export async function launch(spec) {
  const { name, harness, launcher, transport, dir, prompt } = normalizeLaunch(spec);
  if (!statSync(dir).isDirectory()) throw Error("Invalid working directory");
  const { command, loginCheck } = harnesses[harness];
  await run("sh", ["-c", 'command -v "$1"', "check", command]).catch(() => {
    throw Error(command + " is missing");
  });
  if (loginCheck)
    await run(command, loginCheck).catch(() => {
      throw Error("Run codex login on this host");
    });
  const script = [
    spec.launchId ? "export MESH_LAUNCH_ID=" + q(spec.launchId) : ":",
    launcher === "tmux" ? "unset REX_BLOCK REX_SESSION REX_BIN_DIR" : ":",
    "export PATH=" + q(path) + " MESH_TRANSPORT=" + transport + " MESH_LAUNCHER=" + launcher,
    "cd " + q(dir) + " || exit 1",
    launchCommand(harness, name, prompt),
  ].join("; ");
  const handle =
    launcher === "tmux"
      ? await tmuxSession(run, name, script, dir)
      : await reserve("rex-session", () => rexTab(run, name, script), 10000);
  return { ...handle, launcher, harness, transport };
}
