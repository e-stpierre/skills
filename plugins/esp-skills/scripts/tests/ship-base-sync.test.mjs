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
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { haltSignals } from "../merge-ready.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, "..", "ship.mjs");
const RUNS = join(HERE, "..", "runs.mjs");
const NOW = "2026-11-08T12:00:00.000Z";
const PR = "https://github.com/o/r/pull/7";

let tmp;
let home;
let origin;
let repo;
let other;
let runDir;
let upstreamCommits = 0;

function cli(script, args) {
  const r = spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      ESP_SKILLS_HOME: home,
      ESP_RUNS_NOW: NOW,
      ESP_GH_CMD: JSON.stringify([process.execPath, join(tmp, "fake-gh.mjs")])
    }
  });
  return {
    code: r.status,
    stdout: r.stdout,
    stderr: r.stderr,
    json: () => JSON.parse(r.stdout)
  };
}

const ship = (...args) => cli(SCRIPT, [...args, "--run-dir", runDir]);
const state = () => JSON.parse(readFileSync(join(runDir, "ship.json"), "utf8"));
const jsonl = (name) =>
  existsSync(join(runDir, name))
    ? readFileSync(join(runDir, name), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];

function gitIn(cwd, ...args) {
  const r = spawnSync(
    "git",
    ["-c", "user.email=t@example.com", "-c", "user.name=T", ...args],
    { cwd, encoding: "utf8" }
  );
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}
const git = (...args) => gitIn(repo, ...args);

function commitIn(cwd, file, text, message) {
  writeFileSync(join(cwd, file), text);
  gitIn(cwd, "add", file);
  gitIn(cwd, "commit", "-qm", message);
  return gitIn(cwd, "rev-parse", "HEAD");
}

/** Another clone pushes a new commit to origin/main. */
function moveOriginMain() {
  if (!existsSync(other)) gitIn(tmp, "clone", "-q", origin, other);
  else gitIn(other, "pull", "-q", "origin", "main");
  commitIn(other, "upstream.txt", `${Date.now()}\n`, "upstream change");
  gitIn(other, "push", "-q", "origin", "main");
  return gitIn(other, "rev-parse", "HEAD");
}

/** The merge methods the repository allows, as gh reports them. */
function allowMethods(...methods) {
  const settings = {
    nameWithOwner: "o/r",
    squashMergeAllowed: methods.includes("squash"),
    rebaseMergeAllowed: methods.includes("rebase"),
    mergeCommitAllowed: methods.includes("merge")
  };
  writeFileSync(
    join(tmp, "fake-gh.mjs"),
    `if (process.argv[2] === "repo") console.log(${JSON.stringify(JSON.stringify(settings))});
else if (process.argv[2] !== "api") process.exit(3);
`
  );
}

function writeUserConfig(extra = {}) {
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      version: 1,
      worktrees: { root: join(tmp, "worktrees") },
      ...extra
    })
  );
}

function init(...extra) {
  const r = ship(
    "init",
    "--request",
    "Add OAuth login",
    "--track",
    "inline",
    "--base",
    "main",
    "--project-dir",
    repo,
    ...extra
  );
  assert.equal(r.code, 0, r.stderr);
  return r.json();
}

function baseSync(...args) {
  const r = ship("base-sync", ...args);
  assert.equal(r.code, 0, r.stderr);
  return r.json();
}

/** Init a run and put the task on a branch with one commit. */
function startTask() {
  init();
  const ws = ship("workspace", "--branch", "feature/oauth");
  assert.equal(ws.code, 0, ws.stderr);
  commitIn(repo, "b.txt", "b\n", "task change");
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "esp-ship-sync-"));
  home = join(tmp, "home");
  origin = join(tmp, "origin.git");
  repo = join(tmp, "repo");
  other = join(tmp, "other");
  mkdirSync(home);
  mkdirSync(repo);
  writeUserConfig();
  allowMethods("squash", "rebase", "merge");
  gitIn(tmp, "init", "-q", "--bare", "-b", "main", origin);
  git("init", "-q", "-b", "main");
  commitIn(repo, "a.txt", "a\n", "init");
  git("remote", "add", "origin", origin);
  git("push", "-q", "-u", "origin", "main");
  const created = cli(RUNS, [
    "create",
    "oauth",
    "--root",
    join(tmp, "runs"),
    "--workflow",
    "esp-ship",
    "--project-dir",
    repo
  ]);
  assert.equal(created.code, 0, created.stderr);
  runDir = created.json().run_dir;
});

afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe("base-sync check", () => {
  test("an up-to-date branch needs no update", () => {
    startTask();
    const out = baseSync();
    assert.equal(out.action, "none");
    assert.equal(out.base, "main");
    assert.equal(out.behind, 0);
    assert.equal(out.onto, git("rev-parse", "origin/main"));
  });

  test("a new commit on origin/main asks for a merge", () => {
    startTask();
    const upstream = moveOriginMain();
    const out = baseSync();
    assert.equal(out.action, "merge");
    assert.equal(out.behind, 1);
    assert.equal(out.onto, upstream);
    assert.equal(out.branch_base, state().base_sha);
    // The check alone records nothing.
    assert.equal(state().base_sync, undefined);
  });

  test("only a pull request that lands by rebase is rebased", () => {
    startTask();
    moveOriginMain();
    allowMethods("rebase");
    assert.equal(baseSync().action, "rebase");
    allowMethods("rebase", "merge");
    assert.match(baseSync().reason, /lands with rebase/);
    allowMethods("squash");
    assert.equal(baseSync().action, "merge");
    // Unreadable settings never stop the task.
    writeFileSync(join(tmp, "fake-gh.mjs"), "process.exit(1);\n");
    const out = baseSync();
    assert.equal(out.action, "merge");
    assert.match(out.reason, /could not be read/);
  });

  test("an adopted pull request returns none with a reason", () => {
    const r = ship("init", "--pr", PR, "--base", "main", "--project-dir", repo);
    assert.equal(r.code, 0, r.stderr);
    moveOriginMain();
    const out = baseSync();
    assert.equal(out.action, "none");
    assert.match(out.reason, /adopted pull request/);
  });
});

