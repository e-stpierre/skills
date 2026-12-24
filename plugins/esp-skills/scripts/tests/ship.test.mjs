import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../config.mjs";
import { detectGates } from "../lib/ship/gates.mjs";
import { gateFailureAction, scopeCheck } from "../lib/ship/inline.mjs";
import {
  builderUsed,
  filesOverlap,
  freeRestart,
  nextStep,
  parallelDecision,
  resolveModels,
  reuseDecision,
  worktreeRootUsable
} from "../lib/ship/milestones.mjs";
import {
  budgetCheck,
  milestoneBudget,
  phaseModel,
  resolvePhases
} from "../lib/ship/phases.mjs";
import { reviewLoop } from "../lib/ship/review-loop.mjs";
import { isModelChoice, ShipError, shipSettings } from "../lib/ship/state.mjs";
import { prLoopAction, prOptions } from "../lib/ship/tail.mjs";
import { completedFromState } from "../plan.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, "..", "ship.mjs");
const RUNS = join(HERE, "..", "runs.mjs");
const REFERENCE = join(HERE, "..", "..", "references", "plan-format.md");
const NOW = "2026-11-08T12:00:00.000Z";
const SHA1 = "a".repeat(40);
const SHA2 = "b".repeat(40);
const SHA3 = "c".repeat(40);
const PR = "https://github.com/o/r/pull/7";

let tmp;
let home;
let repo;
let runDir;

function cli(script, args, extraEnv = {}) {
  const r = spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      ESP_SKILLS_HOME: home,
      ESP_RUNS_NOW: NOW,
      CLAUDE_CONFIG_DIR: join(home, ".claude"),
      ...extraEnv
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
const shipEnv = (env, ...args) =>
  cli(SCRIPT, [...args, "--run-dir", runDir], env);
const state = () => JSON.parse(readFileSync(join(runDir, "ship.json"), "utf8"));
const milestones = () =>
  JSON.parse(readFileSync(join(runDir, "state.json"), "utf8"));
const runJson = () =>
  JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));
const jsonl = (name) =>
  existsSync(join(runDir, name))
    ? readFileSync(join(runDir, name), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];

function git(...args) {
  const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

function commit(file, text, message) {
  writeFileSync(join(repo, file), text);
  git("add", file);
  git(
    "-c",
    "user.email=t@example.com",
    "-c",
    "user.name=T",
    "commit",
    "-qm",
    message
  );
  return git("rev-parse", "HEAD");
}

function userConfig(config) {
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({ version: 1, ...config })
  );
}

function writeStep(name, block) {
  const r = ship("record", name, "--json", JSON.stringify(block));
  assert.equal(r.code, 0, r.stderr);
}

const done = (outputs = {}, extra = {}) => ({
  status: "done",
  summary: "ok",
  outputs,
  ...extra
});

function init(...extra) {
  const r = ship(
    "init",
    "--request",
    "Add OAuth login",
    "--base",
    "main",
    "--project-dir",
    repo,
    ...extra
  );
  assert.equal(r.code, 0, r.stderr);
  return r.json();
}

const initInline = (...extra) => init("--track", "inline", ...extra);

function examplePlan() {
  const text = readFileSync(REFERENCE, "utf8");
  const example = text.slice(text.indexOf("## Example"));
  const m = /```markdown\r?\n([\s\S]*?)\r?\n```\s*$/.exec(example);
  assert.ok(m, "plan-format.md has an example plan");
  const path = join(runDir, "plan.md");
  writeFileSync(path, `${m[1]}\n`);
  return path;
}

function milestone(
  id,
  {
    depends = "none",
    files = `\`src/${id.toLowerCase()}.js\``,
    complexity = "low"
  } = {}
) {
  return `### ${id}: Build ${id}

- **Goal**: ${id} works
- **Complexity**: ${complexity}
- **Depends**: ${depends}
- **Files**: ${files}

#### Tasks

1. Implement ${id}

#### Acceptance Criteria

- ${id} is tested

#### Validation

- \`npm test\`
`;
}

function planText(version, items) {
  return `---
plan_format: 1
title: Toy plan
type: feature
version: ${version}
---

# Plan: Toy plan

## Overview

A toy plan.

## Milestones

${items.join("\n")}
## Risks

- None

## Open Questions

- None

## Out of Scope

- None
`;
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "esp-ship-"));
  home = join(tmp, "home");
  repo = join(tmp, "repo");
  mkdirSync(home);
  mkdirSync(repo);
  git("init", "-q", "-b", "main");
  commit("a.txt", "a\n", "init");
  git("switch", "-qc", "feature/oauth");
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

describe("cli", () => {
  test("--help lists every command", () => {
    const r = cli(SCRIPT, ["--help"]);
    assert.equal(r.code, 0);
    for (const command of [
      "init",
      "show",
      "next",
      "phase <name>",
      "record <step>",
      "review-gate",
      "review-loop",
      "pr-loop",
      "workspace",
      "worktree",
      "budget",
      "scope",
      "gate-failure",
      "switch-track",
      "stop",
      "halt",
      "outcome",
      "milestone <cmd>",
      "    init",
      "    next",
      "    start <id>",
      "    finish <id>",
      "    models <id>",
      "    reuse <id>",
      "    agent <id>",
      "    gates",
      "    show"
    ])
      assert.match(
        r.stdout,
        new RegExp(
          `\\n${command.startsWith(" ") ? "" : "  "}${command.replace(/[<>]/g, ".")}\\s`
        )
      );
    assert.equal(cli(SCRIPT, []).code, 2);
    assert.equal(ship("deploy").code, 2);
    assert.equal(ship("milestone", "deploy").code, 2);
  });
});

describe("resolvePhases", () => {
  test("orchestrated: canonical order, build required, plan always kept", () => {
    const { phases } = resolvePhases("orchestrated", [
      "merge",
      "build",
      "final-gates",
      "plan",
      "pr",
      "review",
      "branch",
      "fix-review"
    ]);
    assert.deepEqual(phases, [
      "plan",
      "branch",
      "build",
      "final-gates",
      "review",
      "pr",
      "fix-review",
      "merge"
    ]);
    assert.throws(
      () => resolvePhases("orchestrated", ["plan", "pr"]),
      ShipError
    );
    assert.equal(
      resolvePhases("orchestrated", ["build", "pr"]).phases[0],
      "plan"
    );
  });

  test("applies --no-pr, --no-merge and internal_review_rounds 0", () => {
    const noPr = resolvePhases("orchestrated", undefined, { noPr: true });
    assert.deepEqual(noPr.phases, [
      "plan",
      "branch",
      "build",
      "final-gates",
      "review"
    ]);
    assert.equal(noPr.skipped.merge, "--no-pr");
    assert.equal(
      resolvePhases("orchestrated", undefined, { noMerge: true }).phases.at(-1),
      "fix-review"
    );
    const noReview = resolvePhases("orchestrated", undefined, {
      reviewRounds: 0
    });
    assert.equal(noReview.phases.includes("review"), false);
    assert.match(noReview.skipped.review, /internal_review_rounds/);
    assert.equal(
      resolvePhases("orchestrated", ["plan", "build", "merge"]).skipped.merge,
      "needs the pr phase"
    );
  });

  test("inline: canonical order, implement required, wait phases need pr", () => {
    const { phases, skipped } = resolvePhases("inline", [
      "merge",
      "implement",
      "context",
      "pr",
      "branch",
      "fix-review"
    ]);
    assert.deepEqual(phases, [
      "context",
      "branch",
      "implement",
      "pr",
      "fix-review",
      "merge"
    ]);
    assert.deepEqual(skipped, {});
    const noPr = resolvePhases("inline", ["context", "implement", "merge"]);
    assert.deepEqual(noPr.phases, ["context", "implement"]);
    assert.equal(noPr.skipped.merge, "needs the pr phase");
    assert.throws(() => resolvePhases("inline", ["context", "pr"]), ShipError);
    assert.throws(() => resolvePhases("sideways"), ShipError);
  });

  test("a shared phase list gives each track its own phases", () => {
    const all = [
      "plan",
      "context",
      "branch",
      "implement",
      "build",
      "review",
      "pr",
      "fix-review",
      "merge"
    ];
    assert.equal(resolvePhases("inline", all).phases.includes("build"), false);
    assert.equal(
      resolvePhases("orchestrated", all).phases.includes("implement"),
      false
    );
  });
});

describe("init", () => {
  test("orchestrated: creates ship.json and freezes the config", () => {
    const out = init();
    assert.equal(out.created, true);
    const s = state();
    assert.equal(s.workflow, "esp-ship");
    assert.equal(s.track, "orchestrated");
    assert.equal(s.request, "Add OAuth login");
    assert.equal(s.base_sha, git("rev-parse", "HEAD"));
    assert.equal(s.internal_review_rounds, 2);
    assert.deepEqual(s.pr_rounds, { max: 3, done: 0, commits: 0 });
    assert.equal(s.max_milestones, 12);
    assert.equal(s.max_wall_minutes, null);
    assert.equal(s.interactive, "off");
    assert.equal(s.use_worktree, false);
    assert.equal(s.config_snapshot, join(runDir, "config.snapshot.json"));
    assert.equal(s.escalated_from, null);
    assert.deepEqual(Object.keys(s.phase_status), [
      "plan",
      "branch",
      "build",
      "final-gates",
      "review",
      "pr",
      "fix-review",
      "merge"
    ]);
  });

  test("inline: the inline limits and phases", () => {
    initInline();
    const s = state();
    assert.equal(s.track, "inline");
    assert.equal(s.max_files_changed, 10);
    assert.equal(s.escalate, true);
    assert.equal(s.max_wall_minutes, null);
    assert.deepEqual(s.phases, [
      "context",
      "branch",
      "implement",
      "pr",
      "fix-review",
      "merge"
    ]);
    assert.ok(existsSync(join(runDir, "config.snapshot.json")));
  });

  test("reads the config and the flags", () => {
    userConfig({
      ship: {
        internal_review_rounds: 1,
        worktree: true,
        inline: { max_files_changed: 3, escalate: false },
        phases: ["context", "implement", "build", "review", "pr", "merge"]
      },
      "fix-review": { max_rounds: 5 }
    });
    init("--no-merge", "--interactive", "plan", "--max-rounds", "2");
    const s = state();
    assert.equal(s.internal_review_rounds, 1);
    assert.equal(s.use_worktree, true);
    assert.equal(s.pr_rounds.max, 2);
    assert.equal(s.interactive, "plan");
    assert.equal(s.phase_status.merge, "skipped");
    assert.equal(s.builder_model, null);
    assert.deepEqual(s.flags, {
      no_pr: false,
      no_merge: true,
      parallel: false,
      draft: false
    });
    assert.equal("pr_draft_until_reviewed" in s, false);
    rmSync(join(runDir, "ship.json"));
    init("--model", "sonnet", "--parallel", "--draft");
    const flagged = state();
    assert.equal(flagged.builder_model, "sonnet");
    assert.equal(flagged.flags.parallel, true);
    assert.equal(flagged.flags.draft, true);
    examplePlan();
    for (const p of ["plan", "branch", "build", "final-gates", "review"])
      ship("phase", p, "--status", "done");
    assert.equal(ship("next").json().draft, true);
    rmSync(join(runDir, "ship.json"));
    initInline("--no-merge");
    const light = state();
    assert.equal(light.max_files_changed, 3);
    assert.equal(light.escalate, false);
    assert.deepEqual(light.phases, ["context", "implement", "pr"]);
    assert.equal(light.phase_status.branch, "skipped");
    assert.equal(light.phase_status.merge, "skipped");
  });

  test("is idempotent and validates its options", () => {
    assert.equal(ship("init", "--project-dir", repo).code, 2);
    const bad = (...extra) =>
      ship("init", "--request", "x", "--project-dir", repo, ...extra).code;
    assert.equal(bad("--interactive", "sometimes"), 2);
    assert.equal(bad("--track", "sideways"), 2);
    assert.equal(bad("--base-sha", "nope"), 2);
    assert.equal(bad("--model", "gpt"), 2);
    assert.equal(ship("init", "--resume").code, 2);
    init();
    const again = ship("init");
    assert.equal(again.code, 0);
    assert.equal(again.json().created, false);
    assert.equal(again.json().request, "Add OAuth login");
  });
});

