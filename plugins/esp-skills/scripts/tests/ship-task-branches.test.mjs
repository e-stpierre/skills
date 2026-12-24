import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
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
import {
  removeTaskBranch,
  taskWorktreePath
} from "../lib/ship/task-branches.mjs";
import { run as shipRun } from "../ship.mjs";
import { run as runsRun } from "../runs.mjs";
import { synthesizePlan } from "../plan.mjs";

const BRANCH = "feature/menu";
let tmp;
let repo;
let runDir;
let env;

function gitIn(cwd, ...args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  return r.stdout.trim();
}
const git = (...args) => gitIn(repo, ...args);
const ship = (...args) => shipRun([...args, "--run-dir", runDir], env).output;
const milestone = (...args) => ship("milestone", ...args);
const buildState = () =>
  JSON.parse(readFileSync(join(runDir, "state.json"), "utf8"));
const branches = () =>
  git("for-each-ref", "--format=%(refname:short)", "refs/heads").split(/\r?\n/);

function commitIn(cwd, file, text, message = `change ${file}`) {
  mkdirSync(dirname(join(cwd, file)), { recursive: true });
  writeFileSync(join(cwd, file), text);
  gitIn(cwd, "add", file);
  gitIn(cwd, "commit", "-qm", message);
  return gitIn(cwd, "rev-parse", "HEAD");
}

const block = (id, files) => `### ${id}: Build ${id}

- **Goal**: Build ${id}
- **Depends**: none
- **Files**: ${files}
- **Complexity**: low

#### Tasks

1. Do it

#### Acceptance Criteria

- It works

#### Validation

- \`node --version\`
`;

/** Three independent milestones, from a synthesized plan. */
function writePlan() {
  const one = synthesizePlan({
    title: "Menu",
    goal: "Build it",
    files: ["src/one.txt"],
    validation: ["node --version"]
  });
  const head = one.slice(0, one.indexOf("### M1"));
  const tail = one.slice(one.indexOf("## Risks"));
  writeFileSync(
    join(runDir, "plan.md"),
    head +
      ["M1", "M2", "M3"]
        .map((id, i) => block(id, `src/${["one", "two", "three"][i]}.txt`))
        .join("\n") +
      `\n${tail}`
  );
}

function setup({ method = "squash", root = "worktrees", linked } = {}) {
  tmp = mkdtempSync(join(tmpdir(), "esp-task-"));
  const home = join(tmp, "home");
  repo = join(tmp, "repo");
  mkdirSync(home);
  mkdirSync(repo);
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      version: 1,
      worktrees: { root: join(tmp, root) },
      merge: { method }
    })
  );
  // The run freezes its config from the environment of the process.
  process.env.ESP_SKILLS_HOME = home;
  env = { ...process.env };
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  git("config", "core.autocrlf", "false");
  commitIn(repo, "shared.txt", "base\n", "init");
  if (linked) {
    git("worktree", "add", "-q", "-b", "side", join(tmp, linked));
    repo = join(tmp, linked);
  }
  runDir = runsRun(
    [
      ...["create", "menu", "--root", join(tmp, "runs")],
      ...["--workflow", "esp-ship", "--project-dir", repo]
    ],
    env
  ).output.run_dir;
  writePlan();
  ship(
    ...["init", "--request", "Menu", "--track", "orchestrated"],
    ...["--base", "main", "--project-dir", repo]
  );
  git("switch", "-q", "-c", BRANCH);
  ship("phase", "branch", "--status", "done", "--branch", BRANCH);
  return milestone("init", "--base", git("rev-parse", "HEAD"));
}

/** Create the worktree of a task, start it and commit a change there. */
function build(id, file, text) {
  const task = milestone("worktree", id);
  milestone("start", id, "--base", task.base);
  return { ...task, commit: commitIn(task.path, file, text, `Build ${id}`) };
}

const savedHome = process.env.ESP_SKILLS_HOME;
beforeEach(() => setup());
afterEach(() => {
  if (savedHome === undefined) delete process.env.ESP_SKILLS_HOME;
  else process.env.ESP_SKILLS_HOME = savedHome;
  rmSync(tmp, { recursive: true, force: true });
});

