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
import { run as runsRun } from "../runs.mjs";
import { run as shipRun } from "../ship.mjs";

const PR = "https://github.com/o/r/pull/7";
const BRANCH = "feature/menu";
const SAVED = ["ESP_SKILLS_HOME", "ESP_GH_CMD"].map((k) => [k, process.env[k]]);

let tmp;
let repo;
let runDir;

function gitIn(cwd, ...args) {
  const r = spawnSync(
    "git",
    ["-c", "user.email=t@example.com", "-c", "user.name=T", ...args],
    { cwd, encoding: "utf8" }
  );
  assert.equal(r.status, 0, r.stderr || r.stdout);
  return r.stdout.trim();
}
const git = (...args) => gitIn(repo, ...args);
const ship = (...args) => shipRun([...args, "--run-dir", runDir]).output;
const state = () => JSON.parse(readFileSync(join(runDir, "ship.json"), "utf8"));
const hasBranch = (name) => git("branch", "--list", name) !== "";
const current = (cwd = repo) => gitIn(cwd, "branch", "--show-current");

function commitIn(cwd, file, text, message = `Add ${file}`) {
  writeFileSync(join(cwd, file), text);
  gitIn(cwd, "add", file);
  gitIn(cwd, "commit", "-qm", message);
  return gitIn(cwd, "rev-parse", "HEAD");
}

function setPr(prState, headRefOid) {
  writeFileSync(
    join(tmp, "pr.json"),
    JSON.stringify({ state: prState, headRefName: BRANCH, headRefOid })
  );
}

function newRun(name, projectDir, ...extra) {
  const dir = runsRun([
    ...["create", name, "--root", join(tmp, "runs")],
    ...["--workflow", "esp-ship", "--project-dir", projectDir, ...extra]
  ]).output.run_dir;
  return dir;
}

/** A run with its branch built in `cwd` and an open pull request. */
function openRun({ cwd = repo, projectDir = cwd, init = [], flags = [] } = {}) {
  runDir = newRun("menu", projectDir);
  ship(
    ...["init", "--request", "Menu", "--track", "inline", "--base", "main"],
    ...["--project-dir", projectDir, "--review-mode", "none", ...init]
  );
  ship("phase", "branch", "--status", "done", "--branch", BRANCH, ...flags);
  commitIn(cwd, "menu.txt", "menu\n", "Add the menu");
  gitIn(cwd, "push", "-q", "origin", BRANCH);
  for (const phase of ["context", "implement"])
    ship("phase", phase, "--status", "done");
  ship("phase", "pr", "--status", "done", "--pr", PR);
  setPr("OPEN", gitIn(cwd, "rev-parse", "HEAD"));
}

/** Squash-merge the branch on origin, from another clone. */
function mergeOnOrigin() {
  const other = join(tmp, "other");
  gitIn(tmp, "clone", "-q", join(tmp, "origin.git"), other);
  gitIn(other, "merge", "-q", "--squash", `origin/${BRANCH}`);
  gitIn(other, "commit", "-qm", "Menu (#7)");
  gitIn(other, "push", "-q", "origin", "main");
  setPr("MERGED", gitIn(other, "rev-parse", `origin/${BRANCH}`));
  return gitIn(other, "rev-parse", "HEAD");
}

function recordMerge() {
  ship(
    ...["record", "merge", "--json"],
    JSON.stringify({ status: "merged", outputs: { outcome: "merged" } })
  );
  ship("phase", "merge", "--status", "done");
}

const setConfig = (extra = {}) =>
  writeFileSync(
    join(tmp, "home", "config.json"),
    JSON.stringify({
      version: 1,
      worktrees: { root: join(tmp, "worktrees"), ...extra.worktrees },
      ...(extra.merge ? { merge: extra.merge } : {})
    })
  );

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "esp-cleanup-"));
  repo = join(tmp, "repo");
  mkdirSync(join(tmp, "home"));
  writeFileSync(
    join(tmp, "gh.mjs"),
    `import { readFileSync } from "node:fs";
if (process.argv[2] !== "pr") process.exit(3);
process.stdout.write(readFileSync(${JSON.stringify(join(tmp, "pr.json"))}, "utf8"));
`
  );
  process.env.ESP_SKILLS_HOME = join(tmp, "home");
  process.env.ESP_GH_CMD = JSON.stringify([
    process.execPath,
    join(tmp, "gh.mjs")
  ]);
  setConfig();
  gitIn(tmp, "init", "-q", "--bare", "-b", "main", "origin.git");
  gitIn(tmp, "clone", "-q", join(tmp, "origin.git"), repo);
  git("config", "core.autocrlf", "false");
  git("switch", "-q", "-C", "main");
  commitIn(repo, "readme.txt", "base\n", "init");
  git("push", "-q", "origin", "main");
});

afterEach(() => {
  for (const [key, value] of SAVED)
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  rmSync(tmp, { recursive: true, force: true });
});

