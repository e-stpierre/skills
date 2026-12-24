import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, test } from "node:test";
import { childBrief } from "../lib/orchestrate/brief-child.mjs";
import { openPrOf } from "../lib/orchestrate/launch-background.mjs";
import {
  cmdLock,
  cmdLockEpic,
  cmdResume,
  epicLockPath,
  runLockPath
} from "../lib/orchestrate/resume.mjs";
import {
  newUnitEntry,
  readState,
  updateState,
  writeGraph,
  writeNewState
} from "../lib/orchestrate/state.mjs";
import { run } from "../orchestrate.mjs";

const FAKE_CLAUDE = join(
  dirname(fileURLToPath(import.meta.url)),
  "helpers",
  "fake-claude.mjs"
);
const STARTED = "2026-03-02T08:00:00.000Z";
const AT = "2026-03-02T09:00:00.000Z";
const pr = (n) => `https://github.com/o/shop/pull/${n}`;

let tmp;
let dir;
let runsRoot;
let env;

const write = (path, data) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof data === "string" ? data : JSON.stringify(data));
};

const ship = (id, extra = {}) => ({
  id,
  kind: "ship",
  title: `Unit ${id}`,
  repo: "o/shop",
  repo_dir: "/shop",
  depends_on: [],
  files: [`src/${id}.js`],
  files_missing: [],
  resources: [],
  run_dir: null,
  plan_path: null,
  brief: `Bake ${id}`,
  settings: { branch: `bake/${id}`, merge: "auto" },
  pr: null,
  ...extra
});

/** A background child of a unit, started before the run went down. */
const child = (id, extra = {}) => ({
  launcher: "background",
  id: `c0ffee${id}`,
  session_id: `sess-${id}`,
  attempt: 1,
  worktree: `/work/${id}`,
  branch: `bake/${id}`,
  started_at: STARTED,
  stopped_at: null,
  ...extra
});

const alive = (id, state = "working") => ({
  id: `c0ffee${id}`,
  sessionId: `sess-${id}`,
  state
});

function setup({ units, entries = {}, epic = null } = {}) {
  const snapshot = join(dir, "config.snapshot.json");
  write(snapshot, { runs: { root: runsRoot } });
  writeNewState(dir, {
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
      units.map((u) => [u.id, { ...newUnitEntry(), ...entries[u.id] }])
    ),
    waits: {},
    config_snapshot: snapshot
  });
  writeGraph(dir, epic ? { epic, units } : { units });
}

/** A running unit with its child. */
const running = (id, extra = {}) => ({
  status: "running",
  run_dir: join(dir, "units", id),
  started_at: STARTED,
  attempts: 1,
  child: child(id),
  ...extra
});

/** An esp-ship run of a unit that has not ended. */
const shipRun = (id, data = {}) =>
  write(join(dir, "units", id, "ship.json"), {
    branch: `bake/${id}`,
    phases: ["implement", "pr", "merge"],
    phase_status: { implement: "done", pr: "running", merge: "pending" },
    ...data
  });

/**
 * Fakes of the session list and of gh: `pulls` maps a URL or a branch to the
 * pull request gh prints; any other target has none.
 */
function fakeIo({
  sessions = [],
  pulls = {},
  ghError = null,
  listError = null
} = {}) {
  const calls = [];
  return {
    calls,
    io: {
      listSessions: () => {
        if (listError) throw new Error(listError);
        return sessions;
      },
      gh: (args) => {
        calls.push(args);
        if (ghError) throw new Error(ghError);
        const found = pulls[args[2]];
        if (!found) throw new Error("no pull requests found for branch");
        return found;
      }
    }
  };
}

const pull = (n, state, branch) => ({
  url: pr(n),
  state,
  headRefName: branch,
  mergeCommit: state === "MERGED" ? { oid: `abc${n}` } : null
});

const resume = (io, session = "orch-1") =>
  cmdResume({ "run-dir": dir, "session-id": session }, env, { io });
const entry = (id) => readState(dir).units[id];

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "esp-resume-"));
  dir = join(tmp, "run");
  runsRoot = join(tmp, "runs");
  write(join(dir, "run.json"), {
    id: "bakery",
    type: "skill",
    status: "running",
    started_at: STARTED
  });
  env = { ESP_RUNS_NOW: AT };
});

afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe("resume after a restart", () => {
  test("with one child alive, one dead and one merged, only the dead one restarts", () => {
    setup({
      units: [
        ship("01"),
        ship("02"),
        ship("03"),
        ship("04", { depends_on: ["03"] })
      ],
      entries: {
        "01": running("01"),
        "02": running("02"),
        "03": running("03")
      }
    });
    shipRun("01");
    shipRun("02");
    shipRun("03");
    const { io } = fakeIo({
      sessions: [alive("01"), { ...alive("03"), state: "done" }],
      pulls: {
        "bake/02": pull(2, "OPEN", "bake/02"),
        "bake/03": pull(3, "MERGED", "bake/03")
      }
    });
    const before = entry("01");
    const out = resume(io);

    assert.deepEqual(out.kept, [{ unit: "01", state: "working" }]);
    assert.deepEqual(
      out.restart.map((r) => [r.unit, r.how]),
      [["02", "resume"]]
    );
    assert.match(out.restart[0].next, /^child start 02 --permission-mode/);
    assert.deepEqual(
      out.merged.map(({ unit, pr }) => ({ unit, pr })),
      [{ unit: "03", pr: pr(3) }]
    );
    // A unit that lands here is housekept, like one record lands.
    assert.equal(entry("03").housekept, true);
    // Its esp-ship run names no base: nothing is tidied.
    assert.equal(out.merged[0].housekeeping.status, "skipped");
    assert.deepEqual(out.record, []);
    assert.deepEqual(out.unknown, []);

    assert.deepEqual(entry("01"), before);
    const dead = entry("02");
    assert.equal(dead.status, "pending");
    assert.equal(dead.resume, true);
    assert.equal(dead.recoveries, 0, "a restart of the run counts no recovery");
    assert.equal(dead.attempts, 1, "the next child gets attempt 2");
    assert.equal(dead.child.gone_at, AT);
    assert.deepEqual(dead.restart, { how: "resume", at: AT });
    const landed = entry("03");
    assert.equal(landed.status, "merged");
    assert.equal(landed.pr, pr(3));
    assert.equal(landed.merge_commit, "abc3");
    assert.equal(entry("04").status, "pending");
  });

  test("a dead child with only an open pull request restarts with --pr", () => {
    setup({ units: [ship("01")], entries: { "01": running("01") } });
    const { io } = fakeIo({ pulls: { "bake/01": pull(7, "OPEN", "bake/01") } });
    const out = resume(io);
    assert.deepEqual(
      out.restart.map((r) => [r.unit, r.how, r.pr]),
      [["01", "pr", pr(7)]]
    );
    const e = entry("01");
    assert.equal(e.pr, pr(7));
    // child start writes a brief that takes the pull request over.
    const unit = ship("01");
    const brief = childBrief(unit, {
      runDir: dir,
      worktree: "/work/01",
      attempt: 2,
      pr: openPrOf(unit, e, false)
    });
    assert.match(brief, new RegExp(`--pr ${pr(7).replace(/\//g, "\\/")}`));
    assert.doesNotMatch(brief, /--resume/);
  });

  test("openPrOf keeps the found pull request of a resumed await-pr unit", () => {
    const found = { pr: pr(9) };
    assert.equal(openPrOf({ id: "02", kind: "await-pr" }, found, true), pr(9));
    assert.equal(openPrOf({ id: "02", kind: "await-pr" }, found, false), pr(9));
    assert.equal(openPrOf({ id: "01", kind: "ship" }, found, true), null);
    assert.equal(openPrOf({ id: "01", kind: "ship" }, found, false), pr(9));
    const brief = childBrief(
      { id: "02", kind: "await-pr", title: "Wait" },
      {
        runDir: dir,
        worktree: "/work/02",
        attempt: 2,
        resume: true,
        pr: openPrOf({ kind: "await-pr" }, found, true)
      }
    );
    assert.match(brief, /--resume --run-dir /);
  });

  test("a dead child with neither a run nor a pull request starts anew", () => {
    setup({ units: [ship("01")], entries: { "01": running("01") } });
    const { io } = fakeIo();
    const out = resume(io);
    assert.deepEqual(
      out.restart.map((r) => [r.unit, r.how, r.pr]),
      [["01", "start", null]]
    );
    assert.equal(entry("01").status, "pending");
  });

  test("a closed pull request is not taken over", () => {
    setup({
      units: [ship("01")],
      entries: { "01": running("01", { pr: pr(5) }) }
    });
    const { io } = fakeIo({ pulls: { [pr(5)]: pull(5, "CLOSED", "bake/01") } });
    const out = resume(io);
    assert.equal(out.restart[0].how, "start");
    assert.equal(entry("01").pr, null);
  });

  test("a dead child that reported is left to record", () => {
    setup({ units: [ship("01")], entries: { "01": running("01") } });
    write(join(dir, "reports", "01.json"), {
      unit: "01",
      attempt: 1,
      status: "paused",
      summary: "Context budget reached",
      at: AT
    });
    const { io, calls } = fakeIo();
    const before = entry("01");
    const out = resume(io);
    assert.deepEqual(out.record, [
      { unit: "01", status: "paused", next: "record --unit 01" }
    ]);
    assert.deepEqual(out.restart, []);
    assert.deepEqual(calls, [], "GitHub is not read for a reported unit");
    assert.deepEqual(entry("01"), before);
  });

  test("nothing changes for a unit whose facts cannot be read", () => {
    setup({
      units: [ship("01"), ship("02")],
      entries: { "01": running("01"), "02": running("02") }
    });
    const before = [entry("01"), entry("02")];
    let out = resume(fakeIo({ ghError: "gh: HTTP 502" }).io);
    assert.deepEqual(
      out.unknown.map((u) => u.unit),
      ["01", "02"]
    );
    assert.match(out.unknown[0].reason, /GitHub cannot be read: gh: HTTP 502/);
    out = resume(fakeIo({ listError: "claude agents failed" }).io);
    assert.match(out.unknown[0].reason, /sessions cannot be listed/);
    assert.deepEqual([entry("01"), entry("02")], before);
  });

  test("a unit that waits on its pull request lands when it merged", () => {
    setup({
      units: [ship("01"), ship("02")],
      entries: {
        "01": { status: "pending", pr: pr(1) },
        "02": { status: "pending", pr: pr(2) }
      }
    });
    const { io } = fakeIo({
      pulls: {
        [pr(1)]: pull(1, "MERGED", "bake/01"),
        [pr(2)]: pull(2, "OPEN", "bake/02")
      }
    });
    const out = resume(io);
    assert.deepEqual(
      out.merged.map(({ unit, pr }) => ({ unit, pr })),
      [{ unit: "01", pr: pr(1) }]
    );
    assert.deepEqual(out.restart, []);
    assert.equal(entry("01").status, "merged");
    assert.equal(entry("02").status, "pending");
  });

  test("a Desktop child is alive through its worker; gone workers are lost", () => {
    setup({
      units: [ship("01")],
      entries: {
        "01": running("01", {
          child: child("01", {
            launcher: "desktop",
            id: undefined,
            worker: "W1",
            session_id: "w-1"
          })
        })
      }
    });
    updateState(dir, (s) => {
      s.pool = {
        workers: [
          { id: "W1", session_id: "w-1", status: "assigned", unit: "01" },
          { id: "W2", session_id: "w-2", status: "free", unit: null },
          { id: "W3", session_id: "w-3", status: "lost", unit: null }
        ]
      };
    });
    const { io } = fakeIo({ sessions: [{ sessionId: "w-1", status: "idle" }] });
    const out = resume(io);
    assert.deepEqual(out.kept, [{ unit: "01", state: "idle" }]);
    assert.deepEqual(out.lost_workers, ["W2"]);
    const workers = readState(dir).pool.workers;
    assert.deepEqual(
      workers.map((w) => w.status),
      ["assigned", "lost", "lost"]
    );
  });

  test("the usage limit, the critical stops and the waits are kept", () => {
    setup({
      units: [ship("01"), ship("02", { kind: "check", settings: {} })],
      entries: {
        "01": {
          status: "pending",
          resume: true,
          recovery: { case: "usage-limit", action: "wait", at: AT }
        },
        "02": { status: "waiting" }
      }
    });
    updateState(dir, (s) => {
      s.usage_limit = { until: "2026-03-02T12:00:00.000Z" };
      s.critical_stops = [{ id: "CS-1", status: "open", units: ["01"] }];
      s.waits["02"] = { kind: "command", status: "started", restart: false };
      s.phase = "done";
    });
    const out = resume(fakeIo().io);
    assert.deepEqual(out.usage_limit, { until: "2026-03-02T12:00:00.000Z" });
    assert.deepEqual(out.critical_stops, ["CS-1"]);
    assert.deepEqual(out.restarted_waits, ["02"]);
    assert.equal(out.phase, "run");
    const s = readState(dir);
    assert.equal(s.waits["02"].restart, true);
    assert.equal(s.units["01"].recovery.case, "usage-limit");
  });

  test("a repeated failure waits for the owner, not for a resume", () => {
    setup({
      units: [ship("01")],
      entries: {
        "01": {
          status: "awaiting-human",
          run_dir: join(dir, "units", "01"),
          recovery: { case: "repeated-failure", action: "decide" }
        }
      }
    });
    assert.deepEqual(resume(fakeIo().io).resumed, []);
    assert.equal(entry("01").status, "awaiting-human");
  });

  test("units awaiting a human go again, unless an open critical stop holds them", () => {
    const blocked = (extra = {}) => ({
      status: "awaiting-human",
      run_dir: join(dir, "units", "01"),
      reason: "Which oven?",
      question: "Which oven?",
      ended_at: AT,
      ...extra
    });
    setup({
      units: [ship("01"), ship("02"), ship("03", { depends_on: ["01"] })],
      entries: {
        "01": blocked(),
        "02": blocked({ recovery: { case: "critical", action: "owner" } }),
        "03": { status: "blocked", reason: "dependency 01 is awaiting-human" }
      }
    });
    updateState(dir, (s) => {
      s.critical_stops = [{ id: "CS-1", status: "open", units: ["02"] }];
    });
    const out = resume(fakeIo().io);
    assert.deepEqual(out.resumed, ["01"]);
    const first = entry("01");
    assert.equal(first.status, "pending");
    assert.equal(first.resume, true);
    assert.equal(first.question, null);
    assert.equal(entry("02").status, "awaiting-human");
    assert.equal(entry("03").status, "pending");
  });

  test("the resume is logged as one decision", () => {
    setup({ units: [ship("01")], entries: { "01": running("01") } });
    resume(fakeIo().io);
    const lines = readFileSync(join(dir, "decisions.jsonl"), "utf8")
      .trim()
      .split("\n");
    const decision = JSON.parse(lines.at(-1));
    assert.match(
      decision.decision,
      /Resume in session orch-1: 0 child\(ren\) kept, 1 restarted/
    );
    assert.deepEqual(decision.refs, ["01"]);
  });
});

