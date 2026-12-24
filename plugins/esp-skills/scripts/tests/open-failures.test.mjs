import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
  openFailuresPath,
  readOpenFailures,
  syncOpenFailures
} from "../lib/open-failures.mjs";

const AT = "2026-11-30T12:00:00.000Z";
let tmp;
let env;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "esp-failures-"));
  env = { ...process.env, ESP_SKILLS_HOME: join(tmp, ".esp-skills") };
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function repo(name, origin) {
  const dir = join(tmp, name);
  mkdirSync(dir);
  for (const args of [
    ["init", "-q"],
    ["remote", "add", "origin", origin]
  ])
    assert.equal(spawnSync("git", args, { cwd: dir }).status, 0);
  return dir;
}

describe("open failures", () => {
  test("two repositories of the same name keep their own", () => {
    const alice = repo("alice", "https://github.com/alice/app.git");
    const bob = repo("bob", "https://github.com/bob/app.git");
    const clone = repo("clone", "git@github.com:alice/app.git");
    assert.equal(openFailuresPath(alice, env), openFailuresPath(bob, env));

    const open = [{ command: "pnpm test", reason: "fails" }];
    syncOpenFailures(alice, { open, run: "a1", at: AT }, env);
    assert.deepEqual(readOpenFailures(bob, env), []);
    assert.equal(readOpenFailures(clone, env).length, 1);

    const left = syncOpenFailures(bob, { open, run: "b1", at: AT }, env);
    assert.deepEqual(
      left.map((f) => [f.run, f.runs]),
      [["b1", 1]]
    );

    syncOpenFailures(bob, { resolved: ["pnpm test"], at: AT }, env);
    assert.deepEqual(readOpenFailures(bob, env), []);
    assert.equal(readOpenFailures(alice, env)[0].run, "a1");
  });
});
