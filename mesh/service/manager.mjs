import { setTimeout as delay } from "node:timers/promises";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";

const label = "org.rex-mesh.tailnet";
const home = homedir();
const dir = dirname(dirname(fileURLToPath(import.meta.url)));
const cli = join(dir, "../bin/mesh-tool");
const path = [
  dirname(process.execPath),
  join(dir, "../bin"),
  join(home, ".pi/agent/bin"),
  join(home, ".local/share/pi-node/current/bin"),
  join(home, ".local/bin"),
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
  "/usr/sbin",
  "/sbin",
].join(":");
const marker = "Managed by mesh-tool service";
const xml = (s) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const unit = (s) => s.replaceAll("%", "%%").replaceAll('"', '\\"');
export const serviceFile =
  process.platform === "darwin"
    ? join(home, "Library/LaunchAgents", label + ".plist")
    : join(home, ".config/systemd/user", label + ".service");

export async function service(action) {
  const mac = process.platform === "darwin";
  if (!mac && process.platform !== "linux") throw Error("Requires macOS or Linux");
  if (!["install", "restart", "remove", "status"].includes(action))
    throw Error("service install|restart|remove|status");
  if (process.env.PI_CODING_AGENT_DIR && process.env.PI_CODING_AGENT_DIR !== join(home, ".pi/agent"))
    throw Error("User services require the default installation directory");
  const domain = "gui/" + process.getuid();
  const run = (...args) =>
    execFileSync(mac ? "launchctl" : "systemctl", mac ? args : ["--user", ...args], {
      encoding: "utf8",
      stdio: "pipe",
    });
  if (action === "status")
    return mac
      ? run("print", domain + "/" + label)
          .split("\n")
          .filter((l) => l.includes("state ="))
          .slice(0, 1)
          .join("")
      : run("is-active", label);
  if (existsSync(serviceFile) && !readFileSync(serviceFile, "utf8").includes(marker))
    throw Error("Unmanaged service definition");
  if (action === "remove") {
    if (!existsSync(serviceFile)) return;
    if (mac) {
      let active = true;
      try {
        run("print", domain + "/" + label);
      } catch {
        active = false;
      }
      if (active) run("bootout", domain + "/" + label);
    } else run("disable", "--now", label + ".service");
    rmSync(serviceFile);
    if (!mac) run("daemon-reload");
    return;
  }
  if (action === "restart") {
    if (!existsSync(serviceFile)) throw Error("Mesh service is not installed");
    // Boot out gracefully so the LocalAPI subprocess exits with the daemon.
    return mac ? service("install") : run("restart", label);
  }
  mkdirSync(join(home, ".rex-mesh/mesh/tailnet"), { recursive: true, mode: 0o700 });
  const args = [process.execPath, cli, "supervise"];
  const plist =
    '<?xml version="1.0" encoding="UTF-8"?>\n<!-- ' +
    marker +
    " -->\n" +
    '<plist version="1.0"><dict><key>Label</key><string>' +
    label +
    "</string>" +
    "<key>ProgramArguments</key><array>" +
    args.map((s) => "<string>" + xml(s) + "</string>").join("") +
    "</array>" +
    "<key>EnvironmentVariables</key><dict><key>PATH</key><string>" +
    xml(path) +
    "</string></dict>" +
    "<key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>20</integer>" +
    "<key>StandardErrorPath</key><string>" +
    xml(join(home, ".rex-mesh/mesh/tailnet/service.log")) +
    "</string></dict></plist>\n";
  const systemd = [
    "# " + marker,
    "[Unit]",
    "Description=Mesh Tailscale listener",
    "[Service]",
    'Environment="PATH=' + unit(path) + '"',
    "ExecStart=" + args.map((a) => '"' + unit(a) + '"').join(" "),
    "Restart=always",
    "RestartSec=15",
    "KillMode=process",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
  mkdirSync(dirname(serviceFile), { recursive: true });
  if (existsSync(serviceFile) && mac) {
    let active = true;
    try {
      run("print", domain + "/" + label);
    } catch {
      active = false;
    }
    if (active) run("bootout", domain + "/" + label);
  }
  writeFileSync(serviceFile, mac ? plist : systemd, { mode: 0o600 });
  if (mac) {
    // launchd can still be releasing the old label after bootout returns.
    for (let attempt = 0; ; attempt++) {
      try {
        run("bootstrap", domain, serviceFile);
        break;
      } catch (error) {
        if (error.status !== 5 || attempt >= 5) throw error;
        await delay(200 * (attempt + 1));
      }
    }
  } else {
    run("daemon-reload");
    run("enable", label + ".service");
    run("restart", label);
  }
  return serviceFile;
}