describe("locks", () => {
  const epic = {
    index: "/repo/_docs/tasks/bakery/index.md",
    slug: "bakery",
    title: "Bakery"
  };
  const lockOf = (path) => JSON.parse(readFileSync(path, "utf8"));
  const take = (session, io) =>
    cmdLock(["take"], { "run-dir": dir, "session-id": session }, env, { io });

  test("resume takes the run and epic locks, naming its session", () => {
    setup({ units: [ship("01")], epic });
    const out = resume(fakeIo().io);
    assert.deepEqual(
      out.locks.map((l) => l.scope),
      ["run", "epic"]
    );
    const runLock = lockOf(runLockPath(dir));
    assert.equal(runLock.session_id, "orch-1");
    assert.equal(runLock.run_dir, dir);
    const epicLock = lockOf(epicLockPath(runsRoot, "bakery"));
    assert.equal(epicLock.session_id, "orch-1");
    assert.equal(epicLock.epic, "bakery");
  });

  test("a lock of a live session is refused, and nothing changes", () => {
    setup({ units: [ship("01")], entries: { "01": running("01") } });
    take("orch-1", fakeIo().io);
    const sessions = [{ sessionId: "orch-1", status: "idle" }];
    const before = entry("01");
    assert.throws(
      () => resume(fakeIo({ sessions }).io, "orch-2"),
      /held by session orch-1.*idle: one orchestrator per run/
    );
    assert.deepEqual(entry("01"), before);
    assert.equal(lockOf(runLockPath(dir)).session_id, "orch-1");
  });

  test("a lock whose session is gone is taken over", () => {
    setup({ units: [ship("01")] });
    take("orch-1", fakeIo().io);
    const out = take(
      "orch-2",
      fakeIo({ sessions: [{ sessionId: "orch-1", state: "done" }] }).io
    );
    assert.equal(out.locks[0].taken_over, "orch-1");
    const held = lockOf(runLockPath(dir));
    assert.equal(held.session_id, "orch-2");
    assert.equal(held.took_over, "orch-1");
  });

  test("the same session renews its lock, and an unknown list refuses another", () => {
    setup({ units: [ship("01")] });
    take("orch-1", fakeIo().io);
    const again = take("orch-1", fakeIo({ listError: "no claude" }).io);
    assert.equal(again.locks[0].taken_over, null);
    assert.throws(
      () => take("orch-2", fakeIo({ listError: "no claude" }).io),
      /cannot be listed.*no claude/
    );
  });

  test("an epic held by another live run keeps the run lock untaken", () => {
    setup({ units: [ship("01")], epic });
    write(epicLockPath(runsRoot, "bakery"), {
      session_id: "loop-9",
      run_dir: "/other/run",
      taken_at: STARTED
    });
    assert.throws(
      () =>
        take(
          "orch-1",
          fakeIo({ sessions: [{ sessionId: "loop-9", status: "busy" }] }).io
        ),
      /epic lock .* held by session loop-9 \(run \/other\/run\)/
    );
    assert.equal(existsSync(runLockPath(dir)), false);
  });

  test("release frees only the locks of its session", () => {
    setup({ units: [ship("01")], epic });
    take("orch-1", fakeIo().io);
    const opts = (session) => ({ "run-dir": dir, "session-id": session });
    assert.deepEqual(cmdLock(["release"], opts("orch-2"), env).released, []);
    assert.deepEqual(cmdLock(["release"], opts("orch-1"), env).released, [
      "run",
      "epic"
    ]);
    const shown = cmdLock(["show"], { "run-dir": dir }, env);
    assert.deepEqual(
      shown.locks.map((l) => l.held),
      [null, null]
    );
  });

  describe("lock --epic", () => {
    const index = "/repo/_docs/tasks/2026-03-02_bakery/index.md";
    const check = (io, options = {}) =>
      cmdLockEpic({ epic: index, "project-dir": tmp, ...options }, env, { io });
    const epicEnv = () => {
      // The runs root comes from the project config, as for a fresh intake.
      write(join(tmp, ".esp-skills", "config.json"), {
        runs: { root: runsRoot }
      });
    };
    const hold = (session) =>
      write(epicLockPath(runsRoot, "bakery"), {
        session_id: session,
        run_dir: "/other/run",
        taken_at: STARTED
      });

    test("a live session holding the epic exits 1 and names the run", () => {
      epicEnv();
      hold("orch-1");
      const sessions = [{ sessionId: "orch-1", status: "busy" }];
      const { output, exitCode } = check(fakeIo({ sessions }).io);
      assert.equal(exitCode, 1);
      assert.equal(output.held, true);
      assert.equal(output.epic, "bakery");
      assert.equal(output.session_id, "orch-1");
      assert.equal(output.run_dir, "/other/run");
      assert.equal(output.taken_at, STARTED);
      assert.equal(output.path, epicLockPath(runsRoot, "bakery"));
    });

    test("no lock is not held", () => {
      epicEnv();
      const { output, exitCode } = check(fakeIo().io);
      assert.equal(exitCode, 0);
      assert.equal(output.held, false);
      assert.equal(output.session_id, null);
      assert.equal(output.stale, undefined);
    });

    test("a lock whose session is gone is stale", () => {
      epicEnv();
      hold("orch-1");
      const { output, exitCode } = check(
        fakeIo({ sessions: [{ sessionId: "orch-1", state: "done" }] }).io
      );
      assert.equal(exitCode, 0);
      assert.equal(output.held, false);
      assert.equal(output.stale, true);
      assert.equal(output.session_id, "orch-1");
    });

    test("sessions that cannot be listed count as held", () => {
      epicEnv();
      hold("orch-1");
      const { output, exitCode } = check(fakeIo({ listError: "no claude" }).io);
      assert.equal(exitCode, 1);
      assert.equal(output.held, true);
      assert.match(output.reason, /cannot be listed.*no claude/);
    });

    test("the lock that a fresh start takes is the one it finds", () => {
      epicEnv();
      const slugged = { index, slug: "bakery", title: "Bakery" };
      setup({ units: [ship("01")], epic: slugged });
      take("orch-1", fakeIo().io);
      const sessions = [{ sessionId: "orch-1", status: "idle" }];
      const { output, exitCode } = check(fakeIo({ sessions }).io);
      assert.equal(exitCode, 1);
      assert.equal(output.run_dir, dir);
    });

    describe("with a {repo} root", () => {
      let shop;
      let linked;
      let user;
      let saved;
      const git = (...args) => {
        const r = spawnSync("git", args, { cwd: shop, encoding: "utf8" });
        assert.equal(r.status, 0, r.stderr);
      };
      beforeEach(() => {
        runsRoot = join(tmp, "all", "{repo}", "runs");
        shop = join(tmp, "shop");
        linked = join(tmp, "linked");
        mkdirSync(shop);
        git("init", "-q", "-b", "main");
        write(join(shop, "tasks", "2026-03-02_bakery", "index.md"), "# Bakery");
        write(join(shop, ".esp-skills", "config.json"), {
          runs: { root: runsRoot }
        });
        git("add", ".");
        const id = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
        git(...id, "commit", "-q", "-m", "start");
        git("worktree", "add", "-q", "-b", "linked", linked);
        // The old location is in the home directory: use a temporary one.
        user = join(tmp, "user");
        saved = [process.env.HOME, process.env.USERPROFILE];
        process.env.HOME = process.env.USERPROFILE = user;
      });
      afterEach(() => {
        ["HOME", "USERPROFILE"].forEach((key, i) => {
          if (saved[i] === undefined) delete process.env[key];
          else process.env[key] = saved[i];
        });
      });
      const indexIn = (base, folder = "2026-03-02_bakery") =>
        join(base, "tasks", folder, "index.md");
      const checkIn = (base, epicIndex, sessions = []) =>
        cmdLockEpic({ epic: epicIndex, "project-dir": base }, env, {
          io: fakeIo({ sessions }).io
        });
      const live = [{ sessionId: "orch-1", status: "busy" }];

      test("lock take and lock --epic give one path, from any checkout", () => {
        const expected = epicLockPath(
          join(tmp, "all", "shop", "runs"),
          "bakery"
        );
        // The last index is gone: the project directory gives the repository.
        for (const [takeIn, readIn, folder] of [
          [shop, linked],
          [linked, shop],
          [linked, shop, "gone/2026-03-02_bakery"]
        ]) {
          setup({
            units: [ship("01")],
            epic: { index: indexIn(takeIn, folder), slug: "bakery" }
          });
          updateState(dir, (s) => void (s.project_dir = takeIn), env);
          const { locks } = take("orch-1", fakeIo().io);
          assert.equal(locks[1].path, expected);
          const found = checkIn(readIn, indexIn(readIn, folder), live);
          assert.equal(found.exitCode, 1);
          assert.equal(found.output.path, expected);
          cmdLock(["release"], { "run-dir": dir, "session-id": "orch-1" }, env);
        }
      });

      test("a live lock in the old location still blocks a loop", () => {
        const old = epicLockPath(join(user, ".esp-skills", "runs"), "bakery");
        write(old, { session_id: "orch-1", run_dir: "/old/run" });
        const held = checkIn(shop, indexIn(shop), live);
        assert.equal(held.exitCode, 1);
        assert.equal(held.output.path, old);
        assert.equal(held.output.run_dir, "/old/run");
        const gone = checkIn(shop, indexIn(shop));
        assert.equal(gone.exitCode, 0);
        assert.equal(gone.output.stale, true);
      });

      test("lock take refuses an epic held in the old location", () => {
        const old = epicLockPath(join(user, ".esp-skills", "runs"), "bakery");
        const current = epicLockPath(
          join(tmp, "all", "shop", "runs"),
          "bakery"
        );
        setup({
          units: [ship("01")],
          epic: { index: indexIn(shop), slug: "bakery" }
        });
        // With no old lock, the old location is not even created.
        take("orch-2", fakeIo().io);
        assert.equal(existsSync(user), false);
        cmdLock(["release"], { "run-dir": dir, "session-id": "orch-2" }, env);

        write(old, { session_id: "orch-1", run_dir: "/old/run" });
        const before = readFileSync(old, "utf8");
        assert.throws(
          () => take("orch-2", fakeIo({ sessions: live }).io),
          (err) =>
            err.message.includes(`epic lock ${old} is held by`) &&
            /session orch-1 \(run \/old\/run\)/.test(err.message)
        );
        assert.throws(
          () => take("orch-2", fakeIo({ listError: "no claude" }).io),
          /cannot be listed.*no claude/
        );
        assert.equal(existsSync(runLockPath(dir)), false);
        assert.equal(existsSync(current), false);

        // Its own session, or a session that is gone, does not refuse it.
        take("orch-1", fakeIo({ sessions: live }).io);
        cmdLock(["release"], { "run-dir": dir, "session-id": "orch-1" }, env);
        take("orch-2", fakeIo().io);
        assert.equal(lockOf(current).session_id, "orch-2");
        assert.equal(readFileSync(old, "utf8"), before);
      });

      test("a literal root ignores the old location", () => {
        runsRoot = join(tmp, "runs");
        write(epicLockPath(join(user, ".esp-skills", "runs"), "bakery"), {
          session_id: "orch-1"
        });
        setup({ units: [ship("01")], epic });
        assert.equal(
          take("orch-2", fakeIo({ sessions: live }).io).locks.length,
          2
        );
      });
    });

    test("the CLI exits 1 through the fake session list", () => {
      epicEnv();
      hold("orch-1");
      const sessionsFile = join(tmp, "sessions.json");
      write(sessionsFile, [
        { id: "c1", sessionId: "orch-1", state: "working" }
      ]);
      write(join(tmp, "scenario.json"), { sessions: sessionsFile });
      const cliEnv = {
        ...env,
        ESP_CLAUDE_CMD: JSON.stringify([process.execPath, FAKE_CLAUDE]),
        ESP_FAKE_CLAUDE: join(tmp, "scenario.json")
      };
      const result = run(
        ["lock", "--epic", index, "--project-dir", tmp],
        cliEnv
      );
      assert.equal(result.exitCode, 1);
      assert.equal(result.output.held, true);
    });

    test("it needs an index", () => {
      assert.throws(() => cmdLockEpic({}, env), /needs an index/);
    });
  });

  test("take and release need --session-id", () => {
    setup({ units: [ship("01")] });
    assert.throws(
      () => cmdLock(["take"], { "run-dir": dir }, env),
      /--session-id/
    );
    assert.throws(
      () => cmdLock(["grab"], { "run-dir": dir }, env),
      /lock needs a command/
    );
  });
});

