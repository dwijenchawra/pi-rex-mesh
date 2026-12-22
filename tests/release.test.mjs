import test from "node:test";
import assert from "node:assert/strict";
import { compare, validateRequest } from "../mesh/release.mjs";
import { allowRelease } from "../mesh/fleet.mjs";

test("authenticated transport still requires an explicit update grant", () => {
  allowRelease(undefined, {});
  allowRelease("operator", { updatePeers: ["operator"] });
  for (const settings of [
    {},
    { permissions: { operator: ["release", "spawn"] } },
    { updatePeers: "operator" },
    { updatePeers: ["another"] },
  ]) {
    assert.throws(() => allowRelease("operator", settings), /permission/);
  }
});

test("release pins require canonical versions and full commit IDs", () => {
  const good = { action: "update", tag: "v0.26.0", dry: false, sha: "a".repeat(40) };
  validateRequest(good);
  for (const patch of [
    { tag: "main" },
    { tag: "v00.26.0" },
    { sha: "HEAD" },
    { action: "install" },
    { dry: "true" },
  ])
    assert.throws(() => validateRequest({ ...good, ...patch }));
  assert.ok(compare("v0.10.0", "v0.9.99") > 0);
  assert.ok(compare("v1.0.0", "v1.0.1") < 0);
});
