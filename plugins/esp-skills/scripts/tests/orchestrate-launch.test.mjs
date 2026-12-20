import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
  childPermissionMode,
  mapState,
  parseStartId,
  startArgs
} from "../lib/orchestrate/claude-cli.mjs";
import { cmdChild } from "../lib/orchestrate/launch-background.mjs";
import {
  newUnitEntry,
  readState,
  writeGraph,
  writeNewState
} from "../lib/orchestrate/state.mjs";

const FAKE = join(
  dirname(fileURLToPath(import.meta.url)),
  "helpers",
  "fake-claude.mjs"
);
const AT = "2026-03-02T09:00:00.000Z";
const slash = (p) => p.replace(/\\/g, "/");

let dir;
let runDir;
let repo;
let origin;
let scenarioPath;
let env;

const git = (cwd, ...args) =>
  execFileSync(
    "git",
    ["-c", "user.name=Baker", "-c", "user.email=baker@example.com", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  ).trim();

const write = (path, data) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    typeof data === "string" ? data : JSON.stringify(data, null, 2)
  );
};

const unitOf = (id, extra = {}) => ({
  id,
  kind: "ship",
  title: `Bake the ${id} bread`,
  repo: "o/shop",
  repo_dir: repo,
  depends_on: [],
  files: [`src/${id}.js`],
  files_missing: [],
  resources: [],
  run_dir: null,
  plan_path: null,
  brief: `Bake ${id}`,
  settings: {
    merge: "auto",
    review: null,
    reviewers: [],
    max_rounds: 3,
    draft: false,
    branch: `bake/${id}`,
    checks: "required",
    timeout_minutes: null
  },
  pr: null,
  ...extra
});

function setupRun(units) {
  const snapshot = join(runDir, "config.snapshot.json");
  write(snapshot, {
    worktrees: { root: join(dir, "work trees") },
    orchestrate: { models: { ship: { model: "opus", effort: "high" } } }
  });
  writeNewState(runDir, {
    state_format: 1,
    workflow: "esp-orchestrate",
    request: "Open the bakery",
    project_dir: repo,
    phase: "run",
    interactive: "off",
    approved: true,
    settings: {
      unit_mode: "auto",
      max_parallel: 3,
      merge_policy: "auto",
      max_rounds: 3,
      housekeeping: true,
      write_back: true,
      wait: { timeout_minutes: 60, interval_seconds: 30 }
    },
    units: Object.fromEntries(units.map((u) => [u.id, newUnitEntry()])),
    waits: {},
    stop: null,
    config_snapshot: snapshot
  });
  writeGraph(runDir, { units });
}

const scenario = (extra = {}) =>
  write(scenarioPath, {
    record: join(dir, "calls.jsonl"),
    sessions: join(dir, "sessions.json"),
    ...extra
  });
const calls = () =>
  existsSync(join(dir, "calls.jsonl"))
    ? readFileSync(join(dir, "calls.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l))
    : [];
const sessions = () =>
  JSON.parse(readFileSync(join(dir, "sessions.json"), "utf8"));
const setSessions = (list) =>
  write(join(dir, "sessions.json"), JSON.stringify(list));

const child = (sub, id, options = {}) =>
  cmdChild([sub, id], { "run-dir": runDir, ...options }, env);
const start = (id, options = {}) =>
  child("start", id, { "permission-mode": "auto", ...options });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "esp launch-"));
  origin = join(dir, "origin.git");
  repo = join(dir, "shop repo");
  runDir = join(dir, "run dir");
  scenarioPath = join(dir, "scenario.json");
  git(dir, "init", "--quiet", "--bare", "-b", "main", origin);
  git(dir, "clone", "--quiet", origin, repo);
  git(repo, "checkout", "--quiet", "-b", "main");
  write(join(repo, "README.md"), "# Shop\n");
  write(join(repo, ".gitignore"), ".env\n");
  write(join(repo, ".worktreeinclude"), ".env\n");
  git(repo, "add", ".");
  git(repo, "commit", "--quiet", "-m", "Open the shop");
  git(repo, "push", "--quiet", "-u", "origin", "main");
  git(repo, "remote", "set-head", "origin", "main");
  write(join(repo, ".env"), "OVEN=hot\n");
  write(join(runDir, "run.json"), {
    id: "bakery",
    type: "skill",
    status: "running",
    started_at: AT
  });
  scenario();
  env = {
    ...process.env,
    ESP_RUNS_NOW: AT,
    ESP_CLAUDE_CMD: JSON.stringify([process.execPath, FAKE]),
    ESP_FAKE_CLAUDE: scenarioPath
  };
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("claude-cli", () => {
  test("a child never gets a wider permission mode than the orchestrator", () => {
    assert.deepEqual(childPermissionMode("auto"), {
      mode: "auto",
      narrowed: false
    });
    assert.deepEqual(childPermissionMode("acceptEdits", "bypassPermissions"), {
      mode: "acceptEdits",
      narrowed: true
    });
    assert.deepEqual(childPermissionMode("auto", "plan"), {
      mode: "plan",
      narrowed: false
    });
    assert.deepEqual(childPermissionMode("default", "auto"), {
      mode: "manual",
      narrowed: true
    });
    assert.throws(() => childPermissionMode("everything"), /Unknown/);
  });

  test("the CLI states map to working, needs-permission, idle and gone", () => {
    assert.equal(mapState(null), "gone");
    assert.equal(mapState({ kind: "background", state: "working" }), "working");
    assert.equal(mapState({ kind: "background", state: "done" }), "gone");
    assert.equal(
      mapState({ kind: "background", state: "working", status: "idle" }),
      "idle"
    );
    assert.equal(mapState({ kind: "interactive", status: "busy" }), "working");
    assert.equal(
      mapState({
        kind: "background",
        state: "working",
        status: "waiting_for_permission"
      }),
      "needs-permission"
    );
    assert.equal(
      mapState({ kind: "background", state: "needs_input" }),
      "needs-permission"
    );
  });

  test("start arguments end with the prompt, and the printed ID is read", () => {
    assert.deepEqual(
      startArgs({
        model: "sonnet",
        effort: null,
        name: "U1",
        permissionMode: "auto",
        settings: null,
        prompt: "Read it"
      }),
      [
        "--bg",
        "--model",
        "sonnet",
        "--permission-mode",
        "auto",
        "--name",
        "U1",
        "Read it"
      ]
    );
    assert.equal(
      parseStartId("Started background session 5832b6e0\n"),
      "5832b6e0"
    );
    assert.equal(parseStartId("decade added\n"), null);
  });
});