describe("init: adoption, merge policy, checks and parent run", () => {
  const finishUntil = (target) => {
    for (const p of state().phases) {
      if (p === target) return;
      assert.equal(ship("phase", p, "--status", "done").code, 0);
    }
  };

  test("resolvePhases: adoption keeps branch and the wait phases", () => {
    const { phases, skipped } = resolvePhases("inline", undefined, {
      adopt: true
    });
    assert.deepEqual(phases, ["branch", "fix-review", "merge"]);
    for (const p of ["context", "implement", "pr"])
      assert.equal(skipped[p], "--pr: adopted pull request");
    // The core phase check is waived, and the wait phases need no pr phase.
    assert.deepEqual(
      resolvePhases("inline", ["branch", "fix-review", "merge"], {
        adopt: true
      }).phases,
      ["branch", "fix-review", "merge"]
    );
    assert.throws(
      () => resolvePhases("orchestrated", undefined, { adopt: true }),
      ShipError
    );
    const none = resolvePhases("inline", undefined, { mergePolicy: "none" });
    assert.equal(none.skipped.merge, "--merge-policy none");
    assert.equal(
      resolvePhases("inline", undefined, { mergePolicy: "human" }).phases.at(
        -1
      ),
      "merge"
    );
    assert.throws(
      () => resolvePhases("inline", undefined, { mergePolicy: "later" }),
      ShipError
    );
  });

  test("--pr adopts the pull request on the inline track", () => {
    const out = ship(
      "init",
      "--pr",
      PR,
      "--base",
      "main",
      "--project-dir",
      repo
    );
    assert.equal(out.code, 0, out.stderr);
    const s = state();
    assert.equal(s.track, "inline");
    assert.equal(s.pr, PR);
    assert.equal(s.adopted_pr, true);
    assert.equal(s.request, `Adopt ${PR}`);
    assert.deepEqual(s.phases, ["branch", "fix-review", "merge"]);
    for (const p of ["context", "implement", "pr"]) {
      assert.equal(s.phase_status[p], "skipped");
      assert.equal(s.skipped_phases[p], "--pr: adopted pull request");
    }
    assert.equal(runJson().pr, PR);
    const next = ship("next").json();
    assert.equal(next.phase, "branch");
    assert.equal(next.pr, PR);
    // An adopted run cannot move to the orchestrated track.
    assert.notEqual(
      ship(
        "switch-track",
        "--to",
        "orchestrated",
        "--trigger",
        "files",
        "--reason",
        "x"
      ).code,
      0
    );
  });

  test("--pr validates its value and its combinations", () => {
    const bad = (...extra) =>
      ship("init", "--request", "x", "--project-dir", repo, ...extra).code;
    assert.equal(bad("--pr", "42"), 2);
    assert.equal(bad("--pr", "https://github.com/o/r/issues/7"), 2);
    assert.equal(bad("--pr", PR, "--track", "orchestrated"), 2);
    assert.equal(bad("--pr", PR, "--no-pr"), 2);
    assert.equal(existsSync(join(runDir, "ship.json")), false);
    assert.equal(existsSync(join(runDir, "config.snapshot.json")), false);
    // A run that is not adopted does not return the pr on the branch phase.
    initInline();
    assert.equal(state().adopted_pr, false);
    assert.equal("pr" in ship("next").json(), false);
  });

  test("--merge-policy: none skips the merge, human is passed to next", () => {
    initInline("--merge-policy", "none");
    let s = state();
    assert.equal(s.merge_policy, "none");
    assert.equal(s.merge_policy_source, "operator");
    assert.equal(s.phase_status.merge, "skipped");
    assert.equal(s.skipped_phases.merge, "--merge-policy none");
    rmSync(join(runDir, "ship.json"));
    initInline("--merge-policy", "human");
    s = state();
    assert.equal(s.phase_status.merge, "pending");
    finishUntil("merge");
    const next = ship("next").json();
    assert.equal(next.phase, "merge");
    assert.equal(next.merge_policy, "human");
    assert.equal(next.checks, "required");
    rmSync(join(runDir, "ship.json"));
    assert.equal(
      ship(
        "init",
        "--request",
        "x",
        "--project-dir",
        repo,
        "--merge-policy",
        "later"
      ).code,
      2
    );
    assert.equal(existsSync(join(runDir, "ship.json")), false);
  });

  test("--merge-policy defaults to ship.merge_policy", () => {
    init();
    assert.equal(state().merge_policy, "auto");
    assert.equal(state().checks, "required");
    assert.equal(state().parent_run, null);
    rmSync(join(runDir, "ship.json"));
    rmSync(join(runDir, "config.snapshot.json"));
    userConfig({ ship: { merge_policy: "none" } });
    initInline();
    const s = state();
    assert.equal(s.merge_policy, "none");
    assert.equal(s.merge_policy_source, "policy");
    assert.equal(s.phase_status.merge, "skipped");
  });

  test("--checks none-expected logs one decision and drops the grace period", () => {
    const bad = ship(
      "init",
      "--request",
      "x",
      "--project-dir",
      repo,
      "--checks",
      "some"
    );
    assert.equal(bad.code, 2);
    initInline("--checks", "none-expected");
    assert.equal(state().checks, "none-expected");
    const decisions = jsonl("decisions.jsonl");
    assert.equal(decisions.length, 1);
    assert.equal(decisions[0].source, "policy");
    assert.match(decisions[0].decision, /checks grace period/);
    // A second init prints the state and logs nothing more.
    assert.equal(ship("init").code, 0);
    assert.equal(jsonl("decisions.jsonl").length, 1);
    finishUntil("fix-review");
    const next = ship("next").json();
    assert.equal(next.phase, "fix-review");
    assert.equal(next.checks_grace_seconds, 0);
    rmSync(join(runDir, "ship.json"));
    initInline();
    finishUntil("fix-review");
    assert.equal("checks_grace_seconds" in ship("next").json(), false);
  });

  test("next at fix-review carries the reviewers, kept or replaced by a resume", () => {
    initInline("--reviewers", "claude");
    finishUntil("fix-review");
    assert.equal(ship("next").json().reviewers, "claude");
    assert.equal(ship("init", "--resume").json().reviewers, "claude");
    assert.equal(ship("next").json().reviewers, "claude");
    ship("init", "--resume", "--reviewers", "codex");
    assert.equal(ship("next").json().reviewers, "codex");
  });

  test("--parent-run links both runs and freezes the parent snapshot under the project config", () => {
    const created = cli(RUNS, [
      "create",
      "parent",
      "--root",
      join(tmp, "runs"),
      "--workflow",
      "esp-orchestrate",
      "--project-dir",
      repo
    ]);
    assert.equal(created.code, 0, created.stderr);
    const parentDir = created.json().run_dir;
    const parentRun = () =>
      JSON.parse(readFileSync(join(parentDir, "run.json"), "utf8"));
    userConfig({ ship: { internal_review_rounds: 0 } });
    writeFileSync(
      join(parentDir, "config.snapshot.json"),
      JSON.stringify({
        version: 1,
        ship: { merge_policy: "human", max_parallel: 5 },
        "fix-review": { max_rounds: 4 }
      })
    );
    mkdirSync(join(repo, ".esp-skills"));
    writeFileSync(
      join(repo, ".esp-skills", "config.json"),
      JSON.stringify({ version: 1, ship: { max_parallel: 2 } })
    );
    init("--parent-run", parentDir);
    const s = state();
    assert.equal(s.parent_run.id, parentRun().id);
    assert.equal(runJson().parent, parentRun().id);
    assert.deepEqual(
      parentRun().children.map((c) => c.id),
      [runJson().id]
    );
    const snapshot = JSON.parse(
      readFileSync(join(runDir, "config.snapshot.json"), "utf8")
    );
    assert.equal(snapshot.ship.merge_policy, "human");
    assert.equal(snapshot.ship.max_parallel, 2);
    assert.equal(snapshot["fix-review"].max_rounds, 4);
    // The parent snapshot takes the place of the user config.
    assert.equal(snapshot.ship.internal_review_rounds, 2);
    assert.equal(s.merge_policy, "human");
    assert.equal(s.pr_rounds.max, 4);
  });

  test("--parent-run without a parent snapshot, and a missing parent", () => {
    const created = cli(RUNS, [
      "create",
      "parent",
      "--root",
      join(tmp, "runs"),
      "--project-dir",
      repo
    ]);
    const parentDir = created.json().run_dir;
    const missing = ship(
      "init",
      "--request",
      "x",
      "--project-dir",
      repo,
      "--parent-run",
      join(tmp, "nowhere")
    );
    assert.equal(missing.code, 1);
    assert.equal(existsSync(join(runDir, "ship.json")), false);
    assert.equal(runJson().parent ?? null, null);
    userConfig({ ship: { internal_review_rounds: 1 } });
    init("--parent-run", parentDir);
    assert.equal(
      runJson().parent,
      JSON.parse(readFileSync(join(parentDir, "run.json"), "utf8")).id
    );
    // No parent snapshot: the user config is frozen as usual.
    assert.equal(state().internal_review_rounds, 1);
  });
});

describe("next and phase", () => {
  test("orchestrated: dispatches each phase with its role model", () => {
    init();
    let next = ship("next").json();
    assert.equal(next.track, "orchestrated");
    assert.equal(next.phase, "plan");
    assert.equal(next.skill, "esp-plan");
    assert.equal(next.role, "planner");
    assert.equal(next.model, "opus");
    assert.equal(next.effort, "high");
    assert.equal(next.cwd, repo);
    assert.equal(next.plan_source, "generate");
    assert.equal(ship("phase", "plan", "--status", "started").code, 0);
    assert.equal(ship("next").json().resumed, true);

    const planned = ship(
      "phase",
      "plan",
      "--status",
      "done",
      "--plan",
      examplePlan()
    ).json();
    assert.deepEqual(planned.milestones, {
      count: 2,
      max_milestones: 12,
      exceeded: false,
      action: "continue"
    });
    assert.equal(state().plan_title, "Add OAuth login");
    assert.deepEqual(state().milestones, ["M1", "M2"]);
    assert.ok(state().summary);

    next = ship("next").json();
    assert.equal(next.phase, "branch");
    assert.equal(next.model, "haiku");
    ship("phase", "branch", "--status", "done", "--branch", "feature/oauth");
    assert.equal(runJson().branch, "feature/oauth");
    next = ship("next").json();
    assert.equal(next.phase, "build");
    assert.equal(next.skill, null);
    assert.equal(next.model, null);
    assert.equal(next.milestone_loop, true);
    assert.equal(next.plan_path, join(runDir, "plan.md"));
    assert.equal(next.build_resume, false);
    writeFileSync(join(runDir, "state.json"), "{}");
    assert.equal(ship("next").json().build_resume, true);
  });

  test("orchestrated: the build always has a plan file", () => {
    init();
    assert.equal(ship("phase", "plan", "--status", "skipped").code, 2);
    assert.equal(ship("phase", "plan", "--status", "done").code, 2);
    assert.equal(ship("phase", "build", "--status", "started").code, 2);
    examplePlan();
    assert.equal(ship("next").json().plan_source, "reuse");
    const r = ship("phase", "plan", "--status", "done");
    assert.equal(r.code, 0, r.stderr);
    assert.equal(state().plan_path, join(runDir, "plan.md"));
    assert.equal(ship("phase", "build", "--status", "started").code, 0);
  });

  test("orchestrated: dispatches the review loop and the pull request phases", () => {
    init();
    examplePlan();
    for (const p of ["plan", "branch", "build", "final-gates"])
      ship("phase", p, "--status", "done");
    let next = ship("next").json();
    assert.equal(next.action, "review-gate");
    assert.equal(ship("review-gate").json().decision, "review");
    next = ship("next").json();
    assert.equal(next.phase, "review");
    assert.equal(next.sub, "review");
    assert.equal(next.loop.step, "review-1");
    writeStep(
      "review-1",
      done({
        findings: 2,
        by_severity: { critical: 0 },
        findings_path: "x.json"
      })
    );
    next = ship("next").json();
    assert.equal(next.sub, "review-fix");
    assert.equal(next.skill, "esp-fix-review");
    assert.equal(next.role, "fixer");
    assert.equal(next.loop.findings_path, "x.json");
    writeStep(
      "fix-review-1",
      done({ mode: "internal", fixed: 2, remaining: 0 })
    );
    assert.equal(ship("next").json().loop.step, "review-2");
    writeStep("review-2", done({ findings: 0 }));
    next = ship("next").json();
    assert.equal(next.action, "complete");
    ship("phase", "review", "--status", "done");
    next = ship("next").json();
    assert.equal(next.phase, "pr");
    assert.equal(next.draft, false);
    assert.equal(next.mark_ready, undefined);
    ship("phase", "pr", "--status", "done", "--pr", PR);
    assert.equal(runJson().pr, PR);
    next = ship("next").json();
    assert.equal(next.phase, "fix-review");
    assert.equal(next.rounds, 1);
    assert.equal(next.wait_step, "fix-review-wait");
    assert.equal(next.wait_checks, true);
    assert.equal(ship("phase", "await-review", "--status", "done").code, 2);
  });

  test("inline: runs every phase in the session and records the facts", () => {
    initInline();
    const first = ship("next").json();
    assert.equal(first.phase, "context");
    assert.equal(first.model, null);
    assert.equal(
      ship("phase", "context", "--status", "done", "--summary", "Adds hello()")
        .code,
      0
    );
    const sha = git("rev-parse", "HEAD");
    const branch = ship(
      "phase",
      "branch",
      "--status",
      "done",
      "--branch",
      "feature/oauth",
      "--base-sha",
      sha
    );
    assert.equal(branch.json().next, "implement");
    const c = commit("b.txt", "b\n", "Add greeting");
    ship(
      "phase",
      "implement",
      "--status",
      "done",
      "--commit",
      c,
      "--gates",
      '{"test":"pass","lint":"skipped"}'
    );
    const pr = ship("phase", "pr", "--status", "done", "--pr", PR);
    assert.equal(pr.json().next, "fix-review");
    assert.equal(ship("next").json().role, null);
    const s = state();
    assert.equal(s.summary, "Adds hello()");
    assert.equal(s.commit, c);
    assert.deepEqual(s.gates, { test: "pass", lint: "skipped" });
    assert.equal(runJson().branch, "feature/oauth");
    assert.equal(runJson().pr, PR);
    // The run dir holds only the files esp-skills reads.
    assert.deepEqual(readdirSync(runDir).sort(), [
      "config.snapshot.json",
      "run.json",
      "ship.json"
    ]);
  });

  test("rejects unknown phases, statuses and values", () => {
    initInline();
    assert.equal(ship("phase", "deploy", "--status", "done").code, 2);
    assert.equal(ship("phase", "plan", "--status", "done").code, 2);
    assert.equal(ship("phase", "pr", "--status", "pending").code, 2);
    assert.equal(
      ship("phase", "pr", "--status", "done", "--commit", "nope").code,
      2
    );
    assert.equal(
      ship("phase", "implement", "--status", "done", "--plan", "x.md").code,
      2
    );
    assert.equal(
      ship("phase", "implement", "--status", "done", "--gates", "{").code,
      2
    );
  });

  test("halts on the wall time budget", () => {
    userConfig({
      ship: { budgets: { orchestrated: { max_wall_minutes: 1 } } }
    });
    init();
    const later = cli(SCRIPT, ["next", "--run-dir", runDir], {
      ESP_RUNS_NOW: "2026-11-08T12:05:00.000Z"
    }).json();
    assert.equal(later.action, "halt");
    assert.equal(later.key, "budget");
    const budget = cli(SCRIPT, ["budget", "--run-dir", runDir], {
      ESP_RUNS_NOW: "2026-11-08T12:05:00.000Z"
    }).json();
    assert.equal(budget.exceeded, true);
  });

  test("a finished run over budget finishes instead of halting", () => {
    userConfig({
      ship: { budgets: { orchestrated: { max_wall_minutes: 1 } } }
    });
    init();
    // Every phase done, for example a merge after a long human merge wait.
    const s = state();
    for (const p of s.phases) s.phase_status[p] = "done";
    writeFileSync(join(runDir, "ship.json"), JSON.stringify(s, null, 2));
    const later = cli(SCRIPT, ["next", "--run-dir", runDir], {
      ESP_RUNS_NOW: "2026-11-09T12:00:00.000Z"
    }).json();
    assert.equal(later.action, "finish");
    assert.equal(state().halt ?? null, null);
  });
});

