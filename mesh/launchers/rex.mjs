import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
export async function rexTab(run, name, script) {
  const app = join(
    homedir(),
    "Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex",
  );
  const bin = existsSync(app) ? app : "rex";
  const rex = (args) => run(bin, args);
  const session = async () =>
    JSON.parse(await rex(["session", "ls", "--json"])).sessions.find((s) => s.label === "mesh-agents");
  let current = await session();
  const cmd = ["--keep-open", "--shell=none", "--", "sh", "-c", script];
  let window;
  if (!current) {
    await rex(["new", "mesh-agents", ...cmd]);
    current = await session();
    window = JSON.parse(await rex(["window", "ls", "-s", current.session_id, "--json"])).windows[0];
  } else {
    window = JSON.parse(
      await rex(["run", "-s", current.session_id, "--json", "--focus=false", "--label", name, ...cmd]),
    );
  }
  if (window.window_id)
    await rex(["window", "rename", "-s", current.session_id, window.window_id, name]).catch(() => {});
  return { session_id: current.session_id, window_id: window.window_id };
}