describe("child start", () => {
  test("starts the child in the unit's worktree, from the latest base, with the expected arguments for paths with spaces", () => {
    setupRun([unitOf("01")]);
    // origin moves on after the clone: the worktree starts from it.
    const other = join(dir, "other clone");
    git(dir, "clone", "--quiet", origin, other);
    write(join(other, "MENU.md"), "bread\n");
    git(other, "add", ".");
    git(other, "commit", "--quiet", "-m", "Add the menu");
    git(other, "push", "--quiet", "origin", "main");
    const latest = git(other, "rev-parse", "HEAD");

    const out = start("01");
    const worktree = join(dir, "work trees", "run-dir-01");
    assert.equal(resolve(out.child.worktree), resolve(worktree));
    assert.equal(git(worktree, "rev-parse", "HEAD"), latest);
    assert.equal(git(worktree, "symbolic-ref", "--short", "HEAD"), "bake/01");
    // The setup of the repository ran: the ignored .env was copied.
    assert.equal(readFileSync(join(worktree, ".env"), "utf8"), "OVEN=hot\n");
    assert.equal(out.worktree.setup.status, "done");

    const brief = join(runDir, "briefs", "01.md");
    const settings = join(runDir, "child-settings.json");
    const launch = calls().find((c) => c.argv.includes("--bg"));
    assert.deepEqual(launch.argv, [
      "--bg",
      "--model",
      "opus",
      "--effort",
      "high",
      "--permission-mode",
      "auto",
      "--name",
      "01 Bake the 01 bread",
      "--settings",
      settings,
      `Read your brief in full and follow it. Brief file: ${slash(brief)}`
    ]);
    assert.equal(resolve(launch.cwd), resolve(worktree));
    // Automatic isolation is off: the child already has its own worktree.
    assert.deepEqual(JSON.parse(readFileSync(settings, "utf8")), {
      worktree: { bgIsolation: "none" }
    });
    assert.match(readFileSync(brief, "utf8"), /attempt 1/);

    const entry = readState(runDir).units["01"];
    assert.equal(entry.status, "running");
    assert.equal(entry.attempts, 1);
    assert.equal(entry.child.launcher, "background");
    assert.equal(entry.child.id, "a1b2c3d4");
    assert.equal(
      entry.child.session_id,
      "a1b2c3d4-0000-4000-8000-000000000000"
    );
    assert.equal(entry.child.permission_mode, "auto");
    assert.equal(entry.child.branch, "bake/01");
  });

  test("a unit that already has a live child is refused; a gone one starts again in the same worktree", () => {
    setupRun([unitOf("01")]);
    start("01");
    assert.throws(
      () => start("01"),
      /already has a live child \(a1b2c3d4, working\)/
    );
    assert.equal(calls().filter((c) => c.argv.includes("--bg")).length, 1);

    // The session ends: the unit may get a new child, attempt 2.
    setSessions(sessions().map((s) => ({ ...s, state: "done" })));
    scenario({ start: { id: "b2c3d4e5" } });
    const out = start("01");
    assert.equal(out.child.attempt, 2);
    assert.equal(out.worktree.reused, true);
    assert.equal(readState(runDir).units["01"].child.id, "b2c3d4e5");
    assert.match(
      readFileSync(join(runDir, "briefs", "01.md"), "utf8"),
      /attempt 2/
    );
  });

  test("the child gets the orchestrator's permission mode, never a wider one", () => {
    setupRun([
      unitOf("01", { permission_mode: "bypassPermissions" }),
      unitOf("02", { permission_mode: "plan" })
    ]);
    const wide = start("01", { "permission-mode": "acceptEdits" });
    assert.equal(wide.child.permission_mode, "acceptEdits");
    assert.match(wide.narrowed, /wider than the orchestrator's acceptEdits/);
    scenario({ start: { id: "c3d4e5f6" } });
    const narrow = start("02");
    assert.equal(narrow.child.permission_mode, "plan");
    assert.equal(narrow.narrowed, null);
    const modes = calls()
      .filter((c) => c.argv.includes("--bg"))
      .map((c) => c.argv[c.argv.indexOf("--permission-mode") + 1]);
    assert.deepEqual(modes, ["acceptEdits", "plan"]);
    assert.throws(
      () => child("start", "01", {}),
      (err) => err.exitCode === 2 && /--permission-mode/.test(err.message)
    );
  });

  test("an untrusted folder fails with the one command that fixes it, and records nothing", () => {
    setupRun([unitOf("01")]);
    scenario({ start: { untrusted: true } });
    assert.throws(
      () => start("01"),
      (err) =>
        err.kind === "untrusted" &&
        err.fix === `cd '${slash(repo)}' && claude` &&
        err.message.includes(err.fix)
    );
    const entry = readState(runDir).units["01"];
    assert.equal(entry.status, "pending");
    assert.equal(entry.child, undefined);
  });

  test("an investigation works in a detached worktree at the base", () => {
    setupRun([
      unitOf("Q1", {
        kind: "investigate",
        settings: { ...unitOf("Q1").settings, branch: null }
      })
    ]);
    const out = start("Q1", { model: "sonnet", effort: "medium" });
    assert.equal(out.child.branch, null);
    assert.equal(
      git(out.child.worktree, "rev-parse", "HEAD"),
      git(repo, "rev-parse", "origin/main")
    );
    const launch = calls().find((c) => c.argv.includes("--bg")).argv;
    assert.equal(launch[launch.indexOf("--model") + 1], "sonnet");
    assert.equal(launch[launch.indexOf("--effort") + 1], "medium");
  });

  test("a landed unit or an engine unit gets no child", () => {
    setupRun([unitOf("01"), unitOf("C1", { kind: "check" })]);
    assert.throws(
      () => start("C1"),
      /only ship, adopt, plan, fix, investigate/
    );
    assert.throws(() => start("ZZ"), /Unknown unit ZZ/);
  });
});

describe("child state, stop and open", () => {
  test("state follows the session of the child", () => {
    setupRun([unitOf("01")]);
    start("01");
    assert.equal(child("state", "01").state, "working");
    setSessions(sessions().map((s) => ({ ...s, status: "idle" })));
    assert.equal(child("state", "01").state, "idle");
    setSessions(
      sessions().map((s) => ({ ...s, status: "waiting_for_permission" }))
    );
    assert.equal(child("state", "01").state, "needs-permission");
    setSessions([]);
    assert.equal(child("state", "01").state, "gone");
  });

  test("stop ends the session and keeps the unit running for record", () => {
    setupRun([unitOf("01")]);
    start("01");
    const out = child("stop", "01");
    assert.equal(out.stopped, true);
    assert.deepEqual(calls().at(-1).argv, ["stop", "a1b2c3d4"]);
    assert.equal(child("state", "01").state, "gone");
    const entry = readState(runDir).units["01"];
    assert.equal(entry.status, "running");
    assert.equal(entry.child.stopped_at, AT);
  });

  test("open prints the command that opens the session in Desktop", () => {
    setupRun([unitOf("01")]);
    start("01");
    assert.equal(
      child("open", "01").command,
      "claude --desktop --resume a1b2c3d4-0000-4000-8000-000000000000"
    );
  });

  test("a unit with no child says so", () => {
    setupRun([unitOf("01")]);
    assert.throws(() => child("state", "01"), /has no child/);
    assert.throws(
      () => cmdChild(["poke", "01"], { "run-dir": runDir }, env),
      /child needs a command/
    );
  });
});
