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
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { CASES } from "../lib/orchestrate/recover.mjs";
import {
  newUnitEntry,
  readGraph,
  readState,
  updateState,
  writeGraph,
  writeNewState
} from "../lib/orchestrate/state.mjs";
import { run } from "../orchestrate.mjs";

const FAKE_CLAUDE = join(import.meta.dirname, "helpers", "fake-claude.mjs");
const START = "2026-03-02T08:00:00.000Z";
const BEFORE = "2026-03-02T07:00:00.000Z";
const AT = "2026-03-02T09:00:00.000Z";
const LATER = "2026-03-02T11:00:00.000Z";
const PR = "https://github.com/o/shop/pull/7";

let dir;
let env;

const write = (path, data) => {
  mkdirSync(join(path, ".."), { recursive: true });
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
  brief: `Bake ${id}`,
  settings: { branch: `bake/${id}`, merge: "auto" },
  ...extra
});

/** A run where 01 runs, 02 waits for 01 and 03 is independent. */
function setup({ units, statuses = { "01": "running" }, ...orchestrate } = {}) {
  const snapshot = join(dir, "config.snapshot.json");
  write(snapshot, { orchestrate });
  const list = units ?? [
    ship("01"),
    ship("02", { depends_on: ["01"] }),
    ship("03")
  ];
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
      list.map((u) => [
        u.id,
        { ...newUnitEntry(), status: statuses[u.id] ?? "pending" }
      ])
    ),
    waits: {},
    config_snapshot: snapshot
  });
  writeGraph(dir, { units: list });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "esp-recover-"));
  write(join(dir, "run.json"), {
    id: "bakery",
    type: "skill",
    status: "running",
    started_at: START
  });
  // Answers `gh pr view` from pull.json, and records each call.
  write(
    join(dir, "gh.mjs"),
    `import { appendFileSync, existsSync, readFileSync } from "node:fs";
appendFileSync(${JSON.stringify(join(dir, "calls"))}, process.argv.slice(2).join(" ") + "\\n");
const file = ${JSON.stringify(join(dir, "pull.json"))};
if (!existsSync(file)) {
  process.stderr.write("no pull requests found for branch");
  process.exit(1);
}
process.stdout.write(readFileSync(file, "utf8"));
`
  );
  env = {
    ESP_RUNS_NOW: AT,
    ESP_GH_CMD: JSON.stringify([process.execPath, join(dir, "gh.mjs")])
  };
  setup();
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const cli = (...args) => run([...args, "--run-dir", dir], env).output;
const record = (id, ...args) => cli("record", "--unit", id, ...args);
const entry = (id) => readState(dir).units[id];
const report = (id, data) =>
  write(join(dir, "reports", `${id}.json`), { unit: id, at: AT, ...data });
const github = (state, extra = {}) =>
  write(join(dir, "pull.json"), {
    url: PR,
    state,
    headRefName: "bake/01",
    mergeCommit: state === "MERGED" ? { oid: "abc1234" } : null,
    ...extra
  });
const calls = () =>
  existsSync(join(dir, "calls"))
    ? readFileSync(join(dir, "calls"), "utf8").trim().split("\n")
    : [];