describe("loops", () => {
  const base = {
    internal_review_rounds: 2,
    halt_on: ["critical-security"],
    interactive: "off"
  };
  const step = (name, result) => ({ step: name, name, at: null, result });

  test("reviewLoop ends on a clean review, the last round, or a round that fixed nothing", () => {
    assert.equal(
      reviewLoop(null, { ...base, internal_review_rounds: 0 }, []).action,
      "done"
    );
    assert.equal(reviewLoop(null, base, []).step, "review-1");
    const found = step(
      "review-1",
      done({ findings: 1, by_severity: { critical: 0 } })
    );
    assert.equal(reviewLoop(null, base, [found]).action, "fix");
    assert.equal(
      reviewLoop(null, base, [step("review-1", done({ findings: 0 }))]).action,
      "done"
    );
    const nothing = reviewLoop(null, base, [
      found,
      step("fix-review-1", done({ fixed: 0, remaining: 1 }))
    ]);
    assert.equal(nothing.action, "done");
    assert.equal(nothing.remaining, 1);
    const found2 = step(
      "review-2",
      done({ findings: 1, by_severity: { critical: 0 } })
    );
    const last = reviewLoop(null, base, [
      found,
      step("fix-review-1", done({ fixed: 1 })),
      found2,
      step("fix-review-2", done({ fixed: 1, remaining: 0 }))
    ]);
    assert.equal(last.action, "done");
    assert.equal(last.exhausted, true);
  });

  test("reviewLoop targets only the fix from round 2 on", () => {
    const first = step("review-1", {
      ...done({ findings: 1, findings_path: "review-1.json" }),
      head: "a".repeat(40)
    });
    assert.equal(reviewLoop(null, base, []).target, undefined);
    const next = reviewLoop(null, base, [
      first,
      step("fix-review-1", done({ fixed: 1 }))
    ]);
    assert.equal(next.step, "review-2");
    assert.equal(next.target, `${"a".repeat(40)}..HEAD`);
    assert.equal(next.answered_findings, "review-1.json");
  });

  test("reviewLoop reviews the whole branch again after a fix that left items", () => {
    const first = step("review-1", {
      ...done({
        findings: 2,
        findings_path: "review-1.json",
        by_severity: { critical: 1 }
      }),
      head: "a".repeat(40)
    });
    const next = reviewLoop(null, base, [
      first,
      step("fix-review-1", done({ fixed: 1, remaining: 1 }))
    ]);
    assert.equal(next.step, "review-2");
    assert.equal(next.target, undefined);
    assert.equal(next.answered_findings, undefined);
    assert.equal(next.open_findings, "review-1.json");
  });

  test("reviewLoop reruns an unfinished round recorded before a resume", () => {
    const entry = {
      ...step("review-1", { status: "awaiting-human", summary: "q" }),
      at: "2026-11-10T09:00:00.000Z"
    };
    assert.equal(reviewLoop(null, base, [entry]).action, "stop");
    const later = "2026-11-10T10:00:00.000Z";
    const rerun = reviewLoop(null, { ...base, resumed_at: later }, [entry]);
    assert.equal(rerun.action, "review");
    assert.equal(rerun.step, "review-1");
    const earlier = "2026-11-10T08:00:00.000Z";
    assert.equal(
      reviewLoop(null, { ...base, resumed_at: earlier }, [entry]).action,
      "stop"
    );
  });

  test("reviewLoop reviews again after a resume lifts a critical-security halt", () => {
    const critical = {
      ...step("review-1", done({ findings: 1, by_severity: { critical: 1 } })),
      at: "2026-11-10T09:00:00.000Z"
    };
    const fix = {
      ...step("fix-review-1", done({ fixed: 0, remaining: 1 })),
      at: "2026-11-10T09:30:00.000Z"
    };
    const one = { ...base, internal_review_rounds: 1 };
    assert.equal(reviewLoop(null, one, [critical, fix]).action, "halt");
    const lifted = { ...one, review_rerun_at: "2026-11-10T10:00:00.000Z" };
    const rerun = reviewLoop(null, lifted, [critical, fix]);
    assert.equal(rerun.action, "review");
    assert.equal(rerun.step, "review-2");
    // The fresh round halts again when critical findings remain.
    const again = reviewLoop(null, lifted, [
      critical,
      fix,
      {
        ...step(
          "review-2",
          done({ findings: 1, by_severity: { critical: 1 } })
        ),
        at: "2026-11-10T10:10:00.000Z"
      },
      {
        ...step("fix-review-2", done({ fixed: 0, remaining: 1 })),
        at: "2026-11-10T10:20:00.000Z"
      }
    ]);
    assert.equal(again.action, "halt");
  });

  test("reviewLoop halts on critical findings left, and stops on a failed step", () => {
    const critical = step(
      "review-1",
      done({ findings: 1, by_severity: { critical: 1 } })
    );
    const one = { ...base, internal_review_rounds: 1 };
    const halted = reviewLoop(null, one, [
      critical,
      step("fix-review-1", done({ fixed: 0, remaining: 1 }))
    ]);
    assert.equal(halted.action, "halt");
    assert.equal(halted.key, "critical-security");
    assert.equal(
      reviewLoop(null, { ...one, halt_on: [] }, [
        critical,
        step("fix-review-1", done({ fixed: 0, remaining: 1 }))
      ]).action,
      "done"
    );
    assert.equal(
      reviewLoop(null, base, [
        step("review-1", { status: "failed", summary: "x" })
      ]).action,
      "stop"
    );
  });

  test("prLoopAction rounds: wait, fix, wait again while commits are pushed", () => {
    const s = {
      pr_rounds: { max: 2, done: 0, commits: 0 },
      interactive: "off"
    };
    assert.equal(prLoopAction(s, "wait", done()).action, "fix");
    assert.equal(prLoopAction(s, "wait", null).action, "wait");
    const timedOut = prLoopAction(s, "wait", {
      status: "awaiting-human",
      summary: "t"
    });
    assert.equal(timedOut.action, "fix");
    assert.equal(timedOut.timed_out, true);
    const held = prLoopAction(s, "wait", {
      status: "awaiting-human",
      summary: "t",
      outputs: { checks: { failing: [], held: [{ name: "CI", url: "u" }] } }
    });
    assert.equal(held.action, "stop");
    assert.match(held.reason, /waiting for an approval/);
    assert.equal(
      prLoopAction({ ...s, interactive: "all" }, "wait", {
        status: "awaiting-human",
        summary: "t"
      }).action,
      "stop"
    );
    const pushed = prLoopAction(
      s,
      "fix",
      done({ rounds: 1, commits: ["a"], open: 0 })
    );
    assert.equal(pushed.action, "wait");
    assert.deepEqual(pushed.update, { done: 1, commits: 1 });
    // A fixer spawned with --max-rounds 1 reports its own limit as exhausted.
    assert.equal(
      prLoopAction(
        s,
        "fix",
        done({ rounds: 1, max_rounds: 1, exhausted: true, commits: ["a"] })
      ).action,
      "wait"
    );
    const quiet = prLoopAction(
      { ...s, pr_rounds: { max: 2, done: 1, commits: 1 } },
      "fix",
      done({ rounds: 2, commits: ["a"], open: 0 })
    );
    assert.equal(quiet.action, "merge");
    const open = prLoopAction(
      s,
      "fix",
      done({ rounds: 1, commits: [], open: 2 })
    );
    assert.equal(open.action, "stop");
    assert.equal(open.status, "awaiting-human");
    assert.equal(
      prLoopAction(
        { ...s, pr_rounds: { max: 1, done: 0, commits: 0 } },
        "fix",
        done({ rounds: 1, commits: ["a"] })
      ).action,
      "merge"
    );
  });

  test("prLoopAction passes the failing checks of the wait to the fix round", () => {
    const s = {
      pr_rounds: { max: 2, done: 0, commits: 0 },
      interactive: "off"
    };
    const checks = { failing: ["ci"], pending: [], passing: ["lint"] };
    const fix = prLoopAction(s, "wait", done({ checks }));
    assert.equal(fix.action, "fix");
    assert.deepEqual(fix.failing_checks, ["ci"]);
    assert.equal(prLoopAction(s, "wait", done()).failing_checks, undefined);
    const timedOut = prLoopAction(s, "wait", {
      status: "awaiting-human",
      summary: "t",
      outputs: { checks }
    });
    assert.equal(timedOut.action, "fix");
    assert.equal(timedOut.timed_out, true);
    assert.deepEqual(timedOut.failing_checks, ["ci"]);
  });

  test("pr-loop --after wait: a closed pull request stops, a headless timeout fixes", () => {
    init();
    writeStep("fix-review-wait", {
      status: "failed",
      summary: "Pull request #7 is closed"
    });
    let out = ship("pr-loop", "--after", "wait").json();
    assert.equal(out.action, "stop");
    assert.equal(out.status, "failed");
    assert.equal(state().stop.status, "failed");
    rmSync(join(runDir, "ship.json"), { force: true });
    init();
    writeStep("fix-review-wait", {
      status: "awaiting-human",
      summary: "Timed out",
      outputs: { checks: { failing: [], pending: ["ci"], passing: [] } }
    });
    out = ship("pr-loop", "--after", "wait").json();
    assert.equal(out.action, "fix");
    assert.equal(out.timed_out, true);
    assert.equal(state().stop ?? null, null);
    assert.equal(ship("pr-loop", "--after", "await").code, 2);
  });

  test("pr-loop --after wait logs one medium-risk decision per absent reviewer", () => {
    init();
    const wait = done({
      reviewers: { claude: "absent", codex: "reviewed" },
      completed: ["codex"],
      pending: [],
      absent: ["claude"],
      absent_minutes: 10
    });
    writeStep("fix-review-wait", wait);
    const out = ship("pr-loop", "--after", "wait").json();
    assert.equal(out.action, "fix");
    assert.deepEqual(out.absent, ["claude"]);
    // A later round with the same absent reviewer logs nothing new.
    writeStep("fix-review-wait", wait);
    ship("pr-loop", "--after", "wait");
    const absent = jsonl("decisions.jsonl").filter(
      (d) => d.phase === "fix-review-wait"
    );
    assert.equal(absent.length, 1);
    assert.equal(absent[0].source, "policy");
    assert.equal(absent[0].risk, "medium");
    assert.equal(
      absent[0].decision,
      "Did not wait for claude: no activity after 10 min"
    );
    writeStep("fix-review-wait", done({ reviewers: { codex: "reviewed" } }));
    assert.equal(ship("pr-loop", "--after", "wait").json().absent, undefined);
  });

  test("pr-loop records the rounds and the stop, on both tracks", () => {
    for (const track of ["orchestrated", "inline"]) {
      rmSync(join(runDir, "ship.json"), { force: true });
      init("--track", track);
      writeStep(
        "fix-review",
        done({ mode: "pr", rounds: 1, commits: ["a"], open: 1 })
      );
      const out = ship("pr-loop", "--after", "fix").json();
      assert.equal(out.action, "stop");
      assert.equal(state().pr_rounds.done, 1);
      assert.equal(state().stop.status, "awaiting-human");
      assert.equal(ship("next").json().action, "finish");
    }
  });

  const blockedMerge = (conditions = { checks: "fail" }, outcome = "blocked") =>
    writeStep("merge", {
      status: "awaiting-human",
      summary: "Did not merge",
      outputs: { outcome, conditions, failing: ["ci: test"] }
    });
  const failingWait = () =>
    writeStep(
      "fix-review-wait",
      done({ checks: { failing: ["test"], pending: [], passing: [] } })
    );
  const fixRound = (n) =>
    writeStep(
      "fix-review",
      done({ rounds: n, commits: Array.from({ length: n }, (_, i) => `c${i}`) })
    );
  const toMerge = () => {
    for (const p of state().phases) {
      if (p === "merge") break;
      const facts =
        p === "branch"
          ? ["--branch", "feature/oauth"]
          : p === "pr"
            ? ["--pr", PR]
            : [];
      assert.equal(ship("phase", p, "--status", "done", ...facts).code, 0, p);
    }
  };
  const afterMerge = () => ship("pr-loop", "--after", "merge").json();

  test("pr-loop --after merge: two attempts on a failing check, then a stop; a resume gives two more", () => {
    initInline("--max-rounds", "1");
    assert.equal(afterMerge().action, "merge");
    toMerge();
    const attempt = (round) => {
      failingWait();
      const fix = ship("pr-loop", "--after", "wait").json();
      assert.equal(fix.action, "fix");
      assert.equal(fix.round, round);
      fixRound(round);
      assert.equal(ship("pr-loop", "--after", "fix").json().action, "merge");
      ship("phase", "fix-review", "--status", "done");
      blockedMerge();
    };
    attempt(1);
    const repair = afterMerge();
    assert.equal(repair.action, "repair");
    assert.equal(repair.attempt, 2);
    assert.deepEqual(repair.failing, ["ci: test"]);
    assert.equal(ship("next").json().phase, "fix-review");
    // The round of a repair is counted once: by the merge, not by its wait.
    attempt(2);
    const stopped = afterMerge();
    assert.equal(stopped.action, "stop");
    assert.equal(stopped.status, "awaiting-human");
    assert.match(stopped.reason, /after 2 fix attempt/);
    assert.equal(ship("next").json().action, "finish");

    ship("init", "--resume");
    assert.equal(state().stop, null);
    assert.equal(ship("next").json().phase, "fix-review");
    attempt(3);
    assert.equal(afterMerge().action, "repair");
    attempt(4);
    assert.equal(afterMerge().action, "stop");
  });

  test("pr-loop --after merge: only what a fix clears reopens the rounds", () => {
    const outcome = (conditions, name) => {
      rmSync(join(runDir, "ship.json"), { force: true });
      initInline();
      toMerge();
      blockedMerge(conditions, name);
      return afterMerge().action;
    };
    assert.equal(outcome({ threads: "fail" }), "repair");
    assert.equal(outcome({ "changes-requested": "fail" }), "repair");
    assert.equal(outcome({ draft: "fail", checks: "fail" }), "stop");
    assert.equal(outcome({}, "conflict"), "stop");
    assert.equal(outcome({}, "protected"), "stop");
    writeStep("merge", { status: "merged", summary: "Merged" });
    assert.equal(afterMerge().action, "done");
  });

  test("--resume --project-dir follows the branch to another worktree", () => {
    initInline();
    git("checkout", "-q", "-b", "feature/moved");
    ship("phase", "branch", "--status", "done", "--branch", "feature/moved");
    const other = join(tmp, "other worktree");
    git("checkout", "-q", "--detach");
    git("worktree", "add", "-q", "--detach", other);
    const resume = () =>
      ship("init", "--resume", "--project-dir", other).json().project_dir;
    // Not on the branch of the run: the run stays where it was.
    assert.notEqual(resume(), other);
    spawnSync("git", ["switch", "-q", "feature/moved"], { cwd: other });
    assert.equal(resume(), other);
  });
});

describe("helpers", () => {
  test("phaseModel, prOptions, milestoneBudget and budgetCheck", () => {
    const config = {
      defaults: {
        models: {
          planner: { model: "opus", effort: "high" },
          mechanical: { model: "haiku" }
        }
      }
    };
    assert.deepEqual(phaseModel(config, "plan"), {
      role: "planner",
      model: "opus",
      effort: "high"
    });
    assert.deepEqual(phaseModel(config, "merge"), {
      role: "fixer",
      model: "inherit"
    });
    assert.deepEqual(phaseModel(config, "final-gates"), {
      role: null,
      model: null
    });
    assert.deepEqual(phaseModel(config, "branch", "inline"), {
      role: null,
      model: null
    });
    assert.deepEqual(prOptions({ flags: {} }, { pr: { draft: true } }), {
      draft: true
    });
    assert.deepEqual(prOptions({ flags: { draft: true } }, {}), {
      draft: true
    });
    assert.deepEqual(prOptions({ flags: {} }, {}), { draft: false });
    const big = {
      milestones: ["M1", "M2", "M3"],
      max_milestones: 2,
      halt_on: ["budget"]
    };
    assert.equal(milestoneBudget(big).action, "halt");
    assert.equal(
      milestoneBudget({ ...big, halt_on: [] }).action,
      "continue-over-budget"
    );
    const s = {
      created_at: "2026-11-08T10:00:00.000Z",
      max_wall_minutes: 60,
      halt_on: ["budget"]
    };
    const at = new Date("2026-11-08T11:30:00.000Z");
    assert.deepEqual(budgetCheck(s, at), {
      elapsed_minutes: 90,
      max_wall_minutes: 60,
      exceeded: true,
      action: "halt"
    });
    assert.equal(
      budgetCheck({ ...s, halt_on: [] }, at).action,
      "continue-over-budget"
    );
    // A resume restarts the budget.
    assert.equal(
      budgetCheck({ ...s, budget_started_at: "2026-11-08T10:45:00.000Z" }, at)
        .action,
      "continue"
    );
    assert.equal(
      budgetCheck(s, new Date("2026-11-08T10:30:00.000Z")).action,
      "continue"
    );
    assert.equal(
      budgetCheck({ ...s, max_wall_minutes: null }, at).exceeded,
      false
    );
  });

  test("shipSettings reads ship.*, then defaults", () => {
    assert.equal(shipSettings({}, "inline").max_wall_minutes, null);
    assert.equal(shipSettings({}).max_wall_minutes, null);
    assert.equal(shipSettings({}).parallel, "auto");
    assert.equal(shipSettings({}).max_parallel, 3);
    const config = {
      ship: {
        internal_review_rounds: 3,
        inline: { max_files_changed: 6, escalate: false },
        budgets: { inline: { max_wall_minutes: 30 } },
        max_retries_per_milestone: 1,
        parallel: "on",
        gates: { lint: "x" },
        phases: ["plan", "build", "pr", "fix-review"]
      }
    };
    const settings = shipSettings(config);
    assert.equal(settings.internal_review_rounds, 3);
    assert.equal(settings.max_files_changed, 6);
    assert.equal(settings.escalate, false);
    assert.equal(shipSettings(config, "inline").max_wall_minutes, 30);
    assert.equal(settings.max_wall_minutes, null);
    assert.equal(settings.max_retries_per_milestone, 1);
    assert.equal(settings.parallel, "on");
    assert.deepEqual(settings.gates, { lint: "x" });
    assert.deepEqual(settings.phases, ["plan", "build", "pr", "fix-review"]);
    assert.equal(shipSettings({ ship: { parallel: "off" } }).parallel, "off");
    assert.equal(shipSettings({ ship: { max_parallel: 2 } }).max_parallel, 2);
  });
});

