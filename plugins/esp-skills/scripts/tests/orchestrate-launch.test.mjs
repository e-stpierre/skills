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
import { hasModel, workerModel } from "../lib/orchestrate/launch-desktop.mjs";
import {
  cmdChild as launchChild,
  launcherOf
} from "../lib/orchestrate/launch.mjs";
import { cmdRecord } from "../lib/orchestrate/recover.mjs";
import { cmdReport } from "../lib/orchestrate/report.mjs";
import {
  newUnitEntry,
  readState,
  updateState,
  writeGraph,
  writeNewState
} from "../lib/orchestrate/state.mjs";
import { parseArgs, run } from "../orchestrate.mjs";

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
    settings: {
      max_parallel: 3,
      merge_policy: "auto",
      max_rounds: 3,
      housekeeping: true,
      wait: { timeout_minutes: 60, interval_seconds: 30 }
    },
    units: Object.fromEntries(units.map((u) => [u.id, newUnitEntry()])),
    waits: {},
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

  test("with {repo}, a unit gets its worktree under the name of its repository", () => {
    const sibling = join(dir, "Pantry");
    git(dir, "init", "--quiet", "-b", "main", sibling);
    write(join(sibling, "README.md"), "# Pantry\n");
    git(sibling, "add", ".");
    git(sibling, "commit", "--quiet", "-m", "Open the pantry");
    // No repo_dir: the project directory of the run is the checkout.
    setupRun([
      unitOf("01", { repo_dir: null }),
      unitOf("02", { repo: "o/pantry", repo_dir: sibling })
    ]);
    write(join(runDir, "config.snapshot.json"), {
      worktrees: { root: join(dir, "all", "{repo}", "worktrees") }
    });
    // The origin of the shop is origin.git; the pantry has none.
    assert.equal(
      resolve(start("01").child.worktree),
      join(dir, "all", "origin", "worktrees", "run-dir-01")
    );
    scenario({ start: { id: "b2c3d4e5" } });
    assert.equal(
      resolve(start("02").child.worktree),
      join(dir, "all", "pantry", "worktrees", "run-dir-02")
    );
  });

  test("a worktree setup merged after the run started prepares the next child", () => {
    write(join(repo, "assets", "a.txt"), "flour\n");
    write(join(repo, ".git", "info", "exclude"), "assets\n");
    setupRun([unitOf("02")]);
    const other = join(dir, "other clone");
    git(dir, "clone", "--quiet", origin, other);
    write(join(other, ".esp-skills", "config.json"), {
      worktrees: { setup: { link: ["assets"] } }
    });
    git(other, "add", ".");
    git(other, "commit", "--quiet", "-m", "Add the worktree setup");
    git(other, "push", "--quiet", "origin", "main");

    const out = start("02");
    assert.equal(out.worktree.setup.linked, 1);
    assert.equal(
      readFileSync(join(out.child.worktree, "assets", "a.txt"), "utf8"),
      "flour\n"
    );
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

  test("a check, an await-pr still waiting or an unknown unit gets no child", () => {
    setupRun([
      unitOf("01"),
      unitOf("C1", { kind: "check" }),
      unitOf("P1", { kind: "await-pr", match: { head: "bot/version" } })
    ]);
    assert.throws(
      () => start("C1"),
      /only ship, adopt, await-pr, plan, fix, investigate/
    );
    assert.throws(() => start("P1"), /P1 still waits for its pull request/);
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

// ---------------------------------------------------------------------------
// Desktop worker pool
// ---------------------------------------------------------------------------

describe("desktop worker pool", () => {
  /** Every call the fake Desktop carried out, in order. */
  let desk;
  beforeEach(() => {
    desk = [];
  });

  const listed = () =>
    existsSync(join(dir, "sessions.json")) ? sessions() : [];
  const launch = (sub, id, options = {}) =>
    launchChild(id ? [sub, id] : [sub], { "run-dir": runDir, ...options }, env);
  const begin = (id, options = {}) =>
    launch("start", id, {
      "permission-mode": "auto",
      "session-tools": true,
      // The pool is a choice: the default launcher is background.
      launcher: "auto",
      ...options
    });

  /**
   * The fake Desktop: carries out the session calls of the pool on the
   * session list that `claude agents` prints, or refuses the first call of
   * the `refuse` purpose.
   */
  function desktop(list, { refuse = null } = {}) {
    for (const c of list) {
      if (c.purpose === refuse) return c;
      desk.push(c);
      const all = listed();
      const target = c.input.session_id ?? c.input.to;
      const session = all.find((s) => s.sessionId === target);
      assert.ok(session, `no session ${target}`);
      if (c.purpose === "message") session.status = "busy";
      if (c.purpose === "clear") session.status = "idle";
      setSessions(all);
    }
    return null;
  }

  /** A worker the owner's turn opened, in a worktree the app made. */
  function openWorker(n, options = {}) {
    const wt = join(dir, "app worktrees", `w${n}`);
    git(repo, "worktree", "add", "--quiet", "-b", `claude/w${n}`, wt, "main");
    setSessions([
      ...listed(),
      {
        id: `d${n}`,
        kind: "interactive",
        sessionId: `S${n}`,
        status: "idle",
        cwd: wt
      }
    ]);
    launch("started", `W${n}`, {
      "session-id": `S${n}`,
      worktree: wt,
      model: "opus",
      ...options
    });
    return wt;
  }

  /** The child reports, then the unit is recorded. */
  function finish(id, status = "done") {
    const attempt = readState(runDir).units[id].attempts;
    cmdReport({
      "run-dir": runDir,
      unit: id,
      attempt: String(attempt),
      status,
      summary: `${id} ${status}`
    });
    return cmdRecord({ "run-dir": runDir, unit: id }, env);
  }

  const noMerge = (id, extra = {}) =>
    unitOf(id, {
      settings: { ...unitOf(id).settings, merge: "none" },
      ...extra
    });
  const workerOf = (id) =>
    readState(runDir).pool.workers.find((w) => w.id === id);
  const decisions = () =>
    existsSync(join(runDir, "decisions.jsonl"))
      ? readFileSync(join(runDir, "decisions.jsonl"), "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l))
      : [];

  test("a worker has a model only when it surely runs it", () => {
    assert.equal(hasModel("claude-opus-5-5", "claude-opus-5-5"), true);
    assert.equal(hasModel("claude-opus-5-5", "opus"), true);
    assert.equal(hasModel("opus", "claude-opus-5-5"), false);
    assert.equal(hasModel("opus", "sonnet"), false);
    assert.equal(hasModel(null, "opus"), false);
  });

  test("a worker opened on the model of the unit gets the brief alone", () => {
    setupRun([noMerge("01")]);
    openWorker(1, { model: "opus" });
    const out = begin("01");
    assert.deepEqual(
      out.calls.map((c) => c.purpose),
      ["message"]
    );
    assert.match(out.calls[0].note, /change no model/);
    assert.equal(out.child.model, "opus");
  });

  test("a unit takes a free worker on its model, else a background child: no call changes a model", () => {
    setupRun([
      noMerge("01", { model: "sonnet" }),
      noMerge("02", { model: "haiku" })
    ]);
    openWorker(1);
    openWorker(2, { model: "claude-sonnet-5-6" });
    const out = begin("01");
    assert.equal(out.worker, "W2");
    assert.deepEqual(
      out.calls.map((c) => c.purpose),
      ["message"]
    );
    assert.equal(out.child.model, "claude-sonnet-5-6");
    assert.deepEqual(out.open, ["claude --desktop --resume S2"]);
    scenario({ start: { id: "b2c3d4e5" } });
    const other = begin("02");
    assert.equal(other.launcher, "background");
    assert.match(other.fallback, /on haiku .*1 free on another model/);
    assert.throws(
      () => launch("refused", "01", { call: "model", reason: "no" }),
      /--call must be one of message, clear/
    );
  });

  test("four units in sequence run on the same worker, with a clear between them", () => {
    const ids = ["01", "02", "03", "04"];
    setupRun(ids.map((id) => noMerge(id)));
    const wt = openWorker(1);
    for (const id of ids) {
      const out = begin(id);
      assert.equal(out.launcher, "desktop");
      assert.equal(out.worker, "W1");
      assert.deepEqual(
        out.calls.map((c) => c.purpose),
        ["message"]
      );
      assert.equal(desktop(out.calls), null);
      // Not cleared before the unit is recorded as finished.
      assert.throws(() => launch("release", id), /recorded as finished/);
      assert.equal(finish(id).status, "done");
      assert.equal(desktop(launch("release", id).calls), null);
      assert.equal(launch("cleared", id).status, "free");
    }
    assert.deepEqual(
      desk.map((c) => c.purpose),
      Array(4).fill(["message", "clear"]).flat()
    );
    assert.equal(calls().filter((c) => c.argv.includes("--bg")).length, 0);

    // The brief moves the worker's worktree first, then sets it up.
    const brief = readFileSync(join(runDir, "briefs", "04.md"), "utf8");
    assert.ok(brief.split("\n").length <= 60);
    assert.match(brief, /## First: Move the Worktree/);
    assert.match(brief, /status --porcelain` must print nothing/);
    assert.match(brief, /switch 'bake\/04'|switch bake\/04/);
    assert.match(
      brief,
      /worktree-setup\.mjs.* --config-ref origin\/main` must/
    );
    assert.ok(brief.includes(slash(wt)));
    assert.equal(workerOf("W1").status, "free");
  });

  test("a pool with no free worker gives the unit a running background child, and logs why", () => {
    setupRun([noMerge("01"), noMerge("02")]);
    openWorker(1);
    desktop(begin("01").calls);
    const out = begin("02");
    assert.equal(out.launcher, "background");
    assert.match(out.fallback, /no free Desktop worker on opus \(1 assigned\)/);
    assert.equal(child("state", "02").state, "working");
    const entry = readState(runDir).units["02"];
    assert.equal(entry.status, "running");
    assert.equal(entry.child.launcher, "background");
    assert.ok(
      decisions().some(
        (d) =>
          d.refs.includes("02") && /no free Desktop worker/.test(d.rationale)
      )
    );
  });

  test("a free worker of another repository never takes the unit: it gets a background child", () => {
    // The unit's repository is another clone: W1's worktree is of "shop repo".
    const mill = join(dir, "mill repo");
    git(dir, "clone", "--quiet", origin, mill);
    setupRun([noMerge("01", { repo: "o/mill", repo_dir: mill })]);
    openWorker(1);
    const out = begin("01");
    assert.equal(out.launcher, "background");
    assert.match(
      out.fallback,
      /no free Desktop worker on opus in .*mill repo \(0 assigned, 1 free in another repository\)/
    );
    assert.equal(workerOf("W1").status, "free");
    assert.equal(readState(runDir).units["01"].child.launcher, "background");
  });

  test("a refused clear keeps the worker out of the pool, so the next unit gets a background child", () => {
    setupRun([noMerge("01"), noMerge("02")]);
    openWorker(1);
    desktop(begin("01").calls);
    finish("01");
    const refused = desktop(launch("release", "01").calls, {
      refuse: "clear"
    });
    assert.equal(refused.purpose, "clear");
    launch("refused", "01", {
      call: "clear",
      reason: "The session is open on screen"
    });
    assert.equal(workerOf("W1").status, "assigned");
    assert.equal(workerOf("W1").clear.status, "refused");

    const out = begin("02");
    assert.equal(out.launcher, "background");
    assert.match(out.fallback, /W1 refused a clear/);
    assert.equal(child("state", "02").state, "working");

    // The next try clears it: the worker is back in the pool.
    desktop(launch("release", "01").calls);
    launch("cleared", "01");
    assert.equal(workerOf("W1").status, "free");
  });

  test("a refused message loses the worker and starts a background child for the unit", () => {
    setupRun([noMerge("01")]);
    openWorker(1);
    const out = begin("01");
    assert.equal(desktop(out.calls, { refuse: "message" }).purpose, "message");
    const back = launch("refused", "01", {
      call: "message",
      reason: "Start sessions only on the user's own words",
      "permission-mode": "auto"
    });
    assert.equal(back.launcher, "background");
    assert.match(back.fallback, /W1 refused the message call/);
    // The brief never reached the worker: the child keeps attempt 1.
    assert.equal(back.child.attempt, 1);
    assert.equal(child("state", "01").state, "working");
    assert.equal(workerOf("W1").status, "lost");
    assert.equal(workerOf("W1").unit, null);
  });

  test("a refused merge keeps its worker: the owner may answer there", () => {
    setupRun([noMerge("01")]);
    openWorker(1);
    desktop(begin("01").calls);
    const attempt = readState(runDir).units["01"].attempts;
    cmdReport({
      "run-dir": runDir,
      unit: "01",
      attempt: String(attempt),
      status: "awaiting-human",
      summary: "Auto mode denied the merge of the menu"
    });
    const out = cmdRecord({ "run-dir": runDir, unit: "01" }, env);
    assert.equal(out.case, "merge-denied");
    assert.equal(out.response.owner.session.worker, "W1");
    assert.match(out.response.owner.session.open, /--resume S1$/);
    assert.throws(() => launch("release", "01"), /merge-denied/);
    assert.equal(workerOf("W1").status, "assigned");
  });

  test("a paused unit keeps its worker, and resumes in it", () => {
    setupRun([noMerge("01"), noMerge("02")]);
    openWorker(1);
    openWorker(2);
    const first = begin("01");
    assert.equal(first.worker, "W1");
    desktop(first.calls);
    assert.equal(finish("01", "paused").status, "pending");
    assert.throws(() => launch("release", "01"), /paused/);

    const other = begin("02");
    assert.equal(other.worker, "W2");
    desktop(other.calls);

    const again = begin("01");
    assert.equal(again.launcher, "desktop");
    assert.equal(again.worker, "W1");
    assert.equal(again.held, true);
    assert.equal(again.child.attempt, 2);
    const brief = readFileSync(join(runDir, "briefs", "01.md"), "utf8");
    assert.match(brief, /already holds this unit/);
    assert.doesNotMatch(brief, /Move the Worktree/);
    assert.match(brief, /attempt 2/);
  });

  test("the pool refuses a unit whose background child is still live", () => {
    setupRun([noMerge("01")]);
    // No worker yet: the unit falls back to a background child.
    assert.equal(begin("01").launcher, "background");
    openWorker(1);
    assert.throws(
      () => begin("01", { launcher: "desktop" }),
      /already has a live child \(a1b2c3d4, working\)/
    );
    assert.equal(workerOf("W1").status, "free");
    assert.equal(readState(runDir).units["01"].child.launcher, "background");
  });

  test("a branch left in another worker's worktree is detached before the unit starts again", () => {
    setupRun([noMerge("01")]);
    const w1 = openWorker(1);
    const w2 = openWorker(2);
    desktop(begin("01").calls);
    // The worker moved its worktree to the unit's branch, then failed.
    git(w1, "switch", "--quiet", "-c", "bake/01");
    finish("01", "failed");
    // W1's session dies: it is lost, with its worktree still on the branch.
    setSessions(listed().filter((x) => x.sessionId !== "S1"));

    write(join(w1, "scratch.txt"), "left behind\n");
    assert.throws(
      () => begin("01"),
      /bake\/01 is checked out in .*worker W1.*uncommitted files/
    );
    rmSync(join(w1, "scratch.txt"));
    const again = begin("01");
    assert.equal(again.worker, "W2");
    assert.deepEqual(again.detached, ["W1"]);
    assert.equal(git(w1, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD");
    // The branch is free: W2's worktree can take it.
    git(w2, "switch", "--quiet", "bake/01");
  });

  test("a background child takes the branch a worker's worktree left behind", () => {
    setupRun([noMerge("01")]);
    const w1 = openWorker(1);
    desktop(begin("01").calls);
    git(w1, "switch", "--quiet", "-c", "bake/01");
    finish("01", "failed");
    const out = begin("01", { launcher: "background" });
    assert.equal(out.launcher, "background");
    assert.equal(readState(runDir).units["01"].child.branch, "bake/01");
  });

  test("a unit that failed in a background child starts again in a worker, and its background worktree is detached", () => {
    setupRun([noMerge("01")]);
    // No worker yet: the unit falls back to a background child on bake/01.
    const first = begin("01");
    assert.equal(first.launcher, "background");
    const bg = first.worktree.path;
    assert.equal(git(bg, "rev-parse", "--abbrev-ref", "HEAD"), "bake/01");
    finish("01", "failed");
    setSessions(listed().map((s) => ({ ...s, state: "done" })));

    const w1 = openWorker(1);
    const again = begin("01");
    assert.equal(again.launcher, "desktop");
    assert.equal(again.worker, "W1");
    assert.deepEqual(again.detached, [slash(bg)]);
    assert.equal(git(bg, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD");
    // The branch is free: the worker's worktree can take it.
    git(w1, "switch", "--quiet", "bake/01");

    // A later background child takes the detached worktree back.
    desktop(again.calls);
    git(w1, "switch", "--quiet", "--detach");
    finish("01", "failed");
    const back = begin("01", { launcher: "background" });
    assert.equal(back.worktree.reused, true);
    assert.equal(git(bg, "rev-parse", "--abbrev-ref", "HEAD"), "bake/01");
  });

  test("a conflict fix takes the branch from the stopped child of its unit, which finds it back", () => {
    const fix = unitOf("f1", { kind: "fix" });
    fix.settings.branch = "bake/01";
    setupRun([noMerge("01"), fix]);
    // The unit failed in a background child, whose worktree keeps bake/01.
    const bg = begin("01").worktree.path;
    finish("01", "failed");
    setSessions(listed().map((s) => ({ ...s, state: "done" })));

    scenario({ start: { id: "b2c3d4e5" } });
    const fixed = begin("f1", { launcher: "background" });
    const wt = fixed.worktree.path;
    assert.equal(git(bg, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD");
    assert.equal(git(wt, "rev-parse", "--abbrev-ref", "HEAD"), "bake/01");
    write(join(wt, "menu.txt"), "resolved\n");
    git(wt, "add", ".");
    git(wt, "commit", "--quiet", "-m", "Resolve the menu");
    finish("f1");
    setSessions(listed().map((s) => ({ ...s, state: "done" })));

    scenario({ start: { id: "c3d4e5f6" } });
    begin("01", { launcher: "background" });
    assert.equal(git(bg, "rev-parse", "--abbrev-ref", "HEAD"), "bake/01");
    assert.ok(existsSync(join(bg, "menu.txt")));
  });

  test("the idle child of a recorded unit is stopped, so a fresh one starts", () => {
    setupRun([noMerge("01")]);
    begin("01");
    finish("01", "failed");
    setSessions(listed().map((s) => ({ ...s, status: "idle" })));
    scenario({ start: { id: "b2c3d4e5" } });
    const out = begin("01", { launcher: "background" });
    assert.equal(out.child.id, "b2c3d4e5");
    assert.ok(calls().some((c) => c.argv.includes("stop")));
  });

  test("a last attempt on the same model starts with a clear context", () => {
    setupRun([noMerge("01")]);
    openWorker(1);
    desktop(begin("01").calls);
    finish("01", "paused");
    updateState(runDir, (s) => {
      s.units["01"].last_attempt = true;
    });
    assert.deepEqual(
      begin("01").calls.map((c) => c.purpose),
      ["clear", "message"]
    );
  });

  test("a last attempt on another model leaves its worker for one on that model", () => {
    setupRun([noMerge("01")]);
    const snapshot = join(runDir, "config.snapshot.json");
    write(snapshot, {
      worktrees: { root: join(dir, "work trees") },
      orchestrate: {
        models: {
          ship: { model: "sonnet" },
          last_attempt: { model: "opus", effort: "xhigh" }
        }
      }
    });
    openWorker(1, { model: "sonnet" });
    openWorker(2);
    const first = begin("01", { "orchestrator-model": "opus" });
    assert.equal(first.worker, "W1");
    desktop(first.calls);
    finish("01", "paused");
    const path = join(runDir, "orchestrate.json");
    const state = JSON.parse(readFileSync(path, "utf8"));
    state.units["01"].last_attempt = true;
    state.units["01"].recovery.case = "pr-blocked";
    write(path, state);
    assert.throws(() => launch("release", "01"), /01/);

    const last = begin("01", { "orchestrator-model": "opus" });
    assert.equal(last.worker, "W2");
    assert.deepEqual(last.lost, ["W1"]);
    assert.equal(workerOf("W1").status, "lost");
    assert.match(workerOf("W1").reason, /left it for a worker on opus/);
    assert.deepEqual(
      last.calls.map((c) => c.purpose),
      ["message"]
    );
    const brief = readFileSync(join(runDir, "briefs", "01.md"), "utf8");
    assert.match(brief, /switch bake\/01/);
  });

  test("a worker whose session is gone is lost, and not assigned", () => {
    setupRun([noMerge("01")]);
    openWorker(1);
    setSessions([]);
    const out = begin("01");
    assert.equal(out.launcher, "background");
    assert.deepEqual(out.lost, ["W1"]);
    assert.equal(workerOf("W1").status, "lost");
  });

  test("the model of a worker is never above the orchestrator's", () => {
    assert.deepEqual(workerModel("opus", "sonnet"), {
      model: "sonnet",
      narrowed: true
    });
    assert.deepEqual(workerModel("haiku", "sonnet"), {
      model: "haiku",
      narrowed: false
    });
    assert.deepEqual(workerModel("claude-opus-5-5", "opus"), {
      model: "claude-opus-5-5",
      narrowed: false
    });
    assert.deepEqual(workerModel("mystery", "opus"), {
      model: "opus",
      narrowed: true
    });
    assert.deepEqual(workerModel(null, "opus"), {
      model: "opus",
      narrowed: false
    });

    setupRun([noMerge("01", { model: "opus" })]);
    openWorker(1, { model: "sonnet" });
    const out = begin("01", { "orchestrator-model": "sonnet" });
    assert.equal(out.child.model, "sonnet");
    assert.match(out.narrowed, /asked for opus/);
  });

  test("background is the default; auto takes the pool with the session tools, else background", () => {
    const auto = { orchestrate: { launcher: "auto" } };
    assert.equal(
      launcherOf({}, { "session-tools": true }).launcher,
      "background"
    );
    assert.equal(launcherOf(auto, {}).launcher, "background");
    assert.equal(
      launcherOf(auto, { "session-tools": true }).launcher,
      "desktop"
    );
    assert.equal(
      launcherOf({ orchestrate: { launcher: "desktop" } }, {}).launcher,
      "desktop"
    );
    assert.equal(
      launcherOf(
        { orchestrate: { launcher: "desktop" } },
        { launcher: "background", "session-tools": true }
      ).launcher,
      "background"
    );
    // The launcher of the run (init --launcher) sits between the two.
    assert.deepEqual(
      launcherOf({ orchestrate: { launcher: "desktop" } }, {}, "background"),
      { launcher: "background", why: "the launcher of the run" }
    );
    assert.equal(
      launcherOf({}, { launcher: "desktop" }, "background").launcher,
      "desktop"
    );
    assert.throws(
      () => launcherOf({}, { launcher: "tmux" }),
      (err) => err.exitCode === 2
    );

    setupRun([noMerge("01"), noMerge("02")]);
    openWorker(1);
    const byDefault = launcherOf(readState(runDir).config_snapshot ?? {}, {
      "session-tools": true
    });
    assert.equal(byDefault.launcher, "background");
    const plain = begin("01", { "session-tools": false });
    assert.equal(plain.launcher, "background");
    assert.equal(plain.fallback, undefined);
    scenario({ start: { id: "b2c3d4e5" } });
    const forced = begin("02", { launcher: "desktop", "session-tools": false });
    assert.equal(forced.launcher, "desktop");
    assert.equal(forced.worker, "W1");
  });

  test("state, open and stop follow the worker of the unit", () => {
    setupRun([noMerge("01")]);
    openWorker(1);
    const out = begin("01");
    assert.equal(launch("state", "01").state, "idle");
    desktop(out.calls);
    assert.equal(launch("state", "01").state, "working");
    assert.equal(launch("open", "01").command, "claude --desktop --resume S1");
    const stop = launch("stop", "01");
    assert.equal(stop.calls[0].purpose, "message");
    assert.equal(stop.calls[0].input.to, "S1");
    assert.equal(readState(runDir).units["01"].child.stopped_at, AT);
    assert.throws(() => begin("01"), /already has a live child \(worker W1\)/);
  });

  test("workers lists the pool and the calls that open the missing ones", () => {
    setupRun([noMerge("01"), noMerge("02"), noMerge("03")]);
    const empty = launch("workers");
    // Three independent units: min(3, 3) + 2 spare.
    assert.equal(empty.size, 5);
    assert.equal(empty.missing, 5);
    assert.deepEqual(
      empty.calls.map((c) => c.worker),
      ["W1", "W2", "W3", "W4", "W5"]
    );
    assert.deepEqual(
      empty.calls.map((c) => c.input.model),
      ["opus", "opus", "sonnet", "opus", "opus"]
    );
    assert.equal(empty.calls[0].tool, "mcp__ccd_session__start_session");
    // The input start_session takes: a title, a [a-z0-9-] name up to 24
    // characters, a background of 80 or more, and a worktree of its own.
    const open = empty.calls[0].input;
    assert.equal(open.initiation, "user_asked");
    assert.equal(open.use_worktree, true);
    assert.ok(open.title.length > 0 && open.title.length < 60);
    assert.match(open.name, /^[a-z0-9-]{1,24}$/);
    assert.match(open.name, /^w1-/);
    assert.ok(open.background.length >= 80);
    assert.ok(open.prompt.length > 0);
    openWorker(1);
    const one = launch("workers", null, { count: "2" });
    assert.equal(one.free, 1);
    assert.deepEqual(
      one.calls.map((c) => c.worker),
      ["W2"]
    );
    assert.throws(
      () => launch("started", "W9", { "session-id": "S9", worktree: dir }),
      /needs --model/
    );
    assert.throws(
      () =>
        launch("started", "W1", {
          "session-id": "S9",
          worktree: dir,
          model: "opus"
        }),
      /already in the pool/
    );
  });

  test("the missing workers of another repository open in its checkout", () => {
    const lib = join(dir, "kitchen lib");
    git(dir, "clone", "--quiet", origin, lib);
    setupRun([
      noMerge("01", { repo: "acme/kitchen-lib", repo_dir: lib }),
      noMerge("02")
    ]);
    openWorker(1);
    const out = launch("workers");
    const cwds = out.calls.map((c) => c.input.cwd ?? null);
    assert.equal(cwds.filter((c) => c === lib).length >= 1, true);
    const call = out.calls.find((c) => c.input.cwd === lib);
    assert.match(call.note, /must have trusted .*kitchen lib/);
    assert.ok(cwds.every((c) => c === lib || c === null));
  });

  test("with work left in one repository only, the missing workers open there", () => {
    const lib = join(dir, "kitchen lib");
    git(dir, "clone", "--quiet", origin, lib);
    const units = [
      noMerge("01", { repo: "acme/kitchen-lib", repo_dir: lib }),
      noMerge("02")
    ];
    const cwds = () => launch("workers").calls.map((c) => c.input.cwd ?? null);
    const land = (id) =>
      updateState(runDir, (s) => {
        s.units[id].status = "merged";
      });

    // Only the library is left: the open home worker is no use to it.
    setupRun(units);
    openWorker(1);
    land("02");
    assert.deepEqual(cwds(), [lib, lib, lib]);

    // Only the home repository is left: its worker counts, one of the
    // library does not.
    setupRun(units);
    openWorker(2);
    const wt = join(dir, "app worktrees", "lib");
    git(lib, "worktree", "add", "--quiet", "-b", "claude/lib", wt, "main");
    launch("started", "W3", {
      "session-id": "S3",
      worktree: wt,
      model: "opus"
    });
    land("01");
    assert.deepEqual(cwds(), [null, null]);
  });

  test("the workers are archived at the end of the run, once nothing is left uncommitted", () => {
    setupRun([noMerge("01")]);
    openWorker(1);
    const dirty = openWorker(2);
    const out = begin("01");
    desktop(out.calls);
    assert.throws(() => launch("archive"), /still running \(01\)/);
    finish("01");
    desktop(launch("release", "01").calls);
    launch("cleared", "01");
    write(join(dirty, "scratch.txt"), "left behind\n");
    const end = launch("archive");
    assert.deepEqual(end.archived, ["W1"]);
    assert.equal(end.kept[0].worker, "W2");
    assert.match(end.kept[0].reason, /1 uncommitted file/);
    assert.deepEqual(end.calls, [
      {
        tool: "mcp__ccd_session_mgmt__archive_session",
        purpose: "archive",
        input: { session_id: "S1" },
        note: "Worker W1"
      }
    ]);
    assert.equal(workerOf("W1").status, "archived");
    assert.equal(workerOf("W2").status, "free");
  });

  test("orchestrate.mjs runs the child commands", () => {
    setupRun([noMerge("01")]);
    const parsed = parseArgs(["child", "start", "01", "--session-tools"]);
    assert.equal(parsed.options["session-tools"], true);
    const { output } = run(
      ["child", "workers", "--run-dir", runDir, "--count", "1"],
      env
    );
    assert.equal(output.missing, 1);
    const started = run(
      [
        "child",
        "start",
        "01",
        "--run-dir",
        runDir,
        "--permission-mode",
        "auto"
      ],
      env
    ).output;
    assert.equal(started.launcher, "background");
    assert.equal(
      run(["child", "state", "01", "--run-dir", runDir], env).output.state,
      "working"
    );
  });
});