describe("base-sync --record", () => {
  test("a clean merge asks for the gates, then for a plain push", () => {
    startTask();
    const upstream = moveOriginMain();
    assert.equal(baseSync().action, "merge");
    git("merge", "-q", "--no-edit", "origin/main");
    const out = baseSync("--record", "--result", "merged");
    assert.equal(out.action, "recorded");
    assert.equal(out.base_sha, upstream);
    assert.equal(state().base_sha, upstream);
    assert.equal(baseSync().action, "gates");
    assert.equal(baseSync("--record", "--result", "pass").force, false);
    const resumed = baseSync();
    assert.equal(resumed.action, "push");
    assert.equal(resumed.force, false);
  });

  test("rebased updates base_sha to the new base", () => {
    startTask();
    const before = state().base_sha;
    const upstream = moveOriginMain();
    git("fetch", "-q", "origin", "main");
    git("rebase", "-q", "origin/main");
    const out = baseSync("--record", "--result", "rebased");
    assert.equal(out.action, "recorded");
    assert.equal(out.base_sha, upstream);
    const s = state();
    assert.notEqual(s.base_sha, before);
    assert.equal(s.base_sha, upstream);
    assert.equal(s.base_sync.last.result, "rebased");
    assert.equal(s.base_sync.last.at, NOW);
    // A resume before the gates ran asks for them, not for the pull request.
    const resumed = baseSync();
    assert.equal(resumed.action, "gates");
    assert.equal(resumed.behind, 0);

    const pass = baseSync("--record", "--result", "pass");
    // A resume after the gates passed asks for the force-push.
    assert.equal(baseSync().action, "push");
    assert.equal(baseSync().force, true);
    assert.equal(pass.action, "recorded");
    assert.deepEqual(
      state().base_sync.history.map((h) => h.result),
      ["rebased", "pass"]
    );
    assert.equal(state().stop ?? null, null);
  });

  const conflict = (reason = "docs/guide.md, b.txt") =>
    baseSync("--record", "--result", "conflict", "--reason", reason);

  /** The task and origin/main change the same lines of two files. */
  function startConflict() {
    startTask();
    if (!existsSync(other)) gitIn(tmp, "clone", "-q", origin, other);
    for (const [cwd, text] of [
      [repo, "task\n"],
      [other, "upstream\n"]
    ]) {
      commitIn(cwd, "guide.md", text, "document it");
      commitIn(cwd, "b.txt", text, "change it");
    }
    gitIn(other, "push", "-q", "origin", "main");
    assert.equal(baseSync().action, "merge");
  }

  test("a conflict goes to one builder that merges the base", () => {
    startConflict();
    const out = conflict();
    assert.equal(out.action, "fix");
    assert.equal(out.role, "fixer");
    assert.ok(out.model);
    assert.equal(out.step, "base-conflict-fix");
    assert.equal(out.merge, "origin/main");
    assert.equal(out.commit_title, "Merge origin/main");
    assert.equal(state().stop ?? null, null);
    assert.ok(
      jsonl("decisions.jsonl").some(
        (d) => d.decision === "Merge origin/main to resolve a base conflict"
      )
    );
    // Interrupted before the merge: the builder starts again.
    const resumed = baseSync();
    assert.equal(resumed.action, "fix");
    assert.equal(resumed.reason, "docs/guide.md, b.txt");
    // A merge that did not happen, or is not committed, is not recorded.
    assert.equal(ship("base-sync", "--record", "--result", "merged").code, 1);
    spawnSync(
      "git",
      [
        "-c",
        "user.email=t@example.com",
        "-c",
        "user.name=T",
        "merge",
        "origin/main"
      ],
      { cwd: repo }
    );
    assert.equal(ship("base-sync", "--record", "--result", "merged").code, 1);
    for (const f of ["guide.md", "b.txt"])
      writeFileSync(join(repo, f), "task and upstream\n");
    git("add", ".");
    git("commit", "-qm", out.commit_title);
    // Interrupted after the merge, before its record: run the gates again.
    assert.equal(baseSync().action, "gates");
    const merged = baseSync("--record", "--result", "merged");
    assert.equal(merged.action, "recorded");
    assert.equal(merged.base_sha, git("rev-parse", "origin/main"));
    assert.equal(state().base_sha, merged.base_sha);
    assert.equal(baseSync().action, "push");
  });

  test("a conflict its builder cannot resolve stops awaiting-human", () => {
    startConflict();
    conflict();
    const out = conflict("b.txt: both sides rename the option");
    assert.equal(out.action, "stop");
    const s = state();
    assert.equal(s.stop.status, "awaiting-human");
    // The orchestrator recognizes the case from this wording.
    assert.match(s.stop.reason, /^base sync: merge conflict: b\.txt/);
    // A resume gets one more try.
    assert.equal(ship("init", "--resume").code, 0);
    assert.equal(baseSync().action, "merge");
    assert.equal(conflict().action, "fix");
  });

  test("gates recorded after an unreported merge move base_sha", () => {
    startConflict();
    conflict();
    git("merge", "-q", "-s", "ours", "-m", "Merge origin/main", "origin/main");
    baseSync("--record", "--result", "pass");
    assert.equal(state().base_sha, git("rev-parse", "origin/main"));
  });

  test("fail halts with gates-exhausted", () => {
    startTask();
    const out = baseSync(
      "--record",
      "--result",
      "fail",
      "--reason",
      "test fails"
    );
    assert.equal(out.action, "halt");
    const s = state();
    assert.equal(s.halt.key, "gates-exhausted");
    assert.match(s.halt.reason, /test fails/);
    assert.equal(s.stop ?? null, null);
    const halt = jsonl("decisions.jsonl").find(
      (d) => d.decision === "Halt the task (gates-exhausted)"
    );
    assert.ok(halt);
    assert.equal(halt.phase, "base-sync");
    // The session records the halted run status, which blocks the merge.
    assert.equal(
      cli(RUNS, ["update", "--status", "halted", "--run-dir", runDir]).code,
      0
    );
    assert.equal(haltSignals(runDir).reasons.length, 2);
    // A resume retries the failed gates instead of going on to the PR, and
    // lifts the halt for the merge guard too.
    const resumed = ship("init", "--resume");
    assert.equal(resumed.code, 0, resumed.stderr);
    const lift = jsonl("decisions.jsonl").find(
      (d) => d.decision === "Lift the halt (gates-exhausted) and resume"
    );
    assert.deepEqual(lift.refs, [halt.id]);
    assert.deepEqual(haltSignals(runDir).reasons, []);
    const retry = baseSync();
    assert.equal(retry.action, "gates");
    assert.match(retry.reason, /gates failed/);
  });

  test("fail stops failed when gates-exhausted is not in halt_on", () => {
    writeUserConfig({ ship: { halt_on: ["budget"] } });
    startTask();
    const out = baseSync(
      "--record",
      "--result",
      "fail",
      "--reason",
      "test fails"
    );
    assert.equal(out.action, "stop");
    const s = state();
    assert.equal(s.stop.status, "failed");
    assert.equal(s.halt ?? null, null);
  });

  test("usage errors exit 2", () => {
    startTask();
    assert.equal(ship("base-sync", "--record").code, 2);
    assert.equal(ship("base-sync", "--record", "--result", "mergd").code, 2);
    assert.equal(ship("base-sync", "--record", "--result", "conflict").code, 2);
    assert.equal(ship("base-sync", "--record", "--result", "fail").code, 2);
  });
});