describe("cleanup of a merged run", () => {
  test("a checkout goes to the new base, and the outcome keeps its facts", () => {
    git("switch", "-q", "-c", BRANCH);
    openRun();
    const head = git("rev-parse", "HEAD");
    const merged = mergeOnOrigin();
    recordMerge();
    const next = ship("next");
    assert.equal(next.action, "cleanup");
    assert.equal(ship("cleanup").status, "done");
    assert.equal(current(), "main");
    assert.equal(git("rev-parse", "HEAD"), merged);
    assert.ok(!hasBranch(BRANCH));
    assert.equal(ship("next").action, "finish");
    const outcome = ship("outcome");
    assert.equal(outcome.status, "merged");
    assert.equal(outcome.commit, head);
    assert.deepEqual(outcome.files_changed, ["menu.txt"]);
    assert.equal(outcome.outputs.commits.length, 1);
    assert.equal(outcome.outputs.cleanup.status, "done");
    assert.equal(ship("cleanup").already, true);
  });

  test("the files a base merge brought in are not in the outcome", () => {
    git("switch", "-q", "-c", BRANCH);
    openRun();
    git("switch", "-q", "main");
    commitIn(repo, "elsewhere.txt", "x\n");
    git("push", "-q", "origin", "main");
    git("switch", "-q", BRANCH);
    git("merge", "-q", "-m", "Merge main", "origin/main");
    git("push", "-q", "origin", BRANCH);
    mergeOnOrigin();
    recordMerge();
    ship("cleanup");
    assert.deepEqual(ship("outcome").files_changed, ["menu.txt"]);
  });

  test("a task worktree goes, and the main checkout stays on other work", () => {
    git("branch", "mine");
    const worktree = join(tmp, "worktrees", "menu");
    git("worktree", "add", "-q", "-b", BRANCH, worktree);
    openRun({ cwd: worktree, projectDir: repo });
    const file = join(runDir, "ship.json");
    writeFileSync(
      file,
      JSON.stringify({
        ...state(),
        worktree,
        repo_dir: repo,
        project_dir: worktree
      })
    );
    const merged = mergeOnOrigin();
    recordMerge();
    git("switch", "-q", "mine");
    assert.equal(ship("cleanup").status, "done");
    assert.ok(!existsSync(worktree));
    assert.ok(!hasBranch(BRANCH));
    assert.equal(current(), "mine");
    assert.equal(git("rev-parse", "main"), merged);
  });

  test("before the merge nothing changes; a later human merge settles the run", () => {
    git("switch", "-q", "-c", BRANCH);
    openRun();
    ship("stop", "--status", "awaiting-human", "--reason", "a person merges");
    assert.equal(ship("cleanup").status, "pending");
    assert.equal(current(), BRANCH);
    assert.equal(state().stop.status, "awaiting-human");
    mergeOnOrigin();
    assert.equal(ship("cleanup").status, "done");
    assert.equal(current(), "main");
    assert.equal(state().stop, null);
    assert.equal(ship("next").action, "finish");
    assert.equal(ship("outcome").status, "merged");
  });

  test("uncommitted changes stay, and a resume tries again", () => {
    git("switch", "-q", "-c", BRANCH);
    openRun();
    mergeOnOrigin();
    recordMerge();
    writeFileSync(join(repo, "draft.txt"), "mine\n");
    assert.equal(ship("cleanup").status, "partial");
    assert.equal(current(), BRANCH);
    assert.ok(existsSync(join(repo, "draft.txt")));
    rmSync(join(repo, "draft.txt"));
    ship("init", "--resume");
    assert.equal(ship("next").action, "cleanup");
    assert.equal(ship("cleanup").status, "done");
    assert.ok(!hasBranch(BRANCH));
    assert.deepEqual(ship("outcome").files_changed, ["menu.txt"]);
  });

  test("a second try works once the task worktree is gone", () => {
    const worktree = join(tmp, "worktrees", "menu");
    git("worktree", "add", "-q", "-b", BRANCH, worktree);
    openRun({ cwd: worktree, projectDir: repo });
    writeFileSync(
      join(runDir, "ship.json"),
      JSON.stringify({
        ...state(),
        worktree,
        repo_dir: repo,
        project_dir: worktree
      })
    );
    const merged = mergeOnOrigin();
    recordMerge();
    writeFileSync(join(repo, "draft.txt"), "mine\n");
    assert.equal(ship("cleanup").status, "partial");
    assert.ok(!existsSync(worktree));
    rmSync(join(repo, "draft.txt"));
    ship("init", "--resume");
    assert.equal(ship("next").action, "cleanup");
    assert.equal(ship("cleanup").status, "done");
    assert.equal(git("rev-parse", "HEAD"), merged);
  });

  test("a resume of a --no-merge run tidies once a person merged", () => {
    git("switch", "-q", "-c", BRANCH);
    openRun({ init: ["--no-merge"] });
    assert.equal(ship("next").action, "finish");
    ship("init", "--resume");
    assert.equal(ship("next").action, "cleanup");
    assert.equal(ship("cleanup").status, "pending");
    assert.equal(ship("next").action, "finish");
    mergeOnOrigin();
    ship("init", "--resume");
    assert.equal(ship("next").action, "cleanup");
    assert.equal(ship("cleanup").status, "done");
    assert.equal(ship("outcome").status, "merged");
    assert.equal(current(), "main");
  });

  test("a fetched merge commit leaves out what the base brought in", () => {
    git("switch", "-q", "-c", BRANCH);
    openRun();
    git("switch", "-q", "main");
    commitIn(repo, "elsewhere.txt", "x\n");
    git("push", "-q", "origin", "main");
    git("switch", "-q", BRANCH);
    git("merge", "-q", "-m", "Merge main", "main");
    git("push", "-q", "origin", BRANCH);
    setPr("MERGED", git("rev-parse", "HEAD"));
    git("switch", "-q", "main");
    git("merge", "-q", "--no-ff", "-m", "Menu (#7)", BRANCH);
    git("push", "-q", "origin", "main");
    git("switch", "-q", BRANCH);
    recordMerge();
    assert.equal(ship("cleanup").status, "done");
    assert.deepEqual(ship("outcome").files_changed, ["menu.txt"]);
  });

  test("task branches go with a done milestone, and stay with an open one", () => {
    git("switch", "-q", "-c", BRANCH);
    openRun();
    const entry = (id) => {
      const path = join(tmp, "worktrees", id);
      git("worktree", "add", "-q", "-b", `${BRANCH}-${id}`, path);
      return {
        milestone: id,
        branch: `${BRANCH}-${id}`,
        path,
        base: git("rev-parse", "HEAD"),
        stage: "building"
      };
    };
    const task_worktrees = [entry("M1"), entry("M2")];
    writeFileSync(
      join(runDir, "state.json"),
      JSON.stringify({
        state_format: 1,
        order: ["M1", "M2"],
        milestones: {
          M1: { status: "done", attempts: 1, commit: "a".repeat(40) },
          M2: { status: "in-progress", attempts: 1 }
        },
        task_worktrees
      })
    );
    mergeOnOrigin();
    recordMerge();
    assert.equal(ship("cleanup").status, "partial");
    assert.ok(!existsSync(task_worktrees[0].path));
    assert.ok(!hasBranch(`${BRANCH}-M1`));
    assert.ok(existsSync(task_worktrees[1].path));
    assert.ok(hasBranch(`${BRANCH}-M2`));
  });

  test("a session worktree is detached at the new base, never removed", () => {
    const linked = join(tmp, "session");
    git("worktree", "add", "-q", "-b", BRANCH, linked);
    openRun({ cwd: linked });
    const merged = mergeOnOrigin();
    recordMerge();
    assert.equal(ship("cleanup").status, "done");
    assert.equal(current(linked), "");
    assert.equal(gitIn(linked, "rev-parse", "HEAD"), merged);
    assert.ok(!hasBranch(BRANCH));
    assert.equal(git("rev-parse", "main"), merged);
    assert.equal(git("rev-parse", "HEAD"), merged);
  });

  test("a child run leaves the main checkout to its parent", () => {
    const parent = newRun("parent", repo);
    const linked = join(tmp, "session");
    git("worktree", "add", "-q", "-b", BRANCH, linked);
    openRun({ cwd: linked, init: ["--parent-run", parent] });
    const before = git("rev-parse", "main");
    const merged = mergeOnOrigin();
    recordMerge();
    assert.equal(ship("cleanup").status, "done");
    assert.equal(gitIn(linked, "rev-parse", "HEAD"), merged);
    assert.ok(!hasBranch(BRANCH));
    assert.equal(git("rev-parse", "main"), before);
  });

  test("worktrees.cleanup never and merge.delete_branch false are kept", () => {
    setConfig({ merge: { delete_branch: false } });
    git("switch", "-q", "-c", BRANCH);
    openRun();
    mergeOnOrigin();
    recordMerge();
    assert.equal(ship("cleanup").status, "done");
    assert.equal(current(), "main");
    assert.ok(hasBranch(BRANCH));
    git("branch", "-qD", BRANCH);

    rmSync(join(tmp, "other"), { recursive: true, force: true });
    setConfig({ worktrees: { cleanup: "never" } });
    const worktree = join(tmp, "worktrees", "menu");
    git("worktree", "add", "-q", worktree, "-b", BRANCH, "main~1");
    runDir = newRun("again", repo);
    ship(
      ...["init", "--request", "Menu", "--track", "inline", "--base", "main"],
      ...["--project-dir", repo]
    );
    ship("phase", "branch", "--status", "done", "--branch", BRANCH);
    ship("phase", "pr", "--status", "done", "--pr", PR);
    writeFileSync(
      join(runDir, "ship.json"),
      JSON.stringify({ ...state(), worktree, project_dir: repo })
    );
    setPr("MERGED", gitIn(worktree, "rev-parse", "HEAD"));
    assert.equal(ship("cleanup").status, "done");
    assert.ok(existsSync(worktree));
    assert.ok(hasBranch(BRANCH));
  });
});