describe("inline limits", () => {
  test("scope counts tracked and untracked changes", () => {
    userConfig({ ship: { inline: { max_files_changed: 2 } } });
    initInline();
    writeFileSync(join(repo, "a.txt"), "changed\n");
    writeFileSync(join(repo, "b.txt"), "new\n");
    const ok = ship("scope").json();
    assert.deepEqual(ok.files, ["a.txt", "b.txt"]);
    assert.equal(ok.exceeded, false);
    assert.equal(ok.action, "continue");
    writeFileSync(join(repo, "c.txt"), "new\n");
    const over = ship("scope").json();
    assert.equal(over.count, 3);
    assert.equal(over.action, "escalate");
    assert.equal(ship("scope", "--estimate", "5").json().action, "escalate");
    assert.equal(ship("scope", "--estimate", "1").json().action, "continue");
    assert.equal(ship("scope", "--estimate", "-1").code, 2);
  });

  test("scopeCheck continues over the limit when escalation is off", () => {
    const s = { max_files_changed: 1, escalate: false };
    assert.equal(scopeCheck(s, ["a", "b"]).action, "continue-over-limit");
  });

  test("the second gate failure escalates, or halts without escalation", () => {
    initInline();
    assert.equal(
      ship("gate-failure", "--reason", "test failed").json().action,
      "retry"
    );
    const second = ship("gate-failure", "--reason", "test failed").json();
    assert.equal(second.gate_failures, 2);
    assert.equal(second.action, "escalate");
    assert.deepEqual(state().gate_failure_reasons, [
      "test failed",
      "test failed"
    ]);
    assert.equal(
      gateFailureAction({
        gate_failures: 2,
        gate_failure_limit: 2,
        escalate: false
      }),
      "halt"
    );
  });
});

describe("switch-track", () => {
  test("moves an inline run to the orchestrated track in place", () => {
    initInline("--plan-source", "none");
    ship("phase", "context", "--status", "done");
    ship("phase", "branch", "--status", "done", "--branch", "feature/oauth");
    ship("phase", "implement", "--status", "started");
    writeFileSync(join(repo, "a.txt"), "changed\n");
    writeFileSync(join(repo, "new.txt"), "new\n");
    const r = ship(
      "switch-track",
      "--to",
      "orchestrated",
      "--trigger",
      "files",
      "--reason",
      "touches 14 files"
    );
    assert.equal(r.code, 0, r.stderr);
    const out = r.json();
    assert.equal(out.track, "orchestrated");
    assert.equal(out.next, "plan");
    assert.deepEqual(out.files, ["a.txt", "new.txt"]);
    const s = state();
    assert.equal(s.track, "orchestrated");
    assert.equal(s.branch, "feature/oauth");
    assert.equal(s.phase_status.branch, "done");
    assert.equal(s.phase_status.plan, "pending");
    assert.equal(s.phase_status.implement, undefined);
    assert.equal(s.max_wall_minutes, null);
    assert.equal(s.escalated_from.trigger, "files");
    assert.equal(s.track_history[0].phase_status.implement, "started");
    // The uncommitted work stays in the tree, with no stash.
    assert.match(git("status", "--porcelain"), /new\.txt/);
    assert.equal(git("stash", "list"), "");
    const [decision] = jsonl("decisions.jsonl");
    assert.equal(decision["x-esp-escalation"], "files");
    assert.equal(decision.phase, "implement");
    assert.equal(decision.source, "policy");
    assert.equal(s.escalated_from.decision, decision.id);
    const next = ship("next").json();
    assert.equal(next.phase, "plan");
    assert.equal(next.role, "planner");
    // The inline-only plan source is replaced by one the plan phase handles.
    assert.equal(s.plan_source, "generate");
    assert.equal(next.plan_source, "generate");
    const block = ship("outcome").json();
    assert.equal(block.outputs.track, "orchestrated");
    assert.equal(block.outputs.escalated_from.trigger, "files");
    assert.equal(block.outputs.track_history.length, 1);
    // Only inline -> orchestrated, once.
    assert.equal(
      ship("switch-track", "--trigger", "files", "--reason", "again").code,
      1
    );
  });

  test("validates its arguments", () => {
    initInline();
    assert.equal(
      ship("switch-track", "--trigger", "mood", "--reason", "x").code,
      2
    );
    assert.equal(ship("switch-track", "--trigger", "files").code, 2);
    assert.equal(
      ship(
        "switch-track",
        "--to",
        "inline",
        "--trigger",
        "files",
        "--reason",
        "x"
      ).code,
      2
    );
    // There is no escalate command: an inline run always switches in place.
    assert.equal(
      ship("escalate", "--trigger", "files", "--reason", "x").code,
      2
    );
    const design = ship(
      "switch-track",
      "--trigger",
      "design",
      "--reason",
      "two storage designs"
    );
    assert.equal(design.code, 0, design.stderr);
    assert.equal(jsonl("decisions.jsonl")[0].source, "agent");
    assert.equal(jsonl("decisions.jsonl")[0].phase, "context");
  });
});

describe("worktree", () => {
  test("creates the task worktree under worktrees.root and records it", () => {
    userConfig({ worktrees: { root: join(tmp, "worktrees") } });
    init("--base-sha", git("rev-parse", "HEAD"));
    assert.equal(ship("worktree").code, 2);
    const out = ship(
      "worktree",
      "--branch",
      "feature/oauth-wt",
      "--from",
      "main"
    );
    assert.equal(out.code, 0, out.stderr);
    const { path, created } = out.json();
    assert.equal(created, true);
    assert.ok(existsSync(join(path, "a.txt")));
    assert.equal(state().worktree, path);
    assert.equal(state().project_dir, path);
    assert.equal(ship("next").json().cwd, path);
    assert.equal(
      ship("worktree", "--branch", "feature/oauth-wt").json().created,
      false
    );
    git("worktree", "remove", "--force", path);
  });
});

describe("stop, halt and resume", () => {
  test("halt logs a Halt decision and skips the remaining phases", () => {
    init();
    const out = ship(
      "halt",
      "--key",
      "scope-change",
      "--reason",
      "the plan changes the public API"
    );
    assert.equal(out.code, 0, out.stderr);
    const block = JSON.parse(out.stdout);
    assert.equal(block.status, "halted");
    assert.equal(block.halt.key, "scope-change");
    assert.deepEqual(block.blockers, [
      "scope-change: the plan changes the public API"
    ]);
    const [decision] = jsonl("decisions.jsonl");
    assert.equal(decision["x-esp-class"], "Halt");
    assert.equal(decision.risk, "high");
    assert.match(decision.rationale, /^Halt: scope-change/);
    assert.equal(state().phase_status.merge, "skipped");
    assert.equal(ship("next").json().action, "finish");
    const outcome = ship("outcome");
    assert.equal(outcome.code, 0);
    assert.equal(JSON.parse(outcome.stdout).status, "halted");
    assert.equal(ship("halt", "--key", "boredom", "--reason", "x").code, 2);
    assert.equal(ship("halt", "--key", "budget").code, 2);
  });

  test("a recorded stop sets the status and the blockers", () => {
    init();
    writeStep("build", done());
    assert.equal(ship("stop", "--status", "bogus", "--reason", "x").code, 2);
    ship(
      "stop",
      "--status",
      "awaiting-human",
      "--reason",
      "2 review items open"
    );
    const out = ship("outcome");
    assert.equal(out.code, 0);
    const block = JSON.parse(out.stdout);
    assert.equal(block.status, "awaiting-human");
    assert.deepEqual(block.blockers, ["2 review items open"]);
  });

  test("a resume lifts an awaiting-human stop and restores the unfinished phases", () => {
    init();
    ship("phase", "plan", "--status", "done", "--plan", examplePlan());
    ship("phase", "branch", "--status", "started");
    ship("stop", "--status", "awaiting-human", "--reason", "open question");
    assert.equal(JSON.parse(ship("next").stdout).action, "finish");
    assert.equal(JSON.parse(ship("init").stdout).stop.status, "awaiting-human");
    const resumed = JSON.parse(ship("init", "--resume").stdout);
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.stop, null);
    assert.equal(resumed.phase_status.plan, "done");
    assert.equal(resumed.phase_status.branch, "started");
    const next = JSON.parse(ship("next").stdout);
    assert.equal(next.action, "run");
    assert.equal(next.phase, "branch");
    assert.equal(next.resumed, true);
  });

  test("a resume keeps --model and --parallel, or replaces them when given", () => {
    init("--model", "haiku");
    ship("stop", "--status", "awaiting-human", "--reason", "open question");
    let resumed = ship("init", "--resume").json();
    assert.equal(resumed.builder_model, "haiku");
    assert.equal(resumed.flags.parallel, false);
    ship("stop", "--status", "awaiting-human", "--reason", "again");
    resumed = ship("init", "--resume", "--model", "opus", "--parallel").json();
    assert.equal(resumed.builder_model, "opus");
    assert.equal(resumed.flags.parallel, true);
    assert.equal(ship("init", "--resume", "--model", "gpt").code, 2);
  });

  test("a resume with --reviewers replaces the recorded reviewers", () => {
    init("--reviewers", "claude");
    ship("stop", "--status", "awaiting-human", "--reason", "open question");
    assert.equal(ship("init", "--resume").json().reviewers, "claude");
    const resumed = ship("init", "--resume", "--reviewers", "codex").json();
    assert.equal(resumed.reviewers, "codex");
    assert.equal(state().reviewers, "codex");
  });

  test("a resume lifts a failed stop and restores its unfinished phases", () => {
    init();
    ship("phase", "plan", "--status", "done", "--plan", examplePlan());
    ship("phase", "branch", "--status", "started");
    ship("stop", "--status", "failed", "--reason", "broken");
    const out = ship("init", "--resume").json();
    assert.equal(out.resumed, true);
    assert.deepEqual(out.lifted, [{ status: "failed", reason: "broken" }]);
    assert.equal(out.stop, null);
    assert.equal(out.phase_status.branch, "started");
    assert.equal(ship("next").json().phase, "branch");
    assert.ok(
      jsonl("decisions.jsonl").some(
        (d) => d.decision === "Lift the failed stop and resume"
      )
    );
  });

  test("a resume lifts a halt and restores the phases it skipped", () => {
    init();
    ship("phase", "plan", "--status", "done", "--plan", examplePlan());
    ship("phase", "branch", "--status", "started");
    ship("halt", "--key", "gates-exhausted", "--reason", "M2 still fails");
    assert.deepEqual(state().halt.unfinished, {
      branch: "started",
      build: "pending",
      "final-gates": "pending",
      review: "pending",
      pr: "pending",
      "fix-review": "pending",
      merge: "pending"
    });
    assert.equal(ship("next").json().action, "finish");
    const out = ship("init", "--resume").json();
    assert.equal(out.resumed, true);
    assert.deepEqual(out.lifted, [
      { status: "halted", key: "gates-exhausted", reason: "M2 still fails" }
    ]);
    assert.equal(out.halt, null);
    assert.equal(out.phase_status.branch, "started");
    assert.equal(out.phase_status.merge, "pending");
    const next = ship("next").json();
    assert.equal(next.action, "run");
    assert.equal(next.phase, "branch");
    const outcome = ship("outcome").json();
    assert.notEqual(outcome.status, "halted");
  });

  test("a resume of a critical-security halt schedules a fresh review", () => {
    init();
    ship("halt", "--key", "critical-security", "--reason", "1 critical left");
    assert.equal(state().review_rerun_at, undefined);
    const out = ship("init", "--resume").json();
    assert.equal(out.review_rerun_at, NOW);
  });

  test("a resume restores a halt recorded without its unfinished phases", () => {
    init();
    ship("phase", "plan", "--status", "done", "--plan", examplePlan());
    ship("halt", "--key", "budget", "--reason", "over");
    // A halt written before halts kept their unfinished phases.
    const s = state();
    delete s.halt.unfinished;
    s.skipped_phases = { review: "review mode pr" };
    s.phase_status.review = "skipped";
    writeFileSync(join(runDir, "ship.json"), JSON.stringify(s));
    const out = ship("init", "--resume").json();
    assert.equal(out.phase_status.plan, "done");
    assert.equal(out.phase_status.branch, "pending");
    assert.equal(out.phase_status.review, "skipped");
    assert.equal(out.phase_status.merge, "pending");
  });

  test("a resume restarts the wall-time budget", () => {
    init();
    ship("phase", "plan", "--status", "done", "--plan", examplePlan());
    // The session died (a usage limit) and the run resumes 9 hours later.
    const later = { ESP_RUNS_NOW: "2026-11-08T21:00:00.000Z" };
    const run = (...args) => cli(SCRIPT, [...args, "--run-dir", runDir], later);
    const resumed = run("init", "--resume").json();
    assert.equal(resumed.resumed, false);
    assert.deepEqual(resumed.interrupted, { since: NOW, idle_minutes: 540 });
    assert.equal(state().budget_started_at, "2026-11-08T21:00:00.000Z");
    const next = run("next").json();
    assert.equal(next.action, "run");
    assert.equal(next.budget.elapsed_minutes, 0);
    assert.equal(
      jsonl("decisions.jsonl").at(-1).decision,
      "Restart the wall-time budget (540 min used before the resume)"
    );
    // A budget halt resumes with the full budget again.
    run("halt", "--key", "budget", "--reason", "over");
    const at = "2026-11-09T09:00:00.000Z";
    const env = { ESP_RUNS_NOW: at };
    const halted = cli(
      SCRIPT,
      ["init", "--resume", "--run-dir", runDir],
      env
    ).json();
    assert.equal(halted.resumed, true);
    assert.equal(halted.interrupted, null);
    assert.equal(halted.budget_started_at, at);
    const after = cli(SCRIPT, ["next", "--run-dir", runDir], env).json();
    assert.equal(after.action, "run");
    assert.equal(after.budget.elapsed_minutes, 0);
  });

  test("a resume gives exhausted inline gates one more try", () => {
    initInline();
    ship("gate-failure", "--reason", "test failed");
    ship("gate-failure", "--reason", "test failed");
    ship("halt", "--key", "gates-exhausted", "--reason", "tests fail");
    const out = ship("init", "--resume").json();
    assert.deepEqual(out.retried, ["inline gates"]);
    assert.equal(out.gate_failure_limit, 3);
    // The extra try halts again when it fails.
    assert.equal(
      ship("gate-failure", "--reason", "test failed").json().action,
      "escalate"
    );
  });

  test("the idle gap starts at the later milestone activity in state.json", () => {
    init();
    ship("phase", "plan", "--status", "done", "--plan", examplePlan());
    // A milestone command at 12:30 updates state.json, not ship.json.
    const r = cli(
      SCRIPT,
      [
        "milestone",
        "init",
        "--base",
        SHA1,
        "--project-dir",
        repo,
        "--run-dir",
        runDir
      ],
      { ESP_RUNS_NOW: "2026-11-08T12:30:00.000Z" }
    );
    assert.equal(r.code, 0, r.stderr);
    assert.equal(state().updated_at, NOW);
    const resumed = cli(SCRIPT, ["init", "--resume", "--run-dir", runDir], {
      ESP_RUNS_NOW: "2026-11-08T21:00:00.000Z"
    }).json();
    assert.deepEqual(resumed.interrupted, {
      since: "2026-11-08T12:30:00.000Z",
      idle_minutes: 510
    });
  });
});

