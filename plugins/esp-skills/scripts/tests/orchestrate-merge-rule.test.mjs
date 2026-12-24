import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, test } from "node:test";
import { coversMerge, mergeRule } from "../lib/orchestrate/merge-rule.mjs";
import {
  newUnitEntry,
  writeGraph,
  writeNewState
} from "../lib/orchestrate/state.mjs";
import { run } from "../orchestrate.mjs";

const FAKE = join(
  dirname(fileURLToPath(import.meta.url)),
  "helpers",
  "fake-claude.mjs"
);

let dir;
let env;
const json = (path, data) => writeFileSync(path, JSON.stringify(data));
const allow = (rules, extra = {}) =>
  json(join(dir, "scenario.json"), {
    auto_mode: { stdout: JSON.stringify({ allow: rules }), ...extra }
  });
const check = (...args) => run(["merge-rule", ...args], env).output;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "esp-merge-rule-"));
  env = {
    PATH: process.env.PATH,
    CLAUDE_CONFIG_DIR: dir,
    ESP_CLAUDE_CMD: JSON.stringify([process.execPath, FAKE]),
    ESP_FAKE_CLAUDE: join(dir, "scenario.json")
  };
  allow(["Local Operations: files of the project"]);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("coversMerge", () => {
  test("needs the merge and the full name of the repository", () => {
    assert.ok(coversMerge(mergeRule("acme/bakery"), "Acme/Bakery"));
    assert.ok(coversMerge("Merges in acme/bakery.", "acme/bakery"));
    for (const rule of [
      mergeRule("acme/bakery-api"),
      mergeRule("acme/bakery.js"),
      mergeRule("big-acme/bakery"),
      "Pushing to acme/bakery is allowed"
    ])
      assert.equal(coversMerge(rule, "acme/bakery"), false, rule);
  });
});

describe("merge-rule", () => {
  test("prints the rule to paste, with the built-in rules kept", () => {
    const out = check("--repo", "acme/bakery");
    assert.equal(out.status, "missing");
    assert.deepEqual(JSON.parse(out.paste).autoMode.allow, [
      "$defaults",
      mergeRule("acme/bakery")
    ]);
  });

  test("keeps the rules the owner already has", () => {
    json(join(dir, "settings.json"), {
      autoMode: { allow: ["$defaults", "Mine"] }
    });
    const out = check("--repo", "acme/bakery");
    assert.deepEqual(JSON.parse(out.paste).autoMode.allow, [
      "$defaults",
      "Mine",
      mergeRule("acme/bakery")
    ]);
  });

  test("a rule in use covers its repository", () => {
    allow([mergeRule("acme/bakery")]);
    assert.equal(check("--repo", "acme/bakery").status, "covered");
    assert.equal(check("--repo", "acme/mill").status, "missing");
  });

  test("only auto mode needs it", () => {
    const out = check("--repo", "a/b", "--permission-mode", "acceptEdits");
    assert.equal(out.status, "not-needed");
  });

  test("a failing claude command is unknown, with the rule all the same", () => {
    allow([], { exit_code: 1 });
    const out = check("--repo", "acme/bakery");
    assert.equal(out.status, "unknown");
    assert.match(out.reason, /auto-mode config failed/);
    assert.equal(out.rules.length, 1);
  });

  test("reads the repositories of the run that merge on their own", () => {
    const runDir = join(dir, "run");
    mkdirSync(runDir);
    json(join(runDir, "snapshot.json"), {});
    json(join(runDir, "run.json"), { id: "bakery", status: "running" });
    const unit = (id, repo, merge, kind = "ship") => ({
      id,
      kind,
      title: id,
      repo,
      repo_dir: null,
      depends_on: [],
      files: [],
      resources: [],
      settings: { merge }
    });
    const units = [
      unit("01", "acme/bakery", "auto"),
      unit("02", "acme/mill", "human"),
      unit("03", "acme/oven", "auto", "investigate"),
      unit("04", "acme/shop", "auto")
    ];
    writeNewState(runDir, {
      state_format: 1,
      workflow: "esp-orchestrate",
      request: "Open the bakery",
      phase: "run",
      settings: {
        max_parallel: 3,
        merge_policy: "auto",
        max_rounds: 3,
        housekeeping: true,
        wait: { timeout_minutes: 60, interval_seconds: 30 }
      },
      units: Object.fromEntries(
        units.map((u) => [
          u.id,
          { ...newUnitEntry(), status: u.id === "04" ? "merged" : "pending" }
        ])
      ),
      waits: {},
      config_snapshot: join(runDir, "snapshot.json")
    });
    writeGraph(runDir, { units });
    const out = check("--run-dir", runDir);
    assert.deepEqual(out.missing, ["acme/bakery"]);
  });
});
