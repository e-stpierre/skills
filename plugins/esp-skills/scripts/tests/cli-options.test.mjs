// Unknown options: every script that takes options names a mistyped one and
// exits 2, before it writes a file or calls GitHub.

import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPTS = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** One call per script that would write a file or call GitHub. */
const CALLS = {
  ship: ["init", "--request", "Add a login page"],
  orchestrate: ["init", "--request", "Add a login page"],
  runs: ["update", "--status", "done"],
  plan: ["synthesize", "--title", "Login", "--goal", "Login", "--out=plan.md"],
  review: ["target", "--out", "review.diff"],
  "fix-review": ["fetch", "12", "--state", "state.json"],
  "wait-for-review": ["12", "--once", "--state", "state.json"],
  "merge-ready": ["merge", "12"],
  codex: ["run", "--prompt", "Say hello", "--out", "out.md"],
  recap: ["collect", "--all"]
};

/** Options a usage text names that belong to another script or skill. */
const FOREIGN = { orchestrate: ["parent-run", "rebase"] };

const ORCHESTRATE_COMMANDS = [
  ["init"],
  ["show"],
  ["intake", "--epic", "index.md"],
  ["approve"],
  ["schedule"],
  ["pool"],
  ["next"],
  ["unit", "add", "fix-1"],
  ["record"],
  ["wait", "start", "check-1"],
  ["housekeep"],
  ["queue", "add"],
  ["queue", "list"],
  ["queue", "resolve", "AO-1"],
  ["queue", "defer", "AO-1"],
  ["decide"],
  ["answer"],
  ["brief"],
  ["resume"],
  ["outcome"]
];

let dir;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "esp-cli-options-"));
  writeFileSync(join(dir, "run.json"), "{}\n", "utf8");
  // A gh that leaves a file behind, so a call to it fails the test.
  writeFileSync(
    join(dir, "gh.cjs"),
    'require("node:fs").writeFileSync("gh-called", "");\n',
    "utf8"
  );
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function cli(script, args) {
  return spawnSync(
    process.execPath,
    [join(SCRIPTS, `${script}.mjs`), ...args],
    {
      cwd: dir,
      encoding: "utf8",
      input: "",
      env: {
        ...process.env,
        ESP_GH_CMD: JSON.stringify([process.execPath, join(dir, "gh.cjs")])
      }
    }
  );
}

function assertRejected(r, script, option) {
  assert.equal(r.status, 2, r.stderr);
  assert.equal(r.stdout, "");
  assert.equal(r.stderr, `${script} error: Unknown option: ${option}\n`);
  assert.deepEqual(readdirSync(dir).sort(), ["gh.cjs", "run.json"]);
}

describe("unknown options", () => {
  for (const [script, args] of Object.entries(CALLS)) {
    const runDir = script === "plan" ? [] : ["--run-dir", "."];
    test(`${script}.mjs names an unknown option and exits 2`, () => {
      const full = [...args, ...runDir];
      const option = "--no-such-option";
      assertRejected(cli(script, [...full, option, "x"]), script, option);
      assertRejected(cli(script, [...full, `${option}=x`]), script, option);
      // Last on the line: unknown, not an option without its value.
      assertRejected(cli(script, [...full, option]), script, option);
    });

    test(`${script}.mjs accepts every option of its usage text`, () => {
      const usage = cli(script, ["--help"]);
      const named = [
        ...usage.stdout.matchAll(/(?<![\w-])--([a-z][a-z-]*)/g),
        ...usage.stderr.matchAll(/(?<![\w-])--([a-z][a-z-]*)/g)
      ].map((m) => m[1]);
      const options = [...new Set(named)].filter(
        (name) => !FOREIGN[script]?.includes(name)
      );
      assert.ok(options.length > 5);
      assertRejected(
        cli(script, [...options.map((o) => `--${o}=x`), "--no-such-option"]),
        script,
        "--no-such-option"
      );
    });
  }

  test("ship.mjs init with --plan-plan-mode creates no ship.json", () => {
    const r = cli("ship", [
      ...["init", "--request", "Add a login page", "--run-dir", "."],
      ...["--plan-plan-mode", "skip"]
    ]);
    assertRejected(r, "ship", "--plan-plan-mode");
  });

  for (const command of ORCHESTRATE_COMMANDS) {
    test(`orchestrate.mjs ${command.slice(0, 2).join(" ")} rejects one`, () => {
      const r = cli("orchestrate", [
        ...command,
        "--run-dir",
        ".",
        "--itm",
        "x"
      ]);
      assertRejected(r, "orchestrate", "--itm");
    });
  }

  test("recap.mjs and runs.mjs each have their own options", () => {
    assertRejected(cli("runs", ["index", "--all"]), "runs", "--all");
    assertRejected(
      cli("recap", ["collect", "--append", "x"]),
      "recap",
      "--append"
    );
  });
});