describe("record", () => {
  test("stores the facts of a step in ship.json and replaces them in place", () => {
    init();
    const first = ship(
      "record",
      "review-1",
      "--json",
      JSON.stringify({
        file: "review.md",
        findings: [],
        outcome: {
          status: "done",
          summary: "1 finding",
          outputs: { findings: 1 }
        }
      })
    );
    assert.equal(first.code, 0, first.stderr);
    assert.equal(first.json().name, "review-1");
    assert.equal(first.json().head, git("rev-parse", "HEAD"));
    assert.equal(first.json().outputs.findings, 1);
    writeStep("fix-review-1", done({ fixed: 1 }));
    writeStep("review-1", done({ findings: 0 }, { max_risk: "medium" }));
    const steps = state().steps;
    assert.deepEqual(
      steps.map((r) => [r.name, r.outputs]),
      [
        ["review-1", { findings: 0 }],
        ["fix-review-1", { fixed: 1 }]
      ]
    );
    assert.equal(typeof steps[0].at, "string");
    assert.equal(
      JSON.parse(readFileSync(join(runDir, "run.json"), "utf8")).max_risk,
      "medium"
    );
    assert.equal(ship("review-loop").json().action, "done");
  });

  test("rejects malformed facts and step names", () => {
    init();
    assert.equal(ship("record", "review-1", "--json", "{}").code, 1);
    assert.equal(
      ship("record", "review-1", "--json", JSON.stringify({ status: "nope" }))
        .code,
      1
    );
    assert.equal(
      ship(
        "record",
        "merge",
        "--json",
        JSON.stringify({ status: "merged", commit: "not-a-sha" })
      ).code,
      1
    );
    assert.equal(
      ship("record", "../x", "--json", JSON.stringify(done())).code,
      2
    );
    assert.equal(ship("record", "review-1", "--json", "{").code, 2);
    assert.equal(state().steps, undefined);
  });
});

describe("outcome", () => {
  test("orchestrated: follows the last step that ran, and merged wins", () => {
    init();
    commit("m1.txt", "1\n", "feat: M1 add the provider");
    commit("m2.txt", "2\n", "feat: M2 add the route");
    writeFileSync(
      join(runDir, "state.json"),
      JSON.stringify({
        order: ["M1", "M2"],
        milestones: {
          M1: { title: "Add the provider", status: "done", commit: "1111111" },
          M2: { title: "Add the route", status: "done", commit: "2222222" }
        }
      })
    );
    writeStep(
      "build",
      done({ milestones_done: ["M1", "M2"], milestones_remaining: [] })
    );
    writeStep("review-1", done({ findings: 0 }));
    writeStep("fix-review-wait", {
      status: "awaiting-human",
      summary: "timed out",
      outputs: {
        reviewers: { codex: "pending" },
        completed: [],
        pending: ["codex"],
        checks: { failing: ["ci"], pending: [], passing: [] }
      }
    });
    writeStep(
      "fix-review",
      done({ mode: "pr", rounds: 1, fixed: 1, commits: ["c"] })
    );
    let block = ship("outcome").json();
    assert.equal(block.status, "done");
    assert.deepEqual(block.outputs.milestone_commits, {
      M1: "1111111",
      M2: "2222222"
    });
    assert.equal(block.outputs.commits.length, 2);
    assert.equal(block.outputs.internal_review.rounds, 1);
    assert.deepEqual(block.outputs.fix_review_wait.checks.failing, ["ci"]);
    assert.equal(block.outputs.await_review, undefined);
    writeStep("merge", {
      status: "merged",
      summary: "merged",
      outputs: { outcome: "merged", merged: true, method: "squash" }
    });
    const merged = ship("outcome");
    assert.equal(merged.code, 0);
    block = JSON.parse(merged.stdout);
    assert.equal(block.status, "merged");
    assert.equal(block.outputs.merge.method, "squash");
  });

  test("inline: done after the pull request, with commits and gates", () => {
    initInline("--no-merge");
    const c = commit("b.txt", "b\n", "Add greeting");
    ship(
      "phase",
      "implement",
      "--status",
      "done",
      "--commit",
      c,
      "--gates",
      '{"test":"pass"}'
    );
    ship("phase", "pr", "--status", "done", "--pr", PR);
    const r = ship("outcome");
    assert.equal(r.code, 0, r.stderr);
    const block = r.json();
    assert.equal(block.status, "done");
    assert.equal(block.commit, c);
    assert.equal(block.pr, PR);
    assert.deepEqual(block.files_changed, ["b.txt"]);
    assert.deepEqual(block.gates, { test: "pass" });
    assert.equal(block.outputs.track, "inline");
    assert.match(block.summary, /Done the task/);
  });

  test("inline: merged from the merge step, with review fixes and follow-ups", () => {
    initInline();
    commit("b.txt", "b\n", "Add greeting");
    commit("b.txt", "b2\n", "fix(review): handle empty names");
    writeStep("fix-review", {
      status: "done",
      summary: "Fixed 1.",
      outputs: {
        mode: "pr",
        pr: 7,
        rounds: 1,
        fixed: 1,
        rejected: 1,
        deferred: 1,
        open: 0
      },
      discovered_items: [{ type: "follow-up", title: "Localize the greeting" }]
    });
    writeStep("merge", {
      status: "merged",
      summary: "Merged.",
      outputs: { outcome: "merged", merged: true, method: "squash" }
    });
    const block = ship("outcome").json();
    assert.equal(block.status, "merged");
    assert.equal(block.outputs.review_fix_commits, 1);
    assert.equal(block.outputs.commits.length, 2);
    assert.equal(block.outputs.fix_review.fixed, 1);
    assert.equal(block.outputs.merge.method, "squash");
    assert.deepEqual(block.discovered_items, [
      { type: "follow-up", title: "Localize the greeting" }
    ]);
    assert.match(block.summary, /squash/);
  });

  test("passes an awaiting-human step through with its blockers", () => {
    initInline();
    writeStep("fix-review-wait", {
      status: "awaiting-human",
      summary: "Timed out.",
      blockers: ["Keep waiting?"]
    });
    const r = ship("outcome");
    assert.equal(r.code, 0);
    assert.deepEqual(r.json().blockers, ["Keep waiting?"]);
    assert.equal(
      ship("outcome", "--status", "failed", "--summary", "Gave up.").json()
        .summary,
      "Gave up."
    );
    assert.equal(ship("outcome", "--status", "nope").code, 2);
  });

  test("passes the question of a milestone builder that stopped", () => {
    init();
    writeStep("plan", done());
    writeStep("build-M1", done({ milestone: "M1" }));
    writeStep("build-M2", {
      status: "awaiting-human",
      summary: "M2 needs a storage choice.",
      blockers: ["SQL or KV?"]
    });
    ship("stop", "--status", "awaiting-human", "--reason", "SQL or KV?");
    const r = ship("outcome");
    assert.equal(r.code, 0);
    assert.equal(r.json().status, "awaiting-human");
    assert.deepEqual(r.json().blockers, ["SQL or KV?"]);
  });
});

describe("milestone init", () => {
  beforeEach(() => {
    writeFileSync(
      join(runDir, "plan.md"),
      planText(1, [
        milestone("M1"),
        milestone("M2", { depends: "M1" }),
        milestone("M3", { complexity: "high" })
      ])
    );
  });

  test("creates state.json from the latest plan and freezes the config", () => {
    const r = ship("milestone", "init", "--base", SHA1, "--project-dir", repo);
    assert.equal(r.code, 0, r.stderr);
    const out = r.json();
    assert.equal(out.created, true);
    assert.deepEqual(out.added, ["M1", "M2", "M3"]);
    const s = milestones();
    assert.equal(s.state_format, 1);
    assert.equal(s.workflow, "esp-ship");
    assert.equal(s.plan_version, 1);
    assert.equal(s.base, SHA1);
    assert.equal(s.max_retries, 2);
    assert.deepEqual(s.order, ["M1", "M2", "M3"]);
    assert.deepEqual(s.milestones.M2.depends, ["M1"]);
    assert.equal(s.milestones.M3.complexity, "high");
    assert.equal(s.milestones.M1.status, "pending");
    assert.ok(existsSync(s.config_snapshot));
    assert.equal(
      loadConfig({ snapshot: s.config_snapshot }).config.ship
        .max_retries_per_milestone,
      2
    );
  });

  test("shares the config snapshot of ship.json", () => {
    userConfig({ ship: { max_retries_per_milestone: 0, parallel: "on" } });
    init();
    // A later config change does not reach the frozen run.
    userConfig({ ship: { max_retries_per_milestone: 4, parallel: "off" } });
    assert.equal(ship("milestone", "init").code, 0);
    const s = milestones();
    assert.equal(s.config_snapshot, join(runDir, "config.snapshot.json"));
    assert.equal(s.max_retries, 0);
    assert.equal(s.parallel, true);
  });

  test("is idempotent and keeps progress", () => {
    ship("milestone", "init");
    ship("milestone", "start", "M1", "--base", SHA1);
    ship("milestone", "finish", "M1", "--status", "done", "--commit", SHA2);
    const r = ship("milestone", "init");
    assert.equal(r.json().created, false);
    assert.equal(milestones().milestones.M1.status, "done");
  });

  test("syncs with an amended plan: keeps done, adds new, drops removed", () => {
    ship("milestone", "init");
    ship("milestone", "start", "M1");
    ship("milestone", "finish", "M1", "--status", "done", "--commit", SHA2);
    writeFileSync(
      join(runDir, "plan.v2.md"),
      planText(2, [
        milestone("M1"),
        milestone("M2", { depends: "M1" }),
        milestone("M4")
      ])
    );
    const r = ship("milestone", "init");
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(r.json().added, ["M4"]);
    assert.deepEqual(r.json().removed, ["M3"]);
    const s = milestones();
    assert.equal(s.plan_version, 2);
    assert.deepEqual(s.order, ["M1", "M2", "M4"]);
    assert.equal(s.milestones.M1.commit, SHA2);
  });

  test("fails when a done milestone disappears from the plan", () => {
    ship("milestone", "init");
    ship("milestone", "start", "M1");
    ship("milestone", "finish", "M1", "--status", "done", "--commit", SHA2);
    writeFileSync(join(runDir, "plan.v2.md"), planText(2, [milestone("M2")]));
    const r = ship("milestone", "init");
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Completed milestone M1 is missing/);
  });

  test("fails on a plan that does not lint, and without a plan", () => {
    writeFileSync(join(runDir, "plan.md"), "# not a plan\n");
    assert.equal(ship("milestone", "init").code, 1);
    rmSync(join(runDir, "plan.md"));
    const r = ship("milestone", "init");
    assert.equal(r.code, 1);
    assert.match(r.stderr, /No plan/);
  });

  test("reads the plan recorded in ship.json when the run dir has none", () => {
    const outside = join(tmp, "imported.md");
    writeFileSync(outside, readFileSync(join(runDir, "plan.md"), "utf8"));
    rmSync(join(runDir, "plan.md"));
    init();
    ship("phase", "plan", "--status", "done", "--plan", outside);
    const r = ship("milestone", "init");
    assert.equal(r.code, 0, r.stderr);
    assert.equal(milestones().plan_path, outside);
  });

  test("requires a run dir", () => {
    assert.equal(cli(SCRIPT, ["milestone", "init"]).code, 2);
  });
});

