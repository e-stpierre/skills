import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { childCommands } from "../lib/orchestrate/claude-cli.mjs";
import {
  installedVersion,
  isNewer,
  newerVersion,
  ownVersion
} from "../lib/orchestrate/plugin-version.mjs";

let home;
let env;
const project = join(tmpdir(), "bakery");

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "esp-version-"));
  env = { CLAUDE_CONFIG_DIR: home };
  mkdirSync(join(home, "plugins"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const install = (...entries) =>
  writeFileSync(
    join(home, "plugins", "installed_plugins.json"),
    JSON.stringify({ version: 2, plugins: { "esp-skills@esp": entries } })
  );

describe("plugin version", () => {
  test("versions compare by number", () => {
    assert.equal(isNewer("0.10.0", "0.9.9"), true);
    assert.equal(isNewer("0.9.9", "0.10.0"), false);
    assert.equal(isNewer("1.0.0", "1.0.0"), false);
    assert.equal(isNewer(null, "1.0.0"), false);
    assert.match(ownVersion(), /^\d+\.\d+\.\d+/);
  });

  test("the version installed for the project comes before the user's", () => {
    assert.equal(installedVersion(project, env), null);
    install(
      { scope: "user", version: "2.0.0" },
      { scope: "project", projectPath: project, version: "1.5.0" }
    );
    assert.equal(installedVersion(project, env), "1.5.0");
    assert.equal(installedVersion(home, env), "2.0.0");
    const state = { plugin_version: "1.4.0", project_dir: project };
    assert.equal(newerVersion(state, env), "1.5.0");
    assert.equal(
      newerVersion({ ...state, plugin_version: "1.5.0" }, env),
      null
    );
    assert.equal(newerVersion({ project_dir: project }, env), null);
  });

  test("a background child comes with its three commands, a worker with one", () => {
    assert.deepEqual(
      childCommands("01", {
        launcher: "background",
        id: "a1b2c3d4",
        session_id: "S1"
      }),
      [
        "claude attach a1b2c3d4",
        "claude logs a1b2c3d4",
        "claude --desktop --resume S1"
      ]
    );
    assert.deepEqual(childCommands("01", { launcher: "desktop" }), [
      "child open 01"
    ]);
    assert.deepEqual(childCommands("01", null), []);
  });
});
