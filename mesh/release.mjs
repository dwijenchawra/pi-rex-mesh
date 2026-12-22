// This module is copied outside the package before a pin change. Built-ins only.
import { execFileSync } from "node:child_process";
import {
  realpathSync,
  readFileSync,
  existsSync,
  writeFileSync,
  renameSync,
  appendFileSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { connect } from "node:net";
import { pathToFileURL } from "node:url";

const tagPattern = /^v(0|[1-9]\d{0,6})\.(0|[1-9]\d{0,6})\.(0|[1-9]\d{0,6})$/;
const hashPattern = /^[0-9a-f]{40}$/;
export function compare(a, b) {
  if (!tagPattern.test(a) || !tagPattern.test(b)) throw Error("Expected vMAJOR.MINOR.PATCH");
  const parts = b.slice(1).split(".").map(Number);
  return (
    a
      .slice(1)
      .split(".")
      .map((n, i) => Number(n) - parts[i])
      .find((n) => n !== 0) || 0
  );
}
function run(cwd, exe, args) {
  try {
    return execFileSync(exe, args, {
      cwd,
      timeout: 45000,
      maxBuffer: 4 << 20,
      encoding: "utf8",
      stdio: "pipe",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", npm_config_audit: "false", npm_config_fund: "false" },
    }).trim();
  } catch (e) {
    throw Error(
      exe + " " + args[0] + " failed: " + (e.stderr?.trim() || e.code || e.status).toString().slice(-320),
    );
  }
}
export function latest(url) {
  const tags = run(tmpdir(), "git", ["ls-remote", "--tags", "--refs", url, "refs/tags/v*"])
    .split("\n")
    .map((s) => s.split("refs/tags/")[1])
    .filter((s) => tagPattern.test(s))
    .sort(compare);
  if (!tags.length) throw Error("No stable releases found");
  return tags.at(-1);
}
export function verifyRelease(url, trust, tag) {
  if (typeof tag !== "string" || !tagPattern.test(tag)) throw Error("Invalid release tag");
  if (!existsSync(trust)) throw Error("No trusted release signer configured");
  const scratch = mkdtempSync(join(tmpdir(), "mesh-release-"));
  try {
    const git = (...args) => run(scratch, "git", args);
    git("init", "--bare", "--quiet");
    git("fetch", "--quiet", "--no-tags", "--depth=1", url, "refs/tags/" + tag + ":refs/tags/" + tag);
    const name = git(
      "-c",
      "gpg.format=ssh",
      "-c",
      "gpg.ssh.allowedSignersFile=" + trust,
      "verify-tag",
      "--format=%(tag)",
      tag,
    );
    if (name !== tag || !git("cat-file", "tag", tag).includes("\n-----BEGIN SSH SIGNATURE-----"))
      throw Error("Unexpected release signature or tag");
    const sha = git("rev-parse", tag + "^{commit}");
    if (!hashPattern.test(sha) || "v" + JSON.parse(git("show", sha + ":package.json")).version !== tag)
      throw Error("Release manifest mismatch");
    return { tag, sha };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
export function validateRequest(r) {
  if (
    !r ||
    typeof r !== "object" ||
    !["update", "rollback"].includes(r.action) ||
    typeof r.dry !== "boolean" ||
    (r.action === "update" &&
      (typeof r.tag !== "string" ||
        !tagPattern.test(r.tag) ||
        typeof r.sha !== "string" ||
        !hashPattern.test(r.sha)))
  )
    throw Error("Invalid update request");
}
async function reload(sock, version) {
  await new Promise((resolve, reject) => {
    const c = connect(sock, () => c.write("reload\n"));
    let response = "";
    c.setTimeout(35000, () => c.destroy(Error("Service handoff timed out")));
    c.on("error", reject);
    c.on("data", (b) => (response += b));
    c.on("end", () =>
      response.trim() === version ? resolve() : reject(Error(response.trim() || "No readiness confirmation")),
    );
  });
}
async function apply({ source, url, root, home, request: r, managed }) {
  validateRequest(r);
  const git = (...args) => run(root, "git", args);
  const state = join(home, "releases.json");
  const journal = join(home, "updates.jsonl");
  const append = (event) =>
    appendFileSync(journal, JSON.stringify({ at: new Date().toISOString(), ...event }) + "\n", {
      mode: 0o600,
    });
  const file = join(root, "package.json");
  const current = () => ({
    sha: git("rev-parse", "HEAD"),
    tag: "v" + JSON.parse(readFileSync(file)).version,
  });
  const from = current();
  if (
    !hashPattern.test(from.sha) ||
    git("status", "--porcelain", "--untracked-files=normal")
      .split("\n")
      .some((x) => x && x !== "?? package-lock.json")
  )
    throw Error("Package has local changes");
  const previous = existsSync(state) ? JSON.parse(readFileSync(state)) : null;
  const to =
    r.action === "rollback" ? previous?.previous : verifyRelease(url, join(home, "release-signers"), r.tag);
  if (!to || !hashPattern.test(to.sha) || !tagPattern.test(to.tag))
    throw Error("No previous installation recorded");
  if (r.action === "rollback" && previous.current.sha !== from.sha)
    throw Error("Rollback history does not match installed commit");
  if (r.action === "update" && r.sha !== to.sha) throw Error("Release changed during rollout");

  if (from.sha !== to.sha && r.action === "update" && compare(to.tag, from.tag) <= 0)
    throw Error("Downgrade or rewritten release refused");
  const control = join(home, "control.sock");
  if (managed && !existsSync(control)) throw Error("Service supervisor unavailable");
  if (from.sha === to.sha) return { status: "current", ...from };
  if (r.dry) return { status: "ready", from, to };
  function save(obj) {
    writeFileSync(state + ".tmp", JSON.stringify(obj) + "\n", { mode: 0o600 });
    renameSync(state + ".tmp", state);
  }
  async function install(pin) {
    run(home, "pi", ["install", source + "@" + pin.sha, "--no-approve"]);
    const got = current();
    if (
      got.sha !== pin.sha ||
      got.tag !== pin.tag ||
      run(home, process.execPath, [join(root, "bin/mesh-tool"), "version"]) !== pin.tag.slice(1)
    )
      throw Error("Package health check failed");
    if (managed) await reload(control, pin.tag.slice(1));
  }
  append({ action: r.action, from, to, status: "started" });
  try {
    await install(to);
    save({ current: to, previous: r.action === "rollback" ? null : from });
  } catch (e) {
    try {
      await install(from);
    } catch (rollback) {
      append({ status: "recovery-required", from, to });
      throw Error(e.message + "; rollback failed: " + rollback.message);
    }
    append({ status: "restored", from, to });
    throw Error(e.message + "; restored " + from.tag);
  }
  const result = { status: r.action === "rollback" ? "rolled back" : "updated", from, to };
  append(result);
  return result;
}
if (
  process.argv[1] &&
  pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url &&
  process.argv[2] === "apply"
) {
  try {
    console.log(JSON.stringify(await apply(JSON.parse(process.argv[3]))));
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