describe("milestone loop", () => {
  beforeEach(() => {
    writeFileSync(
      join(runDir, "plan.md"),
      planText(1, [
        milestone("M1"),
        milestone("M2", { depends: "M1" }),
        milestone("M3", { complexity: "high" })
      ])
    );
    assert.equal(ship("milestone", "init", "--base", SHA1).code, 0);
  });

  test("three milestones run in order and end with action done", () => {
    const commits = { M1: SHA1, M2: SHA2, M3: SHA3 };
    const seen = [];
    for (;;) {
      const next = ship("milestone", "next").json();
      if (next.action === "done") break;
      assert.equal(next.action, "run");
      seen.push(next.milestone);
      assert.equal(
        ship("milestone", "start", next.milestone).json().attempt,
        1
      );
      assert.equal(
        ship(
          "milestone",
          "finish",
          next.milestone,
          "--status",
          "done",
          "--commit",
          commits[next.milestone]
        ).code,
        0
      );
    }
    assert.deepEqual(seen, ["M1", "M2", "M3"]);
    assert.deepEqual(completedFromState(runDir).sort(), ["M1", "M2", "M3"]);
    const milestones = ship("milestone", "show").json().milestones;
    for (const id of ["M1", "M2", "M3"])
      assert.equal(milestones[id].commit, commits[id]);
    assert.deepEqual(readdirSync(runDir).sort(), [
      "config.snapshot.json",
      "plan.md",
      "run.json",
      "state.json"
    ]);
    assert.equal(ship("milestone", "show").json().milestones.M3.status, "done");
  });

  test("a failed attempt is retried with the commit to amend, then halts when exhausted", () => {
    ship("milestone", "start", "M1");
    ship(
      "milestone",
      "finish",
      "M1",
      "--status",
      "failed",
      "--commit",
      SHA2,
      "--reason",
      "lint fails",
      "--failures",
      JSON.stringify([
        { gate: "lint", command: "pnpm lint", error: "no-unused-vars" }
      ])
    );
    let next = ship("milestone", "next").json();
    assert.equal(next.action, "retry");
    assert.equal(next.attempt, 2);
    assert.equal(next.amend, SHA2);
    assert.equal(next.last_failure, "lint fails");
    assert.deepEqual(next.failures, [
      { gate: "lint", command: "pnpm lint", error: "no-unused-vars" }
    ]);
    assert.equal(
      ship("milestone", "finish", "M1", "--status", "failed", "--failures", "{")
        .code,
      2
    );
    ship("milestone", "start", "M1");
    ship(
      "milestone",
      "finish",
      "M1",
      "--status",
      "failed",
      "--reason",
      "lint still fails"
    );
    ship("milestone", "start", "M1");
    ship("milestone", "finish", "M1", "--status", "failed");
    next = ship("milestone", "next").json();
    assert.equal(next.action, "halt");
    assert.equal(next.milestone, "M1");
    assert.match(next.reason, /after 3 attempts/);
    const r = ship("milestone", "start", "M1");
    assert.equal(r.code, 1);
    assert.match(r.stderr, /no attempts left/);
    const halted = ship(
      "milestone",
      "finish",
      "M1",
      "--status",
      "halted",
      "--reason",
      "gates exhausted"
    );
    assert.equal(halted.code, 0, halted.stderr);
    assert.equal(milestones().milestones.M1.status, "halted");
    assert.equal(milestones().milestones.M1.attempts, 3);
    assert.equal(
      ship("milestone", "finish", "M1", "--status", "done", "--commit", SHA1)
        .code,
      1
    );
  });

  test("a resume gives the halted milestone one more attempt", () => {
    init();
    ship("milestone", "start", "M1");
    ship("milestone", "finish", "M1", "--status", "done", "--commit", SHA1);
    for (let i = 0; i < 3; i++) {
      ship("milestone", "start", "M3");
      ship(
        "milestone",
        "finish",
        "M3",
        "--status",
        "failed",
        "--reason",
        "e2e fails",
        "--failures",
        JSON.stringify([{ gate: "e2e", error: "timeout" }])
      );
    }
    assert.equal(ship("milestone", "next").json().action, "halt");
    ship("milestone", "finish", "M3", "--status", "halted", "--reason", "x");
    ship("halt", "--key", "gates-exhausted", "--reason", "M3 still fails");
    const out = ship("init", "--resume").json();
    assert.deepEqual(out.retried, ["M3"]);
    const m3 = milestones().milestones.M3;
    assert.equal(m3.status, "failed");
    assert.equal(m3.extra_attempts, 1);
    const next = ship("milestone", "next").json();
    assert.equal(next.action, "retry");
    assert.equal(next.milestone, "M3");
    assert.equal(next.attempt, 4);
    assert.deepEqual(next.failures, [{ gate: "e2e", error: "timeout" }]);
    assert.ok(
      jsonl("decisions.jsonl").some(
        (d) => d.decision === "Grant M3 one more attempt (attempt 4)"
      )
    );
    // The granted attempt is the last one: failing it halts again.
    assert.equal(ship("milestone", "start", "M3").json().attempt, 4);
    const done = ship("milestone", "finish", "M3", "--status", "failed").json();
    assert.equal(done.attempts_left, 0);
    assert.equal(ship("milestone", "next").json().action, "halt");
    // A milestone that is not blocked gets no extra attempt.
    ship("milestone", "finish", "M3", "--status", "halted", "--reason", "x");
    ship("init", "--resume");
    assert.equal(milestones().milestones.M3.extra_attempts, 2);
    assert.equal(milestones().milestones.M2.extra_attempts, undefined);
  });

  test("an interrupted attempt is resumed as a retry", () => {
    ship("milestone", "start", "M1");
    const next = ship("milestone", "next").json();
    assert.equal(next.action, "retry");
    assert.equal(next.milestone, "M1");
    assert.equal(next.attempt, 1);
    assert.equal(next.interrupted, true);
  });

  test("a killed attempt starts again without using an attempt, three times", () => {
    const start = () => ship("milestone", "start", "M1").json();
    assert.equal(start().attempt, 1);
    // Killed twice: the milestone still has all its attempts.
    for (let i = 0; i < 2; i++) {
      const again = start();
      assert.equal(again.attempt, 1);
      assert.equal(again.interrupted, true);
    }
    assert.equal(
      jsonl("decisions.jsonl").filter(
        (d) => d.decision === "Start attempt 1 of M1 again"
      ).length,
      2
    );
    const failed = ship("milestone", "finish", "M1", "--status", "failed");
    assert.equal(failed.json().attempts_left, 2);
    // A failed attempt is not a killed one.
    assert.equal(start().attempt, 2);
    assert.equal(start().attempt, 2);
    // Past three kills, the milestone may be the cause: each one counts.
    assert.equal(ship("milestone", "next").json().attempt, 3);
    assert.equal(start().attempt, 3);
    assert.equal(ship("milestone", "next").json().action, "halt");
    assert.equal(ship("milestone", "start", "M1").code, 1);
  });

  test("a builder at its context limit hands over without using an attempt", () => {
    ship("milestone", "start", "M1", "--base", SHA1);
    ship("milestone", "progress", "M1", "--text", "T1 done; next T2");
    const partial = ship(
      "milestone",
      "finish",
      "M1",
      "--status",
      "partial",
      "--commit",
      SHA2,
      "--reason",
      "T2 is left"
    ).json();
    assert.equal(partial.status, "partial");
    const next = ship("milestone", "next").json();
    assert.equal(next.action, "retry");
    assert.equal(next.milestone, "M1");
    assert.equal(next.attempt, 1);
    assert.equal(next.partial, true);
    assert.equal(next.amend, SHA2);
    assert.equal(next.progress.length, 1);
    // The second builder amends the commit and finishes the milestone.
    const second = ship("milestone", "start", "M1", "--base", SHA2).json();
    assert.deepEqual(
      [second.attempt, second.base, second.amend, second.partial],
      [1, SHA1, SHA2, true]
    );
    ship("milestone", "finish", "M1", "--status", "done", "--commit", SHA3);
    const m = milestones().milestones.M1;
    assert.deepEqual([m.status, m.attempts, m.commit], ["done", 1, SHA3]);
  });

  test("hand-overs past the limit count as attempts", () => {
    const handOver = () => {
      const out = ship("milestone", "start", "M1").json();
      ship("milestone", "finish", "M1", "--status", "partial");
      return out.attempt;
    };
    const attempts = Array.from({ length: 8 }, handOver);
    assert.deepEqual(attempts, [1, 1, 1, 1, 1, 1, 2, 3]);
    assert.equal(ship("milestone", "next").json().action, "halt");
  });

  test("a killed last attempt is retried instead of halting", () => {
    for (let i = 0; i < 2; i++) {
      ship("milestone", "start", "M1");
      ship("milestone", "finish", "M1", "--status", "failed");
    }
    assert.equal(ship("milestone", "start", "M1").json().attempt, 3);
    const next = ship("milestone", "next").json();
    assert.equal(next.action, "retry");
    assert.equal(next.attempt, 3);
    assert.equal(ship("milestone", "start", "M1").json().attempt, 3);
  });

  test("a halted milestone stops the loop", () => {
    ship("milestone", "start", "M1");
    ship(
      "milestone",
      "finish",
      "M1",
      "--status",
      "halted",
      "--reason",
      "plan ambiguity"
    );
    const next = ship("milestone", "next").json();
    assert.equal(next.action, "halt");
    assert.equal(next.reason, "plan ambiguity");
  });

  test("finish validates its input", () => {
    assert.equal(
      ship("milestone", "finish", "M1", "--status", "done", "--commit", SHA1)
        .code,
      1
    );
    ship("milestone", "start", "M1");
    assert.equal(ship("milestone", "finish", "M1", "--status", "done").code, 2);
    assert.equal(
      ship("milestone", "finish", "M1", "--status", "weird").code,
      2
    );
    assert.equal(
      ship("milestone", "finish", "M1", "--status", "done", "--commit", "nope")
        .code,
      2
    );
    assert.equal(ship("milestone", "start").code, 2);
  });

  test("--parallel returns runnable milestones with disjoint files", () => {
    const next = ship("milestone", "next", "--parallel").json();
    assert.deepEqual(next.batch, ["M1", "M3"]);
  });
});

describe("nextStep", () => {
  const make = (entries, max = 2) => ({
    max_retries: max,
    order: Object.keys(entries),
    milestones: Object.fromEntries(
      Object.entries(entries).map(([id, m]) => [
        id,
        {
          status: "pending",
          attempts: 0,
          depends: [],
          files: [],
          commit: null,
          ...m
        }
      ])
    )
  });

  test("parallel batches skip overlapping files and milestones without files", () => {
    const s = make({
      M1: { files: ["src/a.js"] },
      M2: { files: ["src/a.js"] },
      M3: { files: ["src/b"] },
      M4: { files: ["src/b/c.js"] },
      M5: { files: ["docs/x.md"] }
    });
    assert.deepEqual(nextStep(s, { parallel: true }).batch, ["M1", "M3", "M5"]);
    const noFiles = make({ M1: {}, M2: { files: ["x"] } });
    assert.deepEqual(nextStep(noFiles, { parallel: true }).batch, ["M1"]);
  });

  test("builderUsed adds the runs continued after the reported tokens", () => {
    const cost = { low: 40000, medium: 70000, high: 120000 };
    const runs = [{ complexity: "medium" }, { complexity: "low" }];
    assert.equal(
      builderUsed({ tokens: 200000, tokens_runs: 1, runs }, cost),
      240000
    );
    assert.equal(builderUsed({ tokens: 200000, runs }, cost), 200000);
    assert.equal(builderUsed({ tokens: null, runs }, cost), 110000);
  });

  test("sequential mode returns one milestone", () => {
    assert.deepEqual(
      nextStep(make({ M1: { files: ["a"] }, M2: { files: ["b"] } })).batch,
      ["M1"]
    );
  });

  test("filesOverlap matches files, directories and path separators", () => {
    assert.equal(filesOverlap(["src\\a.js"], ["./src/a.js"]), true);
    assert.equal(filesOverlap(["src/"], ["src/x/y.js"]), true);
    assert.equal(filesOverlap(["src/ab.js"], ["src/a"]), false);
  });
});

describe("parallel milestones", () => {
  const plan = (...items) =>
    writeFileSync(join(runDir, "plan.md"), planText(1, items));
  const initWith = (config) => {
    userConfig({ worktrees: { root: join(tmp, "worktrees") }, ...config });
    const r = ship("milestone", "init", "--base", SHA1);
    assert.equal(r.code, 0, r.stderr);
    return r.json();
  };

  test("auto runs two independent milestones as one batch", () => {
    plan(milestone("M1"), milestone("M2"));
    const out = initWith({});
    assert.equal(out.parallel.mode, "auto");
    assert.equal(out.parallel.enabled, true);
    assert.match(out.parallel.reason, /batch of 2 milestones/);
    assert.deepEqual(out.parallel.batches, ["Wave 1: M1 + M2"]);
    const s = milestones();
    assert.equal(s.parallel, true);
    assert.equal(s.parallel_mode, "auto");
    assert.equal(s.max_parallel, 3);
    const next = ship("milestone", "next").json();
    assert.equal(next.action, "run");
    assert.deepEqual(next.batch, ["M1", "M2"]);
  });

  test("a conflicting cherry-pick retries the milestone sequentially", () => {
    plan(milestone("M1"), milestone("M2"));
    initWith({});
    const batch = ship("milestone", "next").json().batch;
    for (const id of batch)
      assert.equal(ship("milestone", "start", id, "--base", SHA1).code, 0);
    // M1 is cherry-picked; M2 conflicts, so it finishes failed with no commit.
    ship("milestone", "finish", "M1", "--status", "done", "--commit", SHA2);
    const failed = ship(
      "milestone",
      "finish",
      "M2",
      "--status",
      "failed",
      "--reason",
      "conflict with M1"
    ).json();
    assert.equal(failed.commit, null);
    assert.equal(failed.attempts_left, 2);
    const retry = ship("milestone", "next").json();
    assert.equal(retry.action, "retry");
    assert.equal(retry.milestone, "M2");
    assert.deepEqual(retry.batch, ["M2"]);
    assert.equal(retry.attempt, 2);
    assert.equal(retry.amend, null);
    assert.equal(retry.last_failure, "conflict with M1");
    const restart = ship("milestone", "start", "M2", "--base", SHA2).json();
    assert.equal(restart.base, SHA2);
    ship("milestone", "finish", "M2", "--status", "done", "--commit", SHA3);
    assert.equal(ship("milestone", "next").json().action, "done");
  });

  test("auto stays sequential for a dependency chain", () => {
    plan(milestone("M1"), milestone("M2", { depends: "M1" }));
    const out = initWith({});
    assert.equal(out.parallel.enabled, false);
    assert.match(out.parallel.reason, /no batch of two or more/);
    assert.equal(milestones().parallel, false);
  });

  test("auto stays sequential when worktrees.root is not usable", () => {
    plan(milestone("M1"), milestone("M2"));
    writeFileSync(join(tmp, "blocker"), "x");
    const out = initWith({
      worktrees: { root: join(tmp, "blocker", "worktrees") }
    });
    assert.equal(out.parallel.enabled, false);
    assert.match(out.parallel.reason, /worktrees.root is not usable/);
    assert.deepEqual(ship("milestone", "next").json().batch, ["M1"]);
  });

  test("with no ship.json, --project-dir gives the {repo} of worktrees.root", () => {
    plan(milestone("M1"));
    const other = join(tmp, "Other Shop");
    mkdirSync(other);
    git("init", "-q", other);
    userConfig({ worktrees: { root: join(tmp, "{repo}", "worktrees") } });
    assert.equal(existsSync(join(runDir, "ship.json")), false);
    const r = ship(
      ...["milestone", "init", "--base", SHA1, "--project-dir", other]
    );
    assert.equal(r.code, 0, r.stderr);
    assert.equal(
      r.json().parallel.worktrees_root,
      join(tmp, "other-shop", "worktrees")
    );
  });

  test("off and on are taken as they are, and --parallel forces a batch", () => {
    plan(milestone("M1"), milestone("M2"));
    assert.equal(
      initWith({ ship: { parallel: "off" } }).parallel.enabled,
      false
    );
    assert.deepEqual(ship("milestone", "next").json().batch, ["M1"]);
    assert.deepEqual(ship("milestone", "next", "--parallel").json().batch, [
      "M1",
      "M2"
    ]);
    rmSync(join(runDir, "state.json"));
    rmSync(join(runDir, "config.snapshot.json"));
    const on = initWith({ ship: { parallel: "on" } });
    assert.equal(on.parallel.enabled, true);
    assert.equal(on.parallel.reason, "ship.parallel is on");
  });

  test("the --parallel recorded by init forces a batch", () => {
    plan(milestone("M1"), milestone("M2"));
    userConfig({
      worktrees: { root: join(tmp, "worktrees") },
      ship: { parallel: "off" }
    });
    init("--parallel");
    assert.equal(ship("milestone", "init", "--base", SHA1).code, 0);
    assert.equal(milestones().parallel, false);
    assert.deepEqual(ship("milestone", "next").json().batch, ["M1", "M2"]);
    assert.deepEqual(
      ship("milestone", "next", "--parallel=false").json().batch,
      ["M1"]
    );
  });

  test("ship.max_parallel caps the batch", () => {
    plan(milestone("M1"), milestone("M2"), milestone("M3"));
    initWith({ ship: { max_parallel: 2 } });
    assert.deepEqual(ship("milestone", "next").json().batch, ["M1", "M2"]);
  });

  test("parallelDecision and worktreeRootUsable", () => {
    const yes = { parallel: true, max_batch: 3 };
    const no = { parallel: false, max_batch: 1 };
    assert.equal(
      parallelDecision({ mode: "auto", batches: yes, rootUsable: true })
        .enabled,
      true
    );
    assert.equal(
      parallelDecision({ mode: "auto", batches: no, rootUsable: true }).enabled,
      false
    );
    assert.equal(
      parallelDecision({ mode: "auto", batches: yes, rootUsable: false })
        .enabled,
      false
    );
    assert.equal(
      parallelDecision({ mode: "on", batches: no, rootUsable: false }).enabled,
      true
    );
    assert.throws(() => parallelDecision({ mode: "maybe" }), ShipError);
    assert.equal(worktreeRootUsable(join(tmp, "new", "deeper")), true);
    writeFileSync(join(tmp, "file"), "x");
    assert.equal(worktreeRootUsable(join(tmp, "file")), false);
    assert.equal(worktreeRootUsable(join(tmp, "file", "below")), false);
  });

  test("nextStep never batches a whole-repository milestone", () => {
    const s = {
      max_retries: 2,
      max_parallel: 3,
      order: ["M1", "M2", "M3"],
      milestones: Object.fromEntries(
        [
          ["M1", ["src/a.js"]],
          ["M2", ["."]],
          ["M3", ["src/b.js"]]
        ].map(([id, files]) => [
          id,
          { status: "pending", attempts: 0, depends: [], files, commit: null }
        ])
      )
    };
    assert.deepEqual(nextStep(s, { parallel: true }).batch, ["M1", "M3"]);
  });
});