describe("task branches", () => {
  test("a batch lands on the branch of the run and leaves nothing behind", () => {
    assert.deepEqual(milestone("next").batch, ["M1", "M2", "M3"]);
    const tasks = [
      build("M1", "src/one.txt", "1\n"),
      build("M2", "src/two.txt", "2\n"),
      build("M3", "src/three.txt", "3\n")
    ];
    assert.equal(new Set(tasks.map((t) => t.path)).size, 3);
    assert.equal(buildState().task_worktrees.length, 3);
    for (const id of ["M2", "M1", "M3"]) {
      const out = milestone("integrate", id);
      assert.equal(out.action, "landed");
      assert.equal(out.commit, git("rev-parse", "HEAD"));
      assert.equal(out.left, undefined);
    }
    assert.equal(milestone("next").action, "done");
    for (const f of ["one", "two", "three"])
      assert.ok(existsSync(join(repo, "src", `${f}.txt`)));
    assert.deepEqual(branches().sort(), [BRANCH, "main"]);
    assert.ok(tasks.every((t) => !existsSync(t.path)));
    assert.deepEqual(buildState().task_worktrees, []);
    assert.equal(git("branch", "--show-current"), BRANCH);
  });

  test("with {repo}, tasks go under the name of the repository, from a linked worktree too", () => {
    for (const linked of [undefined, "linked"]) {
      rmSync(tmp, { recursive: true, force: true });
      const out = setup({ root: join("all", "{repo}", "worktrees"), linked });
      const expected = join(tmp, "all", "repo", "worktrees");
      assert.equal(out.parallel.worktrees_root, expected);
      const task = milestone("worktree", "M1");
      assert.equal(dirname(task.path), expected);
      assert.ok(existsSync(join(task.path, "shared.txt")));
    }
  });

  test("a conflict goes to one builder, then to a verifier", () => {
    build("M1", "shared.txt", "one\n");
    build("M2", "shared.txt", "two\n");
    assert.equal(milestone("integrate", "M1").action, "landed");
    const onto = git("rev-parse", "HEAD");
    const fix = milestone("integrate", "M2");
    assert.equal(fix.action, "fix");
    assert.deepEqual(fix.files, ["shared.txt"]);
    assert.equal(fix.role, "fixer");
    // The conflict was undone: the branch is as clean as before.
    assert.equal(git("status", "--porcelain"), "");
    assert.equal(git("rev-parse", "HEAD"), onto);
    // Interrupted before the builder: next names the stage, integrate repeats.
    const next = milestone("next");
    assert.equal(next.milestone, "M2");
    assert.equal(next.worktree.stage, "conflict");
    assert.equal(milestone("integrate", "M2").action, "fix");

    spawnSync("git", ["merge", fix.branch], { cwd: repo });
    assert.equal(milestone("integrate", "M2").action, "fix");
    writeFileSync(join(repo, "shared.txt"), "one and two\n");
    git("add", ".");
    git("commit", "-qm", fix.commit_title);
    const verify = milestone("integrate", "M2");
    assert.equal(verify.action, "verify");
    assert.equal(verify.base, onto);
    assert.equal(verify.expected_commits, 2);
    assert.equal(milestone("next").expected_commits, 2);
    assert.equal(verify.commit, git("rev-parse", "HEAD"));
    assert.equal(buildState().milestones.M2.status, "in-progress");
    assert.ok(!branches().includes(fix.branch));
    milestone("finish", "M2", "--status", "done", "--commit", verify.commit);
    assert.equal(milestone("next").milestone, "M3");
  });

  test("an interrupted task keeps its worktree and its work", () => {
    const task = milestone("worktree", "M1");
    milestone("start", "M1", "--base", task.base);
    writeFileSync(join(task.path, "draft.txt"), "half done\n");
    const next = milestone("next");
    assert.equal(next.action, "retry");
    assert.equal(next.interrupted, true);
    assert.equal(next.worktree.path, task.path);
    assert.equal(milestone("worktree", "M1").action, "use");
    assert.ok(existsSync(join(task.path, "draft.txt")));
    // The untracked work is read from the worktree, not from the main tree.
    assert.deepEqual(milestone("start", "M1").untracked, ["draft.txt"]);
  });

  test("a failed task is retried in its worktree, or alone once discarded", () => {
    const task = build("M1", "src/one.txt", "wrong\n");
    milestone(
      ...["finish", "M1", "--status", "failed"],
      ...["--commit", task.commit, "--reason", "test fails"]
    );
    const retry = milestone("next");
    assert.equal(retry.amend, task.commit);
    assert.equal(retry.worktree.path, task.path);
    assert.equal(milestone("worktree", "M1", "--discard").action, "discarded");
    assert.ok(!existsSync(task.path));
    assert.ok(!branches().includes(task.branch));
    const alone = milestone("next");
    assert.equal(alone.worktree, undefined);
    assert.equal(alone.amend, null);
  });

  test("a task whose folder is gone, even locked, is checked out again", () => {
    const task = build("M1", "src/one.txt", "1\n");
    git(
      "worktree",
      "lock",
      "--reason",
      "esp-skills worktree setup: links",
      task.path
    );
    rmSync(task.path, { recursive: true, force: true });
    assert.equal(milestone("next").worktree.path, task.path);
    assert.throws(() => milestone("start", "M1"), /is missing/);
    assert.equal(milestone("worktree", "M1").action, "created");
    assert.ok(existsSync(join(task.path, "src/one.txt")));
    rmSync(task.path, { recursive: true, force: true });
    assert.equal(milestone("worktree", "M1", "--discard").left, undefined);
    assert.ok(!branches().includes(task.branch));
  });

  test("a task folder in use loses its branch, and goes later", async () => {
    const task = build("M1", "src/one.txt", "1\n");
    const busy = spawn(
      process.execPath,
      ["-e", "console.log(1); setInterval(() => {}, 1000)"],
      { cwd: task.path }
    );
    await once(busy.stdout, "data");
    try {
      assert.equal(milestone("integrate", "M1").action, "landed");
      assert.ok(!branches().includes(task.branch));
    } finally {
      busy.kill();
      await once(busy, "exit");
    }
    for (const entry of buildState().task_worktrees)
      assert.equal(removeTaskBranch(runDir, ship("show"), entry, env), null);
    assert.ok(!existsSync(task.path));
    assert.deepEqual(buildState().task_worktrees, []);
  });

  test("nothing of another run is touched", () => {
    git("branch", `${BRANCH}-M1`);
    assert.throws(() => milestone("worktree", "M1"), /not of this run/);
    assert.ok(branches().includes(`${BRANCH}-M1`));
    const path = buildPath("M2");
    mkdirSync(path, { recursive: true });
    assert.throws(() => milestone("worktree", "M2"), /not of this run/);
    assert.ok(existsSync(path));
    // The same unit of two orchestrator runs has the same directory name.
    assert.notEqual(
      taskWorktreePath("/w", "/runs/a/units/01", "M1"),
      taskWorktreePath("/w", "/runs/b/units/01", "M1")
    );
  });

  test("a task with uncommitted changes, or no commit, does not land", () => {
    const task = milestone("worktree", "M1");
    milestone("start", "M1", "--base", task.base);
    assert.throws(() => milestone("integrate", "M1"), /holds no commit/);
    writeFileSync(join(task.path, "shared.txt"), "edited\n");
    assert.throws(() => milestone("integrate", "M1"), /uncommitted changes/);
  });
});

const buildPath = (id) => taskWorktreePath(join(tmp, "worktrees"), runDir, id);

describe("a pull request that lands by rebase", () => {
  test("gets its tasks cherry-picked, with a linear history", () => {
    rmSync(tmp, { recursive: true, force: true });
    setup({ method: "rebase" });
    build("M1", "src/one.txt", "1\n");
    build("M2", "src/two.txt", "2\n");
    build("M3", "src/one.txt", "other\n");
    assert.equal(milestone("integrate", "M1").method, "rebase");
    assert.equal(milestone("integrate", "M2").action, "landed");
    const fix = milestone("integrate", "M3");
    assert.equal(fix.action, "fix");
    assert.match(fix.command, /^git cherry-pick -x /);
    spawnSync("git", fix.command.split(" ").slice(1), { cwd: repo });
    writeFileSync(join(repo, "src/one.txt"), "1 and other\n");
    git("add", ".");
    git("-c", "core.editor=true", "cherry-pick", "--continue");
    assert.equal(milestone("integrate", "M3").action, "verify");
    assert.equal(git("rev-list", "--merges", "--count", "HEAD"), "0");
    assert.deepEqual(branches().sort(), [BRANCH, "main"]);
  });
});