/** The esp-ship run of a unit. */
const shipRun = (id, data = {}, milestones) => {
  const path = join(dir, "units", id);
  write(join(path, "ship.json"), {
    created_at: START,
    branch: `bake/${id}`,
    phases: ["build", "merge"],
    phase_status: { build: "started", merge: "pending" },
    steps: [],
    stop: null,
    halt: null,
    ...data
  });
  if (milestones) write(join(path, "state.json"), { milestones });
};
const halt = (key, reason) => ({ halt: { key, reason, at: AT } });
const stop = (status, reason) => ({ stop: { status, reason, at: AT } });
const decisions = () =>
  readFileSync(join(dir, "decisions.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
/** Run a unit again, as the launcher does. */
const restart = (id) =>
  updateState(dir, (s) => {
    s.units[id].status = "running";
  });
const schedule = () => cli("schedule");
const starts = () => schedule().start.map((u) => u.id);

describe("each row of the recovery table", () => {
  // [name, what the child left, --case, case, action, status, counts]
  const doneSince = { M1: { status: "done", ended_at: AT } };
  const rows = [
    [
      "context budget of the child",
      () => report("01", { status: "paused", summary: "Context is full" }),
      null,
      ["paused", "resume", "pending", 0]
    ],
    [
      "time budget with a task finished since the last start",
      () =>
        shipRun("01", halt("budget", "wall time 95 min over 90"), doneSince),
      null,
      ["time-budget", "resume", "pending", 1]
    ],
    [
      "time budget with nothing finished since the last start",
      () =>
        shipRun("01", halt("budget", "wall time 95 min over 90"), {
          M1: { status: "done", ended_at: BEFORE }
        }),
      null,
      ["time-budget", "investigate", "failed", 1]
    ],
    [
      "rebase conflict",
      () =>
        shipRun(
          "01",
          stop("awaiting-human", "base sync: rebase conflict: src/menu.json")
        ),
      null,
      ["conflict", "fix", "failed", 1]
    ],
    [
      "merge conflict",
      () =>
        report("01", {
          status: "failed",
          summary: "The merge has conflicts in src/menu.json"
        }),
      null,
      ["conflict", "fix", "failed", 1]
    ],
    [
      "verification attempts used up",
      () =>
        shipRun("01", halt("gates-exhausted", "M2: the oven test still fails")),
      null,
      ["verification", "investigate", "failed", 1]
    ],
    [
      "CI fails on a test the branch did not touch",
      () =>
        report("01", {
          status: "failed",
          summary: "CI fails on the till test, which this branch never touched"
        }),
      null,
      ["ci", "investigate", "failed", 1]
    ],
    [
      "criterion that cannot be met",
      () =>
        report("01", {
          status: "needs-decision",
          summary: "The bread cannot cool in two minutes as the plan asks"
        }),
      null,
      ["decision", "decide", "awaiting-human", 1]
    ],
    [
      "child died",
      () => shipRun("01"),
      "died",
      ["died", "resume", "pending", 1]
    ],
    [
      "child went quiet",
      () => shipRun("01"),
      "quiet",
      ["quiet", "resume", "pending", 1]
    ],
    [
      "permission prompt",
      () => shipRun("01"),
      "permission",
      ["permission", "ask-owner", "running", 0]
    ],
    [
      "usage limit",
      () => shipRun("01"),
      "usage-limit",
      ["usage-limit", "wait", "pending", 0]
    ],
    ...[
      "GitHub billing stopped every job",
      "The login of the registry has expired",
      "The deploy needs a secret that is not set"
    ].map((summary) => [
      `critical stop: ${summary}`,
      () => report("01", { status: "awaiting-human", summary }),
      null,
      ["critical", "critical-stop", "awaiting-human", 0]
    ]),
    ...[
      "Auto mode denied the merge of #7",
      `The auto mode permission check denied the merge of ${PR}; the owner has to approve it`,
      "PR 7 is ready, but auto mode blocked the merge"
    ].map((summary) => [
      `refused merge: ${summary}`,
      () => report("01", { status: "awaiting-human", summary, pr: PR }),
      null,
      ["merge-denied", "ask-owner", "awaiting-human", 0]
    ]),
    [
      "CI held for an approval",
      () =>
        report("01", {
          status: "awaiting-human",
          summary: "CI is waiting for an approval: approve the held run"
        }),
      null,
      ["ci-held", "critical-stop", "awaiting-human", 0]
    ]
  ];

  for (const [name, left, given, [named, action, status, counted]] of rows)
    test(`${name}: ${action}`, () => {
      left();
      const out = record("01", ...(given ? ["--case", given] : []));
      assert.equal(out.case, named);
      assert.equal(out.response.action, action);
      assert.ok(out.response.note);
      assert.equal(out.status, status);
      assert.equal(out.recoveries, counted);
      assert.deepEqual(out.dependents, ["02"]);
      assert.equal(entry("01").status, status);
      assert.equal(entry("01").recoveries, counted);
      const [logged] = decisions();
      assert.equal(logged.decision, `Unit 01 (${named}): ${action}`);
      // The unit itself runs again only when nothing has to happen first.
      assert.equal(starts().includes("01"), action === "resume");
    });

  test("a refused merge names the ways of the owner, then lands once merged", () => {
    report("01", {
      status: "awaiting-human",
      summary: "Auto mode denied the merge",
      pr: PR
    });
    const { owner } = record("01").response;
    assert.equal(owner.pr, PR);
    assert.equal(owner.session.type, `Merge ${PR} now, without a human review`);
    assert.match(owner.rule, /unit retry 01/);
    const text = cli("brief");
    assert.match(text, /in the session of child open 01 or on GitHub/);
    github("MERGED");
    assert.equal(record("01").status, "merged");
  });

  test("any other failure is investigated", () => {
    report("01", { status: "failed", summary: "The dough never rose" });
    const out = record("01");
    assert.equal(out.case, "failure");
    assert.equal(out.response.action, "investigate");
  });

  test("--case corrects the case the wording gives", () => {
    report("01", { status: "failed", summary: "CI fails on the till test" });
    assert.equal(record("01", "--case", "conflict").case, "conflict");
  });

  test("a halt gives the importance of its decision", () => {
    for (const [key, importance] of [
      ["scope-change", "scope"],
      ["destructive-action", "irreversible"],
      ["critical-security", "critical-security"]
    ]) {
      setup();
      shipRun("01", halt(key, "Rename the public menu"));
      const { case: named, response } = record("01");
      assert.equal(named, "decision");
      assert.equal(response.importance, importance);
    }
  });

  test("a finished step or progress line also counts as a finished task", () => {
    const over = halt("budget", "wall time 95 min over 90");
    shipRun("01", over, { M1: { progress: [{ at: AT, text: "T1 done" }] } });
    assert.equal(record("01").response.action, "resume");
    setup();
    const steps = [{ name: "fix-review-wait", status: "done", at: AT }];
    shipRun("01", { ...over, steps });
    rmSync(join(dir, "units", "01", "state.json"));
    assert.equal(record("01").response.action, "investigate");
  });

  test("the last start is the last resume of the run", () => {
    shipRun(
      "01",
      { ...halt("budget", "wall time"), budget_started_at: LATER },
      { M1: { status: "done", ended_at: AT } }
    );
    assert.equal(record("01").response.action, "investigate");
  });

  test("a dead child continues from its run, its pull request or the start", () => {
    const how = () => record("01", "--case", "died").response.resume.how;
    assert.equal(how(), "start");
    setup();
    github("OPEN");
    assert.equal(how(), "adopt");
    assert.equal(entry("01").pr, PR);
    setup();
    github("CLOSED");
    assert.equal(how(), "start");
    setup();
    shipRun("01");
    assert.equal(how(), "resume");
  });
});

describe("a child that finished", () => {
  test("a merged report counts once GitHub confirms it", () => {
    report("01", { status: "merged", pr: PR });
    github("MERGED");
    const out = record("01");
    assert.equal(out.status, "merged");
    assert.equal(out.response.action, "none");
    assert.equal(entry("01").merge_commit, "abc1234");
    assert.match(calls()[0], /^pr view https:.*\/pull\/7 --repo o\/shop /);
    assert.deepEqual(starts(), ["02", "03"]);
  });

  test("a merged report with an open pull request is refused", () => {
    github("OPEN");
    for (const status of ["merged", "done"]) {
      report("01", { status, pr: PR });
      assert.throws(() => record("01"), /pull\/7 is OPEN: nothing is recorded/);
      assert.equal(entry("01").status, "running");
    }
    assert.equal(existsSync(join(dir, "decisions.jsonl")), false);
    const out = record("01", "--case", "died");
    assert.equal(out.status, "pending");
  });

  test("a merged report without its own pull request is refused", () => {
    report("01", { status: "merged" });
    assert.throws(() => record("01"), /it has no pull request/);
    github("MERGED", { headRefName: "bake/03" });
    report("01", { status: "merged", pr: PR });
    assert.throws(() => record("01"), /comes from bake\/03, not from bake\/01/);
    report("01", {
      status: "merged",
      pr: "https://github.com/o/cellar/pull/7"
    });
    assert.throws(() => record("01"), /not a pull request of o\/shop/);
    assert.equal(entry("01").status, "running");
  });

  test("a child that died after the merge has landed", () => {
    shipRun("01");
    github("MERGED");
    assert.equal(record("01", "--case", "died").status, "merged");
  });

  test("without a report, the ended esp-ship run is read", () => {
    shipRun("01", {
      pr: PR,
      phase_status: { build: "done", merge: "done" }
    });
    github("MERGED");
    assert.equal(record("01").status, "merged");
  });

  test("a unit that is not merged by its policy is done", () => {
    const settings = { branch: "bake/01", merge: "none" };
    setup({ units: [ship("01", { settings })] });
    report("01", { status: "done", pr: PR });
    assert.equal(record("01").status, "done");
    assert.deepEqual(calls(), []);
  });

  test("an investigation needs its result", () => {
    setup({
      units: [ship("01", { kind: "investigate", repo: null, settings: {} })]
    });
    report("01", { status: "done" });
    assert.throws(() => record("01"), /result\.md does not exist/);
    write(join(dir, "units", "01", "result.md"), "The oven is cold");
    const out = record("01");
    assert.equal(out.status, "done");
    assert.equal(entry("01").result, join(dir, "units", "01", "result.md"));
  });
});

describe("an await-pr unit", () => {
  const found = () => {
    setup({ units: [ship("01", { kind: "await-pr", settings: {} })] });
    updateState(dir, (s) => {
      s.units["01"].pr = PR;
    });
  };

  test("that found its pull request lands once GitHub confirms the merge", () => {
    found();
    report("01", { status: "merged" });
    github("OPEN");
    assert.throws(() => record("01"), /pull\/7 is OPEN/);
    github("MERGED");
    const out = record("01");
    assert.equal(out.status, "merged");
    assert.equal(entry("01").pr, PR);
  });

  test("that found its pull request recovers from a dead child", () => {
    found();
    github("OPEN");
    const out = record("01", "--case", "died");
    assert.equal(out.recoveries, 1);
    assert.equal(out.response.resume.how, "adopt");
    assert.equal(out.response.resume.pr, PR);
    assert.deepEqual(starts(), ["01"]);
  });

  test("that still waits has no child to record", () => {
    setup({
      units: [ship("01", { kind: "await-pr", settings: {} })],
      statuses: { "01": "waiting" }
    });
    assert.throws(
      () => record("01", "--case", "died"),
      /record its wait with "wait record 01"/
    );
  });

  test("waits, then keeps the pull request it found for its child", () => {
    const match = { head: "bot/version" };
    setup({
      units: [ship("01", { kind: "await-pr", settings: {}, match })],
      statuses: { "01": "pending" }
    });
    const startOf = () => schedule().start.map((u) => [u.id, u.wait === true]);
    assert.deepEqual(startOf(), [["01", true]]);
    const started = cli("wait", "start", "01");
    assert.equal(started.status, "waiting");
    assert.deepEqual(started.args, [
      ...["pr", "--repo", "o/shop", "--head", "bot/version"],
      ...["--state", join(dir, "waits", "01.json"), "--run-dir", dir]
    ]);
    assert.throws(() => cli("wait", "start", "01"), /already waiting/);
    const result = { status: "done", outputs: { kind: "pr", pr: { url: PR } } };
    const out = cli("wait", "record", "01", "--result", JSON.stringify(result));
    assert.equal(out.status, "pending");
    assert.equal(out.next, "child start 01");
    assert.equal(entry("01").pr, PR);
    assert.deepEqual(startOf(), [["01", false]]);
    assert.throws(() => cli("wait", "start", "01"), /child start 01/);
  });
});

describe("a release unit", () => {
  const LIB = { repo: "acme/kitchen-lib", repo_dir: "/kitchen-lib" };
  const setupRelease = () => {
    setup({
      units: [
        ship("01", LIB),
        ship("01-release", {
          ...LIB,
          kind: "release",
          depends_on: ["01"],
          release: {
            branch: "changeset-release/main",
            workflow: "release.yml",
            checks: "required"
          },
          settings: { merge: "auto", checks: "required" }
        }),
        ship("02", { depends_on: ["01", "01-release"] })
      ],
      statuses: { "01": "merged", "01-release": "pending", "02": "pending" }
    });
    updateState(dir, (s) => {
      s.units["01"].merge_commit = "aaa1111";
    });
  };
  const option = (args, name) => args[args.indexOf(name) + 1];
  const version = {
    number: 34,
    url: "https://github.com/acme/kitchen-lib/pull/34",
    merge_commit: "bbb2222"
  };

  test("waits for the merge commits of its milestones, then keeps what was published", () => {
    setupRelease();
    const started = cli("wait", "start", "01-release");
    assert.match(started.command, /release\.mjs/);
    assert.equal(option(started.args, "--commits"), "aaa1111");
    assert.equal(option(started.args, "--workflow"), "release.yml");
    assert.ok(!started.args.includes("--after"));
    const packages = [{ name: "@acme/kitchen", version: "1.2.0" }];
    const result = { status: "done", outputs: { pr: version, packages } };
    cli("wait", "record", "01-release", "--result", JSON.stringify(result));
    assert.equal(entry("01-release").status, "done");
    assert.equal(entry("01-release").merge_commit, "bbb2222");
    assert.deepEqual(entry("01-release").packages, packages);
    assert.deepEqual(
      schedule().start.map((u) => u.id),
      ["02"]
    );
  });

  test("that failed starts again after its fix, and waits for that commit too", () => {
    setupRelease();
    cli("wait", "start", "01-release");
    const failed = { status: "failed", summary: "no changeset" };
    cli("wait", "record", "01-release", "--result", JSON.stringify(failed));
    assert.equal(entry("02").status, "blocked");
    cli(
      ...["unit", "add", "changeset", "--kind", "fix"],
      ...["--repo", LIB.repo, "--blocks", "01-release"],
      ...["--files", ".changeset/oven.md", "--brief", "Add the changeset"]
    );
    updateState(dir, (s) => {
      Object.assign(s.units.changeset, {
        status: "merged",
        merge_commit: "ccc3333"
      });
    });
    const again = cli("wait", "start", "01-release");
    assert.equal(option(again.args, "--commits"), "aaa1111");
    assert.equal(option(again.args, "--after"), "ccc3333");
  });
});

describe("a check unit", () => {
  test("waits for its command; a failed wait stops it and blocks its dependents", () => {
    const check = { kind: "check", command: "true", settings: {} };
    setup({
      units: [ship("c", check), ship("02", { depends_on: ["c"] })],
      statuses: { c: "pending" }
    });
    assert.deepEqual(
      schedule().start.map((u) => [u.id, u.wait]),
      [["c", true]]
    );
    assert.throws(() => cli("wait", "record", "c", "--result", "{}"), /status/);
    cli("wait", "start", "c");
    const failed = { status: "failed", summary: "timed out" };
    const out = cli("wait", "record", "c", "--result", JSON.stringify(failed));
    assert.equal(out.status, "failed");
    assert.deepEqual(out.blocked, ["02"]);
    assert.equal(entry("02").status, "blocked");
  });
});

describe("housekeeping after a merge", () => {
  let repo;
  const gitIn = (cwd, ...args) => {
    const r = spawnSync(
      "git",
      ["-c", "user.email=t@example.com", "-c", "user.name=T", ...args],
      { cwd, encoding: "utf8" }
    );
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const branches = () =>
    gitIn(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads")
      .split(/\r?\n/)
      .filter(Boolean);

  /** A checkout of o/shop whose bake/01 branch merged on GitHub. */
  const merged = (settings = {}) => {
    const origin = join(dir, "origin.git");
    repo = join(dir, "shop");
    mkdirSync(repo);
    gitIn(dir, "init", "-q", "--bare", "-b", "main", origin);
    gitIn(repo, "init", "-q", "-b", "main");
    write(join(repo, "a.txt"), "a\n");
    gitIn(repo, "add", "a.txt");
    gitIn(repo, "commit", "-qm", "init");
    gitIn(repo, "remote", "add", "origin", origin);
    gitIn(repo, "push", "-q", "-u", "origin", "main");
    gitIn(repo, "switch", "-q", "-c", "bake/01");
    write(join(repo, "b.txt"), "b\n");
    gitIn(repo, "add", "b.txt");
    gitIn(repo, "commit", "-qm", "bake");
    const tip = gitIn(repo, "rev-parse", "HEAD");
    gitIn(repo, "switch", "-q", "main");
    setup({ units: [ship("01", { repo_dir: repo })], ...settings });
    shipRun("01", { base: "main", pr: PR });
    report("01", { status: "merged", pr: PR });
    github("MERGED", { headRefOid: tip });
  };

  test("record runs it in the same call: base synced, merged branch deleted", () => {
    merged();
    const out = record("01");
    assert.equal(out.status, "merged");
    assert.equal(out.housekeeping.status, "done");
    assert.deepEqual(branches(), ["main"]);
    const saved = JSON.parse(
      readFileSync(join(dir, "housekeep", "01.json"), "utf8")
    );
    assert.equal(saved.status, "done");
    assert.equal(entry("01").housekept, true);
    assert.equal(entry("01").housekeeping.status, "done");
  });

  test("the run of the unit becomes merged", () => {
    merged();
    const path = join(dir, "units", "01", "run.json");
    write(path, {
      id: "01",
      type: "skill",
      status: "awaiting-human",
      started_at: START
    });
    record("01");
    const saved = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(saved.status, "merged");
    assert.equal(saved.pr, PR);
  });

  test("the worktree waits for a child that still works", () => {
    merged();
    const claude = (status) => {
      write(join(dir, "sessions.json"), [
        { id: "bg1", sessionId: "s-1", status }
      ]);
      write(join(dir, "scenario.json"), {
        sessions: join(dir, "sessions.json")
      });
    };
    env.ESP_CLAUDE_CMD = JSON.stringify([process.execPath, FAKE_CLAUDE]);
    env.ESP_FAKE_CLAUDE = join(dir, "scenario.json");
    updateState(dir, (s) => {
      s.units["01"].child = {
        launcher: "background",
        id: "bg1",
        session_id: "s-1",
        attempt: 1
      };
    });
    rmSync(join(dir, "reports", "01.json"));
    claude("working");
    const out = record("01", "--case", "died");
    assert.equal(out.status, "merged");
    assert.equal(out.housekeeping.status, "deferred");
    assert.ok(branches().includes("bake/01"));
    assert.equal(entry("01").housekept, false);
    // Its report ends the wait, whatever the session still shows.
    report("01", { status: "merged", pr: PR, attempt: 1 });
    assert.equal(record("01").housekeeping.status, "done");
    assert.deepEqual(branches(), ["main"]);
    assert.equal(entry("01").housekept, true);
  });

  test("a dirty checkout keeps its changes and is named in the outcome", () => {
    merged();
    write(join(repo, "a.txt"), "changed\n");
    const out = record("01");
    assert.equal(out.housekeeping.status, "partial");
    assert.ok(!branches().includes("bake/01"));
    assert.equal(readFileSync(join(repo, "a.txt"), "utf8"), "changed\n");
    assert.deepEqual(
      cli("outcome").dirty.map((d) => [d.unit, d.repo_dir]),
      [["01", repo]]
    );
  });

  test("a run without housekeeping, or a failure, never stops the landing", () => {
    merged();
    updateState(dir, (s) => {
      s.settings.housekeeping = false;
    });
    const off = record("01");
    assert.equal(off.status, "merged");
    assert.equal(off.housekeeping, undefined);
    assert.ok(branches().includes("bake/01"));
    setup();
    report("01", { status: "merged", pr: PR });
    github("MERGED");
    shipRun("01", { base: "main" });
    const failed = record("01");
    assert.equal(failed.status, "merged");
    assert.equal(failed.housekeeping.status, "failed");
    assert.deepEqual(
      cli("outcome").housekeeping_issues.map((h) => [h.unit, h.status]),
      [["01", "failed"]]
    );
  });
});

describe("what record refuses", () => {
  test("a child that may still be working", () => {
    assert.throws(() => record("01"), /Nothing to record for unit 01/);
    shipRun("01");
    assert.throws(() => record("01"), /Nothing to record for unit 01/);
  });

  test("a report or a stop that was already recorded", () => {
    report("01", { status: "paused" });
    shipRun("01", stop("paused", "Context is full"));
    record("01");
    assert.throws(
      () => record("01"),
      /only a running unit, or one whose pull request was merged/
    );
    restart("01");
    assert.throws(() => record("01"), /Nothing to record for unit 01/);
    report("01", { status: "failed", at: LATER, summary: "It burned" });
    assert.equal(record("01").case, "failure");
  });

  test("bad options and units", () => {
    assert.throws(() => record("09"), /Unknown unit 09/);
    assert.throws(() => record("02"), /Unit 02 is pending/);
    assert.throws(() => cli("record"), /record needs --unit/);
    assert.throws(
      () => record("01", "--case", "tired"),
      (err) => err.exitCode === 2 && err.message.includes(CASES.join(", "))
    );
    assert.throws(
      () => record("01", "--case", "usage-limit", "--until", "noon"),
      /--until is not a date/
    );
    assert.throws(
      () => record("01", "--case", "died", "--until", LATER),
      /--until goes with/
    );
    report("01", { status: "tired" });
    assert.throws(() => record("01"), /status must be one of merged/);
  });
});

describe("usage limits", () => {
  const limited = (id, ...args) =>
    record(id, "--case", "usage-limit", ...args).response.until;

  test("nothing starts before the reset, then the unit resumes", () => {
    assert.equal(limited("01", "--until", LATER), LATER);
    assert.deepEqual(readState(dir).usage_limit, { until: LATER });
    const held = schedule();
    assert.deepEqual(held.start, []);
    assert.deepEqual(
      held.held.map((u) => [u.id, u.reason]),
      [
        ["01", "usage-limit"],
        ["03", "usage-limit"]
      ]
    );
    env.ESP_RUNS_NOW = LATER;
    const { start } = schedule();
    assert.deepEqual(
      start.map((u) => [u.id, u.resume]),
      [
        ["01", true],
        ["03", undefined]
      ]
    );
    assert.equal(entry("01").recoveries, 0);
  });

  test("an unknown reset holds until it is given", () => {
    assert.equal(limited("01"), null);
    assert.deepEqual(starts(), []);
    assert.equal(limited("01", "--until", BEFORE), BEFORE);
    assert.deepEqual(starts(), ["01", "03"]);
  });

  test("the latest reset of several units wins", () => {
    setup({ statuses: { "01": "running", "03": "running" } });
    limited("01", "--until", LATER);
    assert.equal(limited("03"), LATER);
    restart("03");
    assert.equal(limited("03", "--until", AT), LATER);
  });
});

describe("the limit on recoveries", () => {
  const die = () => {
    restart("01");
    return record("01", "--case", "died");
  };

  test("past it, one last attempt, then the owner is asked", () => {
    assert.equal(die().recoveries, 1);
    const second = die();
    assert.equal(second.recoveries, 2);
    assert.equal(second.last_attempt, false);
    const last = die();
    assert.equal(last.case, "died");
    assert.equal(last.last_attempt, true);
    assert.equal(last.status, "pending");
    assert.match(last.response.note, /Last attempt/);
    assert.equal(entry("01").last_attempt, true);
    const out = die();
    assert.equal(out.case, "repeated-failure");
    assert.equal(out.last_case, "died");
    assert.equal(out.response.action, "decide");
    assert.equal(out.response.importance, "repeated-failure");
    assert.equal(out.status, "awaiting-human");
    assert.equal(out.recoveries, 3);
    assert.equal(out.last_attempt, false);
    assert.equal(decisions().at(-1).risk, "high");
  });

  test("the count starts again when the unit advances", () => {
    const at = (n) =>
      shipRun(
        "01",
        {},
        Object.fromEntries(
          Array.from({ length: n }, (_, i) => [`M${i + 1}`, { status: "done" }])
        )
      );
    at(1);
    die();
    assert.equal(die().recoveries, 2);
    at(2);
    assert.equal(die().recoveries, 1);
    assert.equal(die().recoveries, 2);
    // Opening the pull request is progress too, once.
    github("OPEN");
    shipRun(
      "01",
      { pr: PR },
      { M1: { status: "done" }, M2: { status: "done" } }
    );
    assert.equal(die().recoveries, 1);
    assert.equal(die().recoveries, 2);
  });

  test("a fix added for a last attempt is part of it", () => {
    for (let i = 0; i < 3; i++) die();
    report("01", { status: "failed", summary: "rebase conflict in a menu" });
    updateState(dir, (s) => {
      s.units["01"].status = "failed";
    });
    cli(
      ...["unit", "add", "f1", "--kind", "fix"],
      ...["--brief", "Mend the oven", "--blocks", "01"]
    );
    assert.equal(entry("f1").last_attempt, true);
  });

  test("with nobody to ask, the unit is stuck and the others continue", () => {
    for (const settings of [{ autonomy: "full-auto" }, { ask_on: ["scope"] }]) {
      setup({ max_recoveries: 0, ...settings });
      const out = die();
      assert.equal(out.case, "repeated-failure");
      assert.equal(out.status, "stuck");
      const plan = schedule();
      assert.deepEqual(
        plan.stopped.map((u) => [u.id, u.status]),
        [["01", "stuck"]]
      );
      assert.deepEqual(plan.waiting, [{ id: "02", needs: ["01"] }]);
      assert.deepEqual(
        plan.start.map((u) => u.id),
        ["03"]
      );
      assert.equal(cli("pool").max_parallel, 3);
    }
  });

  test("a pause or a usage limit never reaches it", () => {
    setup({ max_recoveries: 0 });
    report("01", { status: "paused" });
    assert.equal(record("01").case, "paused");
    restart("01");
    assert.equal(record("01", "--case", "usage-limit").case, "usage-limit");
  });

  test("each unit has its own count", () => {
    setup({
      max_recoveries: 1,
      statuses: { "01": "running", "03": "running" }
    });
    record("01", "--case", "died");
    assert.equal(record("03", "--case", "died").case, "died");
  });

  test("only the owner sends a repeated failure again", () => {
    setup({ max_recoveries: 0 });
    die();
    assert.throws(() => cli("unit", "retry", "01"), /--by owner/);
    cli(
      ...["unit", "add", "f1", "--kind", "fix"],
      ...["--brief", "Mend the oven", "--blocks", "01"]
    );
    assert.equal(entry("01").status, "awaiting-human");
    cli("unit", "retry", "01", "--by", "owner");
    assert.equal(entry("01").status, "pending");
    assert.equal(entry("01").recoveries, 0);
  });
});

describe("a merge that did not happen", () => {
  const blocked = (outcome, conditions = {}, extra = {}) =>
    shipRun("01", {
      pr: PR,
      steps: [
        {
          name: "merge",
          at: START,
          status: "awaiting-human",
          summary: "Did not merge",
          outputs: { outcome, conditions }
        },
        ...(extra.steps ?? [])
      ],
      ...stop("awaiting-human", "merge blocked: session limit test fails")
    });
  test("a failing check gets one fresh worker, then the owner", () => {
    github("OPEN");
    blocked("blocked", { checks: "fail" });
    const first = record("01");
    assert.equal(first.case, "pr-blocked");
    assert.equal(first.response.action, "resume");
    assert.equal(first.last_attempt, true);
    assert.equal(first.status, "pending");
    // The attempts of the pull request have their own count.
    assert.equal(first.recoveries, 0);
    restart("01");
    updateState(dir, (s) => {
      s.units["01"].recovery.at = START;
      s.units["01"].started_at = START;
    });
    const second = record("01", "--case", "pr-blocked");
    assert.equal(second.case, "repeated-failure");
    assert.equal(second.last_case, "pr-blocked");
    assert.equal(second.status, "awaiting-human");
  });

  for (const [name, outcome, conditions, expected, action] of [
    ["open threads", "blocked", { threads: "fail" }, "pr-blocked", "resume"],
    [
      "requested changes",
      "blocked",
      { "changes-requested": "fail" },
      "pr-blocked",
      "resume"
    ],
    ["a conflict", "conflict", {}, "conflict", "fix"],
    ["pending checks", "pending", {}, "merge-wait", "resume"],
    ["a base that moved", "behind", {}, "merge-wait", "resume"],
    ["a required approval", "protected", {}, "decision", "decide"],
    [
      "a draft",
      "blocked",
      { draft: "fail", checks: "fail" },
      "decision",
      "decide"
    ]
  ])
    test(`${name}: ${expected}`, () => {
      github("OPEN");
      blocked(outcome, conditions);
      const out = record("01");
      assert.equal(out.case, expected);
      assert.equal(out.response.action, action);
      if (expected === "decision")
        assert.equal(out.response.importance, "owner-only");
    });

  test("a step after the merge names the case instead", () => {
    github("OPEN");
    blocked(
      "blocked",
      { checks: "fail" },
      { steps: [{ name: "fix-review", at: AT, status: "failed", outputs: {} }] }
    );
    assert.notEqual(record("01").case, "pr-blocked");
  });
});

describe("a pull request the owner merged", () => {
  const block = () => {
    shipRun("01", { pr: PR, ...stop("failed", "rebase conflict in a menu") });
    record("01");
    cli(
      ...["unit", "add", "f1", "--kind", "fix", "--branch", "bake/01"],
      ...["--brief", "Mend it", "--blocks", "01"]
    );
  };

  test("its unit lands, and the fix nobody else needs is dropped", () => {
    github("OPEN");
    block();
    assert.throws(() => record("01"), /only a running unit/);
    github("MERGED");
    const out = record("01");
    assert.equal(out.status, "merged");
    assert.deepEqual(out.dropped, ["f1"]);
    assert.equal(entry("01").status, "merged");
    assert.equal(entry("f1").status, "done");
    assert.ok(starts().includes("02"));
  });

  test("a fix that already started is kept", () => {
    github("OPEN");
    block();
    updateState(dir, (s) => {
      Object.assign(s.units.f1, { status: "running", started_at: AT });
    });
    github("MERGED");
    assert.deepEqual(record("01").dropped, []);
    assert.equal(entry("f1").status, "running");
  });
});

describe("unit add and unit retry", () => {
  const add = (id, kind, ...args) =>
    cli("unit", "add", id, "--kind", kind, "--brief", "Mend it", ...args);

  test("a conflict is fixed, then the unit resumes", () => {
    report("01", { status: "failed", summary: "rebase conflict in a menu" });
    record("01");
    assert.deepEqual(starts(), ["03"]);
    const out = add("f1", "fix", "--blocks", "01", "--branch", "bake/01");
    assert.deepEqual(out.files, ["src/01.js"]);
    assert.deepEqual(out.resumed_after, ["01"]);
    const fix = readGraph(dir).units.at(-1);
    assert.equal(fix.repo, "o/shop");
    assert.equal(fix.repo_dir, "/shop");
    assert.equal(fix.settings.branch, "bake/01");
    assert.deepEqual(starts(), ["f1", "03"]);
    assert.deepEqual(schedule().waiting[0], { id: "01", needs: ["f1"] });
    restart("f1");
    report("f1", { status: "done" });
    assert.equal(record("f1").status, "done");
    const [first] = schedule().start;
    assert.equal(first.id, "01");
    assert.equal(first.resume, true);
  });

  test("a dead fix never adopts the pull request of the branch it works on", () => {
    report("01", { status: "failed", summary: "rebase conflict in a menu" });
    record("01");
    add("f1", "fix", "--blocks", "01", "--branch", "bake/01");
    github("OPEN");
    restart("f1");
    let { resume } = record("f1", "--case", "died").response;
    assert.equal(resume.how, "start");
    assert.equal(resume.pr, null);
    assert.equal(entry("f1").pr, null);
    shipRun("f1", { branch: "bake/01", pr: PR });
    restart("f1");
    ({ resume } = record("f1", "--case", "died").response);
    assert.equal(resume.how, "resume");
    assert.equal(resume.pr, null);
  });

  const noBranch = { settings: { branch: null, merge: "auto" } };
  for (const [name, unit, run] of [
    ["a ship unit with no branch in the graph", noBranch, { pr: PR }],
    ["an adopt unit", { ...noBranch, kind: "adopt", pr: PR }, { pr: PR }],
    ["an adopt unit not shipped yet", { ...noBranch, kind: "adopt", pr: PR }]
  ])
    test(`a dead fix never adopts the pull request of ${name}`, () => {
      setup({ units: [ship("01", unit)] });
      if (run) shipRun("01", { branch: "feat/x", ...run });
      report("01", { status: "failed", summary: "rebase conflict in a menu" });
      record("01");
      add("f1", "fix", "--blocks", "01", "--branch", "feat/x");
      for (const state of ["OPEN", "MERGED"]) {
        github(state, { headRefName: "feat/x" });
        restart("f1");
        const out = record("f1", "--case", "died");
        assert.equal(out.status, "pending");
        assert.equal(out.response.resume.how, "start");
        assert.equal(out.response.resume.pr, null);
        assert.equal(entry("f1").pr, null);
      }
    });

  test("a dead fix with a branch of its own adopts its pull request", () => {
    report("01", { status: "failed", summary: "rebase conflict in a menu" });
    record("01");
    add("f1", "fix", "--blocks", "01", "--branch", "fix/menu");
    github("OPEN", { headRefName: "fix/menu" });
    restart("f1");
    assert.equal(record("f1", "--case", "died").response.resume.how, "adopt");
    assert.equal(entry("f1").pr, PR);
  });

  test("a dependent recorded as blocked goes on once its cause is gone", () => {
    const brief = ["--kind", "fix", "--brief", "Mend it", "--blocks", "01"];
    const fail = (blocked) =>
      updateState(dir, (s) => {
        Object.assign(s.units["01"], {
          status: "failed",
          reason: "The oven broke"
        });
        if (blocked)
          Object.assign(s.units["02"], {
            status: "blocked",
            reason: "dependency 01 is failed"
          });
      });
    for (const again of [
      ["unit", "retry", "01"],
      ["unit", "add", "f1", ...brief]
    ]) {
      setup();
      fail(true);
      cli(...again);
      assert.equal(entry("02").status, "pending");
    }
    setup({ units: [ship("01"), ship("02", { depends_on: ["01"] })] });
    fail(false);
    cli("unit", "retry", "01");
    restart("01");
    report("01", { status: "merged", pr: PR });
    github("MERGED");
    record("01");
    assert.deepEqual(starts(), ["02"]);
    const out = cli("outcome");
    assert.equal(out.finished, false);
    assert.equal(out.status, "running");
    assert.equal(readState(dir).phase, "run");
  });

  test("a landed unit unblocks a dependent that was recorded as blocked", () => {
    updateState(dir, (s) => {
      Object.assign(s.units["02"], {
        status: "blocked",
        reason: "dependency 01 is failed"
      });
    });
    report("01", { status: "merged", pr: PR });
    github("MERGED");
    record("01");
    assert.equal(entry("02").status, "pending");
  });

  test("one fix serves every unit a broken base stops", () => {
    setup({ statuses: { "01": "running", "03": "running" } });
    const summary = "CI fails on the till test, broken on main too";
    report("01", { status: "failed", summary });
    report("03", { status: "failed", summary });
    record("01");
    add("i1", "investigate", "--blocks", "01");
    assert.deepEqual(record("03").response.open_units, ["i1"]);
    const out = add("f1", "fix", "--blocks", "01,03", "--files", "src/till.js");
    assert.deepEqual(out.files, ["src/till.js"]);
    const byId = Object.fromEntries(
      readGraph(dir).units.map((u) => [u.id, u.depends_on])
    );
    assert.deepEqual(byId["01"], ["i1", "f1"]);
    assert.deepEqual(byId["03"], ["f1"]);
    assert.deepEqual(starts(), ["i1", "f1"]);
    assert.equal(cli("pool").peak, 2);
  });

  test("a running unit can have an investigation beside it", () => {
    add("i1", "investigate");
    assert.deepEqual(starts(), ["i1", "03"]);
    assert.equal(entry("01").status, "running");
  });

  test("a bad unit is refused and changes nothing", () => {
    const before = readGraph(dir);
    assert.throws(() => add("01", "fix"), /duplicate id/);
    assert.throws(() => add("f1", "fix", "--blocks", "09"), /Unknown unit 09/);
    assert.throws(() => add("f1", "ship"), /--kind fix or investigate/);
    assert.throws(
      () => cli("unit", "add", "f1", "--kind", "fix"),
      /needs --brief/
    );
    assert.throws(() => cli("unit", "add"), /needs a unit ID/);
    setup({ statuses: { "01": "merged" } });
    assert.throws(() => add("f1", "fix", "--blocks", "01"), /01 is merged/);
    assert.deepEqual(readGraph(dir), before);
    assert.equal(readState(dir).units.f1, undefined);
  });

  test("retry sends a stopped unit again", () => {
    assert.throws(
      () => cli("unit", "retry", "01"),
      /Unit 01 is running: only a stopped unit/
    );
    report("01", { status: "awaiting-human", summary: "Billing is blocked" });
    record("01");
    cli("unit", "retry", "01");
    assert.equal(entry("01").reason, null);
    assert.deepEqual(starts(), ["01", "03"]);
  });
});

describe("commands that do not land a unit", () => {
  test("no unit command lands a unit: only record checks the merge", () => {
    for (const sub of ["start", "done", "failed", "blocked"])
      assert.throws(
        () => cli("unit", sub, "01", "--status", "merged"),
        /unit needs a command: add, retry/
      );
    assert.equal(entry("01").status, "running");
  });

  test("resume needs the session of the orchestrator (orchestrate-resume.test.mjs)", () => {
    const before = entry("01");
    assert.throws(() => cli("resume"), /--session-id/);
    assert.deepEqual(entry("01"), before);
  });
});