describe("builder reuse", () => {
  const plan = (...items) =>
    writeFileSync(join(runDir, "plan.md"), planText(1, items));
  // The reuse logic is checked against fixed costs, not the shipped defaults.
  const PINNED = {
    limit_tokens: 250000,
    cost: { low: 40000, medium: 70000, high: 120000 }
  };
  const init = (config = {}) => {
    userConfig({
      ...config,
      ship: { ...config.ship, reuse: config.ship?.reuse ?? PINNED }
    });
    const r = ship("milestone", "init", "--base", SHA1);
    assert.equal(r.code, 0, r.stderr);
  };
  const run = (id, agent, ...extra) => {
    assert.equal(ship("milestone", "start", id, "--base", SHA1).code, 0);
    const r = ship("milestone", "agent", id, "--agent-id", agent, ...extra);
    assert.equal(r.code, 0, r.stderr);
    return r.json();
  };
  const finish = (id, sha = SHA2) =>
    ship("milestone", "finish", id, "--status", "done", "--commit", sha);
  const reuse = (id, ...extra) => {
    const r = ship("milestone", "reuse", id, ...extra);
    assert.equal(r.code, 0, r.stderr);
    return r.json();
  };
  const pureState = (builder, ...entries) => ({
    milestones: Object.fromEntries(
      entries.map(([id, depends, files]) => [
        id,
        { depends, files, complexity: "low", status: "pending" }
      ])
    ),
    builder
  });
  const sonnetBuilder = (extra = {}) => ({
    agent_id: "a1",
    model: "sonnet",
    runs: [{ milestone: "M1", complexity: "low" }],
    ...extra
  });

  test("a dependent milestone continues the builder and logs a decision", () => {
    plan(milestone("M1"), milestone("M2", { depends: "M1" }));
    init();
    const first = reuse("M1", "--agent-id", "a1");
    assert.equal(first.decision, "fresh");
    assert.match(first.reason, /no builder ran/);
    const rec = run("M1", "a1");
    assert.equal(rec.continued, false);
    assert.equal(rec.used, 40000);
    assert.equal(rec.tokens_source, "estimate");
    finish("M1");
    const out = reuse("M2", "--agent-id", "a1");
    assert.equal(out.decision, "reuse");
    assert.equal(out.agent_id, "a1");
    assert.match(out.reason, /M2 depends on M1; 40000 used \+ 40000 <= 250000/);
    const again = run("M2", "a1");
    assert.equal(again.continued, true);
    assert.deepEqual(again.runs, ["M1", "M2"]);
    assert.equal(again.used, 80000);
    const s = milestones();
    assert.equal(s.milestones.M2.builder.agent_id, "a1");
    assert.equal(s.milestones.M2.builder.continued, true);
    assert.equal(s.milestones.M2.reuse.decision, "reuse");
    const decisions = jsonl("decisions.jsonl").filter(
      (d) => d["x-esp-builder-reuse"]
    );
    assert.equal(decisions.length, 2);
    assert.equal(decisions[1].decision, "Continue the builder with M2");
    assert.equal(decisions[1].source, "policy");
    assert.equal(decisions[1].phase, "build");
    assert.deepEqual(decisions[1]["x-esp-builder-reuse"], {
      cost_source: "config",
      agent_id: "a1",
      model: "sonnet",
      used: 40000,
      used_source: "estimate",
      cost: 40000,
      limit: 250000
    });
    assert.equal(s.milestones.M2.reuse.decision_id, decisions[1].id);
  });

  test("relevance: a dependency or shared files, else fresh", () => {
    const model = { model: "sonnet" };
    const unrelated = reuseDecision({
      state: pureState(
        sonnetBuilder(),
        ["M1", [], ["src/a.js"]],
        ["M4", [], ["src/d.js"]]
      ),
      id: "M4",
      model,
      agentId: "a1"
    });
    assert.equal(unrelated.decision, "fresh");
    assert.match(unrelated.reason, /neither depends on nor shares files/);
    const shared = reuseDecision({
      state: pureState(
        sonnetBuilder(),
        ["M1", [], ["src/"]],
        ["M4", [], ["src/d.js"]]
      ),
      id: "M4",
      model,
      agentId: "a1"
    });
    assert.equal(shared.decision, "reuse");
    assert.match(shared.reason, /M4 shares files with M1/);
    const earlier = reuseDecision({
      state: pureState(
        sonnetBuilder({
          runs: [
            { milestone: "M1", complexity: "low" },
            { milestone: "M2", complexity: "low" }
          ]
        }),
        ["M1", [], ["src/a.js"]],
        ["M2", ["M1"], ["src/b.js"]],
        ["M3", ["M1"], ["src/c.js"]]
      ),
      id: "M3",
      model,
      agentId: "a1"
    });
    assert.equal(earlier.decision, "reuse");
    assert.match(earlier.reason, /M3 depends on M1/);
  });

  test("a model or effort mismatch starts fresh", () => {
    plan(
      milestone("M1"),
      milestone("M2", { depends: "M1", complexity: "medium" }),
      milestone("M3", { depends: "M2", complexity: "high" })
    );
    init();
    run("M1", "a1");
    finish("M1");
    const medium = reuse("M2", "--agent-id", "a1");
    assert.equal(medium.decision, "fresh");
    assert.match(medium.reason, /needs opus:medium, the builder runs sonnet/);
    run("M2", "a2");
    finish("M2");
    const high = reuse("M3", "--agent-id", "a2");
    assert.equal(high.decision, "fresh");
    assert.match(high.reason, /needs opus:high, the builder runs opus:medium$/);
    // --model pins every builder, so the models match again.
    assert.equal(
      reuse("M3", "--agent-id", "a2", "--model", "medium").decision,
      "reuse"
    );
  });

  test("the budget boundary uses the reported tokens", () => {
    plan(
      milestone("M1"),
      milestone("M2", { depends: "M1" }),
      milestone("M3", { complexity: "high" }),
      milestone("M4", { depends: "M3", complexity: "high" })
    );
    init({ ship: { parallel: "off" } });
    run("M1", "a1", "--tokens", "200000");
    finish("M1");
    // 200000 used + 40000 (low) = 240000 <= 250000
    const low = reuse("M2", "--agent-id", "a1");
    assert.equal(low.decision, "reuse");
    assert.equal(low.used, 200000);
    run("M2", "a1");
    finish("M2");
    run("M3", "b1", "--tokens", "150000");
    finish("M3");
    // 150000 used + 120000 (high) = 270000 > 250000
    const high = reuse("M4", "--agent-id", "b1");
    assert.equal(high.decision, "fresh");
    assert.match(high.reason, /150000 used \+ 120000 for M4 > 250000/);
    const exact = reuseDecision({
      state: pureState(
        sonnetBuilder({ tokens: 210000 }),
        ["M1", [], ["a"]],
        ["M2", ["M1"], ["b"]]
      ),
      id: "M2",
      model: { model: "sonnet" },
      agentId: "a1"
    });
    // The shipped defaults: 210000 + 90000 (low) = 300000 limit_tokens.
    assert.equal(exact.decision, "reuse");
    assert.equal(exact.used + exact.cost, 300000);
  });

  test("the builder's transcript gives its measured context", () => {
    plan(milestone("M1"), milestone("M2", { depends: "M1" }));
    init();
    run("M1", "a1", "--tokens", "100000");
    finish("M1");
    const sub = join(
      home,
      ".claude",
      "projects",
      "other-project",
      "s1",
      "subagents"
    );
    mkdirSync(sub, { recursive: true });
    const call = (input, read) =>
      JSON.stringify({
        message: {
          usage: {
            input_tokens: input,
            cache_creation_input_tokens: 1000,
            cache_read_input_tokens: read,
            output_tokens: 500
          }
        }
      });
    writeFileSync(
      join(sub, "agent-a1.jsonl"),
      `${call(2, 10000)}
${call(3, 225000)}
{"partial`
    );
    const out = reuse("M2", "--agent-id", "a1");
    // 226503 measured + 40000 (low) > 250000: the reported 100000 is ignored.
    assert.equal(out.used, 226503);
    assert.equal(out.used_source, "transcript");
    assert.equal(out.decision, "fresh");
    // Another agent ID reads no transcript.
    assert.equal(reuse("M2", "--agent-id", "zz").used_source, "reported");
  });

  test("configured limit and costs replace the defaults", () => {
    plan(milestone("M1"), milestone("M2", { depends: "M1" }));
    init({ ship: { reuse: { limit_tokens: 50000, cost: { low: 30000 } } } });
    run("M1", "a1");
    finish("M1");
    const out = reuse("M2", "--agent-id", "a1");
    assert.equal(out.decision, "fresh");
    assert.equal(out.used, 30000);
    assert.equal(out.limit, 50000);
  });

  test("a retry continues the builder of the failed attempt", () => {
    plan(milestone("M1"));
    init();
    run("M1", "a1");
    ship("milestone", "finish", "M1", "--status", "failed", "--commit", SHA2);
    const out = reuse("M1", "--agent-id", "a1");
    assert.equal(out.decision, "reuse");
    assert.match(out.reason, /^retry of M1/);
    const again = run("M1", "a1");
    assert.equal(again.continued, true);
    assert.equal(again.used, 80000);
    assert.equal(milestones().milestones.M1.builder.attempt, 2);
    // A builder that handed over at its context limit is never continued.
    ship("milestone", "finish", "M1", "--status", "partial");
    ship("milestone", "start", "M1");
    const handedOver = reuse("M1", "--agent-id", "a1");
    assert.equal(handedOver.decision, "fresh");
    assert.match(handedOver.reason, /reached its context limit/);
  });

  test("parallel batches, --milestone mode, resume and a lost ID start fresh", () => {
    plan(
      milestone("M1"),
      milestone("M2"),
      milestone("M3", { depends: "M1,M2" })
    );
    init({ worktrees: { root: join(tmp, "worktrees") } });
    assert.equal(milestones().parallel, true);
    assert.match(reuse("M1").reason, /no builder ran/);
    run("M1", "w1", "--worktree");
    run("M2", "w2", "--worktree");
    const inBatch = reuse("M2", "--agent-id", "w2");
    assert.equal(inBatch.decision, "fresh");
    assert.match(inBatch.reason, /ran in a worktree/);
    const batchOnly = reuseDecision({
      state: pureState(
        sonnetBuilder(),
        ["M1", [], ["src/a.js"]],
        ["M2", ["M1"], ["src/b.js"]]
      ),
      id: "M2",
      model: { model: "sonnet" },
      agentId: "a1",
      batch: ["M2", "M5"]
    });
    assert.equal(batchOnly.decision, "fresh");
    assert.match(batchOnly.reason, /parallel batch M2 \+ M5/);
    finish("M1");
    finish("M2", SHA3);
    run("M3", "a3");
    ship("milestone", "finish", "M3", "--status", "failed", "--commit", SHA1);
    const resumed = reuse("M3");
    assert.equal(resumed.decision, "fresh");
    assert.match(resumed.reason, /holds no builder agent ID/);
    const lost = reuse("M3", "--agent-id", "zz");
    assert.equal(lost.decision, "fresh");
    assert.match(lost.reason, /zz is not the last builder \(a3\)/);
    assert.equal(reuse("M3", "--agent-id", "a3").decision, "reuse");
  });

  test("usage errors", () => {
    plan(milestone("M1"));
    init();
    assert.equal(ship("milestone", "agent", "M1").code, 2);
    assert.equal(
      ship("milestone", "agent", "M1", "--agent-id", "a", "--tokens", "x").code,
      2
    );
    assert.equal(ship("milestone", "reuse", "M9").code, 2);
    run("M1", "a1");
    finish("M1");
    assert.equal(ship("milestone", "reuse", "M1").code, 2);
  });
});

describe("milestone models", () => {
  test("complexity selects the builder entry, --model overrides it", () => {
    const { config } = loadConfig({
      snapshot: undefined,
      projectDir: undefined,
      env: { ESP_SKILLS_HOME: "/nonexistent-esp" }
    });
    assert.deepEqual(resolveModels(config, "trivial").builder, {
      model: "haiku"
    });
    assert.deepEqual(resolveModels(config, "low").builder, { model: "sonnet" });
    assert.deepEqual(resolveModels(config, "medium").builder, {
      model: "opus",
      effort: "medium"
    });
    // A frozen config without the trivial entry falls back to medium.
    assert.deepEqual(
      resolveModels(
        { defaults: { models: { builder: { medium: { model: "opus" } } } } },
        "trivial"
      ).builder,
      { model: "opus" }
    );
    assert.deepEqual(resolveModels(config, "high").builder, {
      model: "opus",
      effort: "high"
    });
    assert.deepEqual(
      resolveModels(config, "high", { model: "haiku" }).builder,
      { model: "haiku" }
    );
    assert.deepEqual(resolveModels(config, "low").verifier, {
      model: "sonnet"
    });
    assert.deepEqual(resolveModels({ defaults: {} }, "low").builder, {
      model: "opus",
      source: "frontmatter"
    });
  });

  test("the CLI reads the frozen snapshot", () => {
    writeFileSync(
      join(runDir, "plan.md"),
      planText(1, [milestone("M1"), milestone("M3", { complexity: "high" })])
    );
    userConfig({
      defaults: {
        models: { builder: { high: { model: "fable", effort: "max" } } }
      }
    });
    ship("milestone", "init");
    // The snapshot is frozen at init: a later change does not apply.
    userConfig({});
    assert.deepEqual(ship("milestone", "models", "M3").json().builder, {
      model: "fable",
      effort: "max"
    });
    assert.deepEqual(ship("milestone", "models", "M1").json().builder, {
      model: "sonnet"
    });
    assert.deepEqual(
      ship(
        "milestone",
        "models",
        "M1",
        "--model",
        "opus",
        "--effort",
        "low"
      ).json().builder,
      { model: "opus", effort: "low" }
    );
    assert.equal(ship("milestone", "models", "M1", "--model", "gpt").code, 2);
  });

  test("--model takes an alias, a tier or a harness model name", () => {
    for (const ok of ["opus", "sonnet", "haiku", "fable", "low", "medium"])
      assert.equal(isModelChoice(ok), true, ok);
    for (const ok of ["gpt-5.5-codex", "o3", "claude-opus-4-5", "org/m:1_2"])
      assert.equal(isModelChoice(ok), true, ok);
    for (const bad of ["gpt", "opuss", "gpt 5", "gpt-5;rm", "-5", "$(x)1", ""])
      assert.equal(isModelChoice(bad), false, bad);
    const { config } = loadConfig({
      snapshot: undefined,
      projectDir: undefined,
      env: { ESP_SKILLS_HOME: "/nonexistent-esp" }
    });
    // A tier resolves through defaults.models.builder.<tier>, --effort over it.
    assert.deepEqual(resolveModels(config, "low", { model: "high" }).builder, {
      model: "opus",
      effort: "high"
    });
    assert.deepEqual(
      resolveModels(config, "high", { model: "low", effort: "max" }).builder,
      { model: "sonnet", effort: "max" }
    );
    assert.deepEqual(
      resolveModels(config, "low", { model: "gpt-5.5-codex" }).builder,
      { model: "gpt-5.5-codex" }
    );
    writeFileSync(join(runDir, "plan.md"), planText(1, [milestone("M1")]));
    init("--model", "high");
    assert.equal(state().builder_model, "high");
    ship("milestone", "init", "--base", SHA1);
    assert.deepEqual(ship("milestone", "models", "M1").json().builder, {
      model: "opus",
      effort: "high"
    });
    assert.deepEqual(
      ship("milestone", "models", "M1", "--model", "gpt-5.5-codex").json()
        .builder,
      { model: "gpt-5.5-codex" }
    );
    const bad = ship("milestone", "models", "M1", "--model", "gpt 5");
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /--model must be a model alias .* got: gpt 5/);
    assert.equal(ship("init", "--resume", "--model", "op$us").code, 2);
  });

  test("the --model recorded by init pins the builder of models, reuse and agent", () => {
    writeFileSync(
      join(runDir, "plan.md"),
      planText(1, [
        milestone("M1"),
        milestone("M2", { depends: "M1", complexity: "high" })
      ])
    );
    init("--model", "haiku");
    ship("milestone", "init", "--base", SHA1);
    assert.deepEqual(ship("milestone", "models", "M2").json().builder, {
      model: "haiku"
    });
    // An explicit --model still wins.
    assert.deepEqual(
      ship("milestone", "models", "M2", "--model", "opus").json().builder,
      { model: "opus" }
    );
    ship("milestone", "start", "M1", "--base", SHA1);
    writeStep("build-M1", done({}, { commit: SHA2 }));
    ship("milestone", "agent", "M1", "--agent-id", "a1", "--tokens", "10000");
    assert.equal(milestones().builder.model, "haiku");
    ship("milestone", "finish", "M1", "--status", "done", "--commit", SHA2);
    // M2 is high complexity, but the pinned model matches the builder.
    const r = ship("milestone", "reuse", "M2", "--agent-id", "a1");
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json().decision, "reuse");
  });
});

