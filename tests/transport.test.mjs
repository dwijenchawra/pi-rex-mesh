import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { once } from "node:events";
import { X509Certificate } from "node:crypto";
import { normalizeLaunch } from "../mesh/launchers.mjs";
import { serve, request, tailIP } from "../mesh/tailscale.mjs";
import { dispatch } from "../mesh/meshctl.mjs";

test("launcher, harness and transport are independent closed sets", () => {
  for (const launcher of ["rex", "tmux"])
    for (const harness of ["pi", "codex"])
      for (const transport of ["rex", "tailscale"]) {
        const s = normalizeLaunch({ name: "test", launcher, harness, transport });
        assert.deepEqual([s.launcher, s.harness, s.transport], [launcher, harness, transport]);
      }
  for (const fields of [
    { name: ".." },
    { launcher: "other" },
    { harness: "false" },
    { transport: "ssh" },
    { prompt: "not base64" },
  ])
    assert.throws(() => normalizeLaunch({ name: "test", ...fields }));
});

test("direct dispatch rejects unknown requests and mismatched senders", async () => {
  const encode = (x) => Buffer.from(JSON.stringify(x)).toString("base64");
  await assert.rejects(dispatch(["shell", "echo"], "a"), /Unsupported/);
  await assert.rejects(
    dispatch(["deliver", "b", encode({ from: { host: "other" }, text: "test" })], "a"),
    /mismatch/,
  );
  await assert.rejects(dispatch(["spawn", encode({ name: "test", transport: "rex" })], "a"), /transport/);
  for (const ip of ["127.0.0.1", "0.0.0.0", "100.63.1.1", "100.128.0.1", "100.66.0.300", "host"])
    assert.equal(tailIP(ip), false);
  assert.equal(tailIP("100.64.0.1"), true);
});

test("TLS transport pins host identity before dispatch", async (t) => {
  const dir = mkdtempSync("/tmp/transport-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const identities = ["a", "b", "other"].map((label) => {
    const key = join(dir, label + ".key"),
      cert = join(dir, label + ".pem");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:P-256",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=" + label,
        "-keyout",
        key,
        "-out",
        cert,
      ],
      { stdio: "pipe" },
    );
    return {
      label,
      ip: "127.0.0.1",
      cert: readFileSync(cert),
      key: readFileSync(key),
      pin: new X509Certificate(readFileSync(cert)).fingerprint256,
    };
  });
  const [a, b, other] = identities;
  const config = (me, peer) => ({
    me,
    peers: new Map([[peer.label, peer]]),
    options: {
      key: me.key,
      cert: me.cert,
      ca: [a.cert, b.cert],
      minVersion: "TLSv1.3",
      rejectUnauthorized: true,
    },
  });
  let calls = 0;
  const server = serve(
    config(b, a),
    ([cmd], from) => {
      calls++;
      return [cmd, from];
    },
    0,
  );
  t.after(() => server.close());
  await once(server, "listening");
  const port = server.address().port;
  assert.deepEqual(await request(config(a, b), "b", "ping", [], port), ["ping", "a"]);
  await assert.rejects(request(config(a, { ...b, pin: a.pin }), "b", "ping", [], port));
  await assert.rejects(request(config(other, b), "b", "ping", [], port));
  assert.equal(calls, 1);
});

test("installer and local tmux run with no Rex in PATH", (t) => {
  const root = mkdtempSync("/tmp/mesh-local-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, ".local/bin");
  mkdirSync(bin, { recursive: true });
  const env = { HOME: root, PATH: bin, PI_CODING_AGENT_DIR: join(root, ".pi/agent") };
  for (const file of ["pi", "tmux", "sh"]) {
    writeFileSync(
      join(bin, file),
      file === "sh" ? '#!/bin/sh\nexec /bin/sh "$@"' : '#!/bin/sh\necho "$@" >> "$HOME/commands"',
      { mode: 0o700 },
    );
  }
  execFileSync(process.execPath, ["mesh/install.mjs", "install"], { env });
  const run = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      'import {launch} from "./mesh/launchers.mjs"; console.log(JSON.stringify(await launch({name:"test",launcher:"tmux",transport:"tailscale",harness:"pi"})))',
    ],
    { env: { ...env, HOME: root, PATH: bin } },
  );
  assert.equal(JSON.parse(run).session_id, "mesh-test");
  assert.match(
    readFileSync(join(root, "commands"), "utf8"),
    /new-session.*MESH_TRANSPORT=tailscale.*exec pi/,
  );
});