describe("cli", () => {
  test("resume reads the sessions from claude and the pull requests from gh", () => {
    setup({
      units: [ship("01"), ship("02")],
      entries: { "01": running("01"), "02": running("02") }
    });
    const sessionsFile = join(tmp, "sessions.json");
    write(sessionsFile, [alive("01")]);
    write(join(tmp, "scenario.json"), { sessions: sessionsFile });
    write(
      join(tmp, "gh.mjs"),
      `process.stderr.write("no pull requests found for branch");\nprocess.exit(1);\n`
    );
    const cliEnv = {
      ...env,
      ESP_CLAUDE_CMD: JSON.stringify([process.execPath, FAKE_CLAUDE]),
      ESP_FAKE_CLAUDE: join(tmp, "scenario.json"),
      ESP_GH_CMD: JSON.stringify([process.execPath, join(tmp, "gh.mjs")])
    };
    const out = run(
      ["resume", "--run-dir", dir, "--session-id", "orch-1"],
      cliEnv
    ).output;
    assert.deepEqual(out.kept, [{ unit: "01", state: "working" }]);
    assert.deepEqual(
      out.restart.map((r) => [r.unit, r.how]),
      [["02", "start"]]
    );
    const shown = run(["lock", "show", "--run-dir", dir], cliEnv).output;
    assert.equal(shown.locks[0].held.session_id, "orch-1");
  });
});