describe("milestone gates", () => {
  let project;
  beforeEach(() => {
    project = join(tmp, "project");
    mkdirSync(project);
  });
  const write = (name, text) => writeFileSync(join(project, name), text);

  test("detects package.json scripts with the lockfile package manager", () => {
    write(
      "package.json",
      JSON.stringify({
        scripts: {
          test: "node --test",
          lint: "eslint .",
          "type-check": "tsc",
          build: "vite build"
        }
      })
    );
    write("pnpm-lock.yaml", "");
    assert.deepEqual(detectGates(project), {
      test: "pnpm test",
      lint: "pnpm lint",
      typecheck: "pnpm type-check",
      build: "pnpm build"
    });
  });

  test("npm placeholder test script is not a gate", () => {
    write(
      "package.json",
      JSON.stringify({
        scripts: {
          test: 'echo "Error: no test specified" && exit 1',
          lint: "x"
        }
      })
    );
    assert.deepEqual(detectGates(project), {
      test: null,
      lint: "npm run lint",
      typecheck: null,
      build: null
    });
  });

  test("detects pyproject, cargo, go and make projects", () => {
    write("pyproject.toml", "[tool.pytest.ini_options]\n[tool.ruff]\n");
    assert.deepEqual(detectGates(project), {
      test: "uv run pytest",
      lint: "uv run ruff check",
      typecheck: null,
      build: null
    });
    rmSync(join(project, "pyproject.toml"));
    write("Cargo.toml", "[package]\n");
    assert.equal(detectGates(project).lint, "cargo clippy");
    rmSync(join(project, "Cargo.toml"));
    write("go.mod", "module x\n");
    assert.equal(detectGates(project).test, "go test ./...");
    rmSync(join(project, "go.mod"));
    write("Makefile", "test:\n\techo ok\nbuild:\n\techo ok\n");
    assert.deepEqual(detectGates(project), {
      test: "make test",
      lint: null,
      typecheck: null,
      build: "make build"
    });
  });

  test("configured gates win over detected ones", () => {
    write(
      "package.json",
      JSON.stringify({ scripts: { test: "node --test", lint: "eslint ." } })
    );
    mkdirSync(join(project, ".esp-skills"));
    write(
      ".esp-skills/config.json",
      JSON.stringify({
        version: 1,
        ship: { gates: { lint: "npm run lint:strict" } }
      })
    );
    const r = cli(SCRIPT, ["milestone", "gates", "--project-dir", project]);
    assert.equal(r.code, 0, r.stderr);
    const out = r.json();
    assert.deepEqual(out.gates, {
      test: "npm test",
      lint: "npm run lint:strict",
      typecheck: null,
      build: null
    });
    assert.deepEqual(out.sources, {
      test: "detected",
      lint: "config",
      typecheck: "none",
      build: "none"
    });
  });
});

describe("budgets, progress, carried failures and probes", () => {
  const projects = () => join(home, ".claude", "projects", "p");
  const call = (input, output = 500) =>
    JSON.stringify({
      type: "assistant",
      timestamp: NOW,
      message: {
        id: `m${input}`,
        model: "claude-opus",
        usage: {
          input_tokens: input,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          output_tokens: output
        }
      }
    });
  const prompt = (text) =>
    JSON.stringify({
      type: "user",
      timestamp: NOW,
      message: { content: text }
    });
  const agentTranscript = (id, lines) => {
    const sub = join(projects(), "s1", "subagents");
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, `agent-${id}.jsonl`), lines.join("\n"));
  };
  /** The builder of the current attempt recorded its reply. */
  const built = (id, facts = {}) =>
    writeStep(`build-${id}`, { status: "done", commit: SHA2, ...facts });
  const setup = (...items) => {
    writeFileSync(join(runDir, "plan.md"), planText(1, items));
    init();
    ship(
      "phase",
      "plan",
      "--status",
      "done",
      "--plan",
      join(runDir, "plan.md")
    );
    const r = ship("milestone", "init", "--base", SHA1);
    assert.equal(r.code, 0, r.stderr);
  };

  test("agent and finish record usage, growth and run budgets", () => {
    setup(milestone("M1"), milestone("M2", { depends: "M1" }));
    agentTranscript("a1", [prompt("M1"), call(14000), call(150000, 1000)]);
    agentTranscript("v1", [prompt("verify"), call(16000, 200)]);
    ship("milestone", "start", "M1", "--base", SHA1);
    // At the spawn, the transcript holds only the first calls: refused.
    const early = ship("milestone", "agent", "M1", "--agent-id", "a1");
    assert.equal(early.code, 1);
    assert.match(early.stderr, /after the builder returns/);
    assert.equal(milestones().milestones.M1.usage, undefined);
    built("M1");
    const rec = ship("milestone", "agent", "M1", "--agent-id", "a1").json();
    assert.equal(rec.usage.start_context, 14000);
    assert.equal(rec.usage.end_context, 151000);
    assert.equal(rec.usage.growth, 137000);
    const fin = ship(
      "milestone",
      "finish",
      "M1",
      "--status",
      "done",
      "--commit",
      SHA2,
      "--verifier-agent-id",
      "v1"
    );
    assert.equal(fin.code, 0, fin.stderr);
    const m = milestones().milestones.M1;
    assert.equal(m.usage.builder.growth, 137000);
    assert.equal(m.usage.verifier.peak_context, 16200);
    const budgets = runJson().budgets_used;
    assert.equal(budgets["peak_context.builder"], 151000);
    assert.equal(budgets["peak_context.verifier"], 16200);
    assert.equal(budgets["output_tokens.builder"], 1500);
  });

  test("a retry with fresh agents keeps the earlier usage in the budgets", () => {
    setup(milestone("M1"));
    agentTranscript("a1", [prompt("M1"), call(14000), call(180000, 1000)]);
    agentTranscript("v1", [prompt("verify"), call(30000, 300)]);
    agentTranscript("a2", [prompt("M1 retry"), call(12000), call(60000, 400)]);
    agentTranscript("v2", [prompt("verify"), call(16000, 200)]);
    ship("milestone", "start", "M1", "--base", SHA1);
    built("M1");
    ship("milestone", "agent", "M1", "--agent-id", "a1");
    ship(
      "milestone",
      "finish",
      "M1",
      "--status",
      "failed",
      "--verifier-agent-id",
      "v1",
      "--reason",
      "T1 fails"
    );
    // The attempt of a builder that reported a failure is used, even when the
    // session stopped before it finished the milestone.
    const reported = {
      milestones: { M1: { status: "in-progress", attempts: 1 } }
    };
    assert.equal(
      freeRestart(reported.milestones.M1, { status: "failed" }),
      false
    );
    assert.equal(freeRestart(reported.milestones.M1, { status: "done" }), true);
    // The reply of the first builder does not stand for the second one.
    const later = { ESP_RUNS_NOW: "2026-11-08T12:10:00.000Z" };
    shipEnv(later, "milestone", "start", "M1", "--base", SHA1);
    assert.equal(
      shipEnv(later, "milestone", "agent", "M1", "--agent-id", "a2").code,
      1
    );
    shipEnv(
      later,
      "record",
      "build-M1",
      "--json",
      JSON.stringify({ status: "done", commit: SHA2 })
    );
    ship("milestone", "agent", "M1", "--agent-id", "a2");
    const fin = ship(
      "milestone",
      "finish",
      "M1",
      "--status",
      "done",
      "--commit",
      SHA2,
      "--verifier-agent-id",
      "v2"
    );
    assert.equal(fin.code, 0, fin.stderr);
    const m = milestones().milestones.M1;
    assert.equal(m.usage.builder.agent_id, "a2");
    assert.deepEqual(
      m.usage.earlier.map((e) => `${e.role}:${e.agent_id}`),
      ["builder:a1", "verifier:v1"]
    );
    const budgets = runJson().budgets_used;
    assert.equal(budgets["peak_context.builder"], 181000);
    assert.equal(budgets["output_tokens.builder"], 2400);
    assert.equal(budgets["peak_context.verifier"], 30300);
    assert.equal(budgets["output_tokens.verifier"], 500);
  });

  test("the reuse cost learns the measured growth of the run", () => {
    setup(
      milestone("M1", { complexity: "medium" }),
      milestone("M2", { depends: "M1", complexity: "medium" })
    );
    // M1 grows by 200000, above the 170000 medium default.
    agentTranscript("a1", [prompt("M1"), call(10000), call(209500)]);
    ship("milestone", "start", "M1", "--base", SHA1);
    built("M1");
    ship("milestone", "agent", "M1", "--agent-id", "a1");
    ship("milestone", "finish", "M1", "--status", "done", "--commit", SHA2);
    const out = ship("milestone", "reuse", "M2", "--agent-id", "a1").json();
    assert.equal(out.cost, 200000);
    assert.equal(out.cost_source, "run");
    assert.equal(out.decision, "fresh");
  });

  test("progress lines reach the retry", () => {
    setup(milestone("M1"));
    ship("milestone", "start", "M1", "--base", SHA1);
    const p = ship("milestone", "progress", "M1", "--text", "T1 done; next T2");
    assert.equal(p.code, 0, p.stderr);
    assert.equal(
      ship("milestone", "progress", "M1", "--text", "x".repeat(201)).code,
      2
    );
    ship("milestone", "finish", "M1", "--status", "failed", "--reason", "cut");
    const next = ship("milestone", "next").json();
    assert.equal(next.action, "retry");
    assert.deepEqual(
      next.progress.map((e) => [e.attempt, e.text]),
      [[1, "T1 done; next T2"]]
    );
  });

  test("failing checks are carried from the build step and cleared", () => {
    setup(milestone("M1"), milestone("M2", { depends: "M1" }));
    ship("milestone", "start", "M1", "--base", SHA1);
    writeStep("build-M1", {
      status: "done",
      commit: SHA2,
      discovered_items: [
        {
          type: "failing-check",
          title: "sim trial fails",
          command: "pnpm test sim"
        }
      ]
    });
    const fin = ship(
      "milestone",
      "finish",
      "M1",
      "--status",
      "done",
      "--commit",
      SHA2
    ).json();
    assert.equal(fin.carried_failures[0].command, "pnpm test sim");
    const next = ship("milestone", "next").json();
    assert.equal(next.carried_failures[0].id, "C1");
    const added = ship(
      "milestone",
      "carry",
      "--command",
      "pnpm test sim",
      "--reason",
      "again"
    ).json();
    assert.equal(added.open.length, 1);
    const cleared = ship("milestone", "carry", "--clear", "C1").json();
    assert.equal(cleared.open.length, 0);
    assert.equal(ship("milestone", "next").json().carried_failures, undefined);
  });

  test("a failure still open at the end reaches the next run of the repository", () => {
    const open = () =>
      ship("open-failures", "--project-dir", repo).json().failures;
    setup(milestone("M1"));
    ship(
      "milestone",
      "carry",
      "--command",
      "pnpm test sim",
      "--reason",
      "sim trial fails"
    );
    const left = ship("outcome").json().outputs.open_failures;
    assert.deepEqual(
      left.map((f) => [f.command, f.reason, f.runs]),
      [["pnpm test sim", "sim trial fails", 1]]
    );
    ship("outcome");
    assert.equal(open()[0].runs, 1, "one run counts once");

    // The next run: a fresh state of the same repository.
    rmSync(join(runDir, "state.json"));
    const init = ship("milestone", "init").json();
    assert.equal(init.imported_failures[0].command, "pnpm test sim");
    assert.match(init.imported_failures[0].from, /^run /);
    const id = init.imported_failures[0].id;
    assert.equal(
      ship("milestone", "carry", "--clear", id).json().open.length,
      0
    );
    assert.deepEqual(open(), []);
  });

  test("start removes untracked zz- probes and lists other untracked files", () => {
    setup(milestone("M1"));
    mkdirSync(join(repo, "e2e"), { recursive: true });
    writeFileSync(join(repo, "e2e", "zz-debug.spec.ts"), "x");
    writeFileSync(join(repo, "zz-debug.json"), "{}");
    writeFileSync(join(repo, "wip.ts"), "x");
    const out = ship("milestone", "start", "M1", "--base", SHA1).json();
    assert.deepEqual(out.removed_probes.sort(), [
      "e2e/zz-debug.spec.ts",
      "zz-debug.json"
    ]);
    assert.deepEqual(out.untracked, ["wip.ts"]);
    assert.equal(existsSync(join(repo, "zz-debug.json")), false);
    assert.ok(
      jsonl("decisions.jsonl").some((d) => /probe file/.test(d.decision))
    );
  });

  test("a refused start leaves the probes in place", () => {
    setup(milestone("M1"));
    writeFileSync(join(repo, "zz-debug.json"), "{}");
    const r = ship("milestone", "start", "M9", "--base", SHA1);
    assert.notEqual(r.status, 0);
    assert.equal(existsSync(join(repo, "zz-debug.json")), true);
  });

  test("growth counts what a compaction dropped, per milestone", () => {
    setup(milestone("M1"), milestone("M2", { depends: "M1" }));
    const boundary = { type: "system", subtype: "compact_boundary" };
    const first = [
      prompt("M1"),
      call(14000),
      call(360000),
      JSON.stringify(boundary),
      call(40000),
      call(90000)
    ];
    agentTranscript("a1", first);
    ship("milestone", "start", "M1", "--base", SHA1);
    built("M1");
    const m1 = ship("milestone", "agent", "M1", "--agent-id", "a1").json();
    assert.equal(m1.usage.compactions, 1);
    // 360500 before the compaction, 40000 after it.
    assert.equal(m1.usage.dropped_tokens, 320500);
    assert.equal(m1.usage.growth, 90500 - 14000 + 320500);
    ship("milestone", "finish", "M1", "--status", "done", "--commit", SHA2);
    // The next milestone of the same builder does not count it again.
    agentTranscript("a1", [...first, call(120000)]);
    ship("milestone", "start", "M2", "--base", SHA2);
    built("M2");
    const m2 = ship("milestone", "agent", "M2", "--agent-id", "a1").json();
    assert.equal(m2.continued, true);
    assert.equal(m2.usage.compactions, 0);
    assert.equal(m2.usage.growth, 30000);
  });

  test("a frozen config that still holds ship.session is read without it", () => {
    init({ ship: { session: { limit_tokens: 1, step_tokens: 1 } } });
    assert.equal(ship("next").json().action, "run");
  });
});
