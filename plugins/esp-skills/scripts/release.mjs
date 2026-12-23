#!/usr/bin/env node
// esp-skills release wait for esp-orchestrate: from merged pull requests of a
// library to its published packages, with no session.
//
// For a repository that releases with a version pull request (changesets, for
// example): the release workflow runs on each push to the base branch, opens
// or updates that pull request, and publishes once it is merged. The script
// waits for the version pull request that holds the given commits, merges it
// once its CI passed, then waits for the workflow to publish.
//
// Every poll reads where the release stands from GitHub alone, so a rerun after
// an interrupted wait goes on from there, and never merges twice. It also finds
// a release that someone else finished.
//
//   release.mjs --repo <owner/name> --project-dir <checkout> --commits <sha,...>
//     [--after <sha,...>] --branch <version branch> --workflow <file> [--merge auto|human]
//     [--checks required|none-expected] [--state <file>] [--timeout-minutes <n>]
//     [--interval-seconds <n>] [--run-dir <path>] [--once]
//
// The state file, the last stdout line and the exit codes are those of
// wait-for.mjs, so orchestrate.mjs records the result like any other wait.

import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigError, expandHome, loadConfig } from "./config.mjs";
import { requireKnownOption } from "./lib/cli-options.mjs";
import {
  buildContext,
  CHECKS_MODES,
  cmdMerge,
  MergeError,
  report
} from "./merge-ready.mjs";
import { now as runsNow } from "./runs.mjs";
import {
  MAX_GH_ERRORS,
  openState,
  readJson,
  WaitForError,
  waitSettings,
  writeJson
} from "./wait-for.mjs";

export const KIND = "release";
/** Polls in a row with no version pull request, after the workflow ran. */
export const MISSING_POLLS = 3;
const LIST_LIMIT = 20;
const SHORT_SHA = 7;
const PULL_FIELDS =
  "number,url,state,headRefOid,mergeCommit,mergedAt,isCrossRepository";
const RUN_FIELDS =
  "[.workflow_runs[] | {id, head: .head_sha, status, conclusion, attempt: .run_attempt, url: .html_url}]";

const short = (sha) => String(sha ?? "").slice(0, SHORT_SHA);

// ---------------------------------------------------------------------------
// GitHub
// ---------------------------------------------------------------------------

/** A `gh`-backed client. `ESP_GH_CMD` (a JSON array) replaces `gh`, for tests. */
export function ghClient(env = process.env) {
  const prefix = env.ESP_GH_CMD ? JSON.parse(env.ESP_GH_CMD) : ["gh"];
  const call = (args) => {
    const res = spawnSync(prefix[0], [...prefix.slice(1), ...args], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true
    });
    if (res.error)
      throw new WaitForError(`gh could not run: ${res.error.message}`);
    return res;
  };
  const fail = (args, res) => {
    throw new WaitForError(
      `gh ${args.slice(0, 2).join(" ")} failed: ${(res.stderr || res.stdout || "").trim()}`
    );
  };
  const json = (args, { missing } = {}) => {
    const res = call(args);
    if (res.status !== 0) {
      if (missing !== undefined && /HTTP 404/.test(`${res.stderr}`))
        return missing;
      fail(args, res);
    }
    try {
      return JSON.parse(res.stdout);
    } catch {
      throw new WaitForError(
        `gh ${args.slice(0, 2).join(" ")} printed invalid JSON`
      );
    }
  };
  return {
    defaultBranch(repo) {
      return json(["api", `repos/${repo}`, "--jq", "{branch: .default_branch}"])
        .branch;
    },
    /** The pull requests of the version branch, of every state, newest first. */
    pulls(repo, branch) {
      return json([
        "pr",
        "list",
        "--repo",
        repo,
        "--head",
        branch,
        "--state",
        "all",
        "--limit",
        String(LIST_LIMIT),
        "--json",
        PULL_FIELDS
      ])
        .filter((p) => !p.isCrossRepository)
        .map((p) => ({
          number: p.number,
          url: p.url,
          state: p.state,
          head: p.headRefOid,
          merge_commit: p.mergeCommit?.oid ?? null
        }))
        .sort((a, b) => b.number - a.number);
    },
    /** The runs of the workflow on the base branch, newest first. */
    runs(repo, workflow, branch) {
      return json([
        "api",
        `repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?branch=${encodeURIComponent(branch)}&per_page=${LIST_LIMIT}`,
        "--jq",
        RUN_FIELDS
      ]);
    },
    /** Whether the history of `head` holds the commit `sha`. */
    contains(repo, sha, head) {
      const { status } = json(
        ["api", `repos/${repo}/compare/${sha}...${head}`, "--jq", "{status}"],
        { missing: {} }
      );
      return status === "ahead" || status === "identical";
    },
    /**
     * The changesets not released yet at a commit. While one is left, the
     * workflow opens another version pull request instead of publishing.
     */
    changesets(repo, sha) {
      return json(
        [
          "api",
          `repos/${repo}/contents/.changeset?ref=${sha}`,
          "--jq",
          "[.[].name]"
        ],
        { missing: [] }
      ).filter((name) => /\.md$/i.test(name) && !/^readme\.md$/i.test(name));
    },
    rerun(repo, id) {
      const args = ["run", "rerun", String(id), "--repo", repo];
      const res = call(args);
      if (res.status !== 0) fail(args, res);
    },
    /** `[{ name, version }]`: the public packages a version pull request changed. */
    packages(repo, pull) {
      const files = json([
        "api",
        `repos/${repo}/pulls/${pull.number}/files?per_page=100`,
        "--jq",
        '[.[] | select(.status != "removed") | .filename | select(test("(^|/)package\\\\.json$"))]'
      ]);
      return files
        .map((path) =>
          json([
            "api",
            `repos/${repo}/contents/${path}?ref=${pull.merge_commit}`,
            "--jq",
            ".content | gsub(\"\\n\"; \"\") | @base64d | fromjson | {name, version, private}"
          ])
        )
        .filter((p) => p.name && p.version && !p.private)
        .map(({ name, version }) => ({ name, version }));
    }
  };
}

/** The same client, with the answers that never change kept. */
function remember(client) {
  const kept = new Map();
  const once =
    (name) =>
    (...args) => {
      const key = JSON.stringify([name, ...args]);
      if (!kept.has(key)) kept.set(key, client[name](...args));
      return kept.get(key);
    };
  return {
    ...client,
    defaultBranch: once("defaultBranch"),
    contains: once("contains"),
    changesets: once("changesets")
  };
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

const wait = (detail, extra = {}) => ({ status: "waiting", detail, ...extra });
const stop = (status, detail, extra = {}) => ({ status, detail, ...extra });
/** The first items of a newest-first list that pass: no older one can. */
function newest(list, test) {
  const end = list.findIndex((item) => !test(item));
  return end === -1 ? list : list.slice(0, end);
}
const isActive = (run) => run.status !== "completed";
const succeeded = (run) => run.conclusion === "success";

/**
 * A run that did not succeed: rerun it once per wait, then stop. `state.reruns`
 * holds the attempt each run had when it was sent again.
 */
function retryRun({ client, spec, state }, run, what) {
  const before = state.reruns?.[run.id];
  if (before === undefined) {
    client.rerun(spec.repo, run.id);
    state.reruns = { ...state.reruns, [run.id]: run.attempt };
    return wait(`${what} ended ${run.conclusion}: sent again once`);
  }
  if (run.attempt <= before) return wait(`${what} starts again`);
  return stop(
    "failed",
    `${what} ended ${run.conclusion} twice: ${run.url}. Nothing more is published until it passes`
  );
}

/** Take the open version pull request to its merge. */
async function mergePull({ gate, spec }, pull) {
  const extra = { pull };
  const rep = gate.report(pull.url);
  const why = rep.conditions
    .filter((c) => c.status !== "pass")
    .map((c) => c.reason)
    .join("; ");
  const failing = (name) =>
    rep.conditions.some((c) => c.name === name && c.status === "fail");
  switch (rep.outcome) {
    case "ready":
      break;
    case "merged":
    case "queued":
    case "pending":
      return wait(`${pull.url}: ${why || rep.outcome}`, extra);
    case "behind":
    case "conflict":
      // The workflow rebuilds the branch on each push to the base.
      return wait(`${pull.url} is updated by the release workflow`, extra);
    case "blocked":
      if (failing("checks") && !failing("ci-approval"))
        return stop("failed", `${pull.url}: ${why}`, extra);
      return stop("awaiting-human", `${pull.url}: ${why}`, extra);
    default:
      return stop(
        "awaiting-human",
        `${pull.url} cannot be merged (${rep.outcome}): ${why || rep.method?.error || "see the pull request"}`,
        extra
      );
  }
  if (spec.checks !== "none-expected" && gate.checkCount(pull.number) === 0)
    return stop(
      "awaiting-human",
      `${pull.url} has no CI check: merge it by hand, or set release.checks to none-expected in the config of ${spec.repo} when it runs none`,
      extra
    );
  if (spec.merge !== "auto")
    return stop(
      "awaiting-human",
      `${pull.url} is ready: the merge policy of ${spec.repo} leaves the merge to a person`,
      extra
    );
  const block = await gate.merge(pull.url);
  if (block.status === "merged")
    return wait(`merged ${pull.url}: the release workflow publishes`, extra);
  if (block.outputs.outcome === "disabled")
    return stop(
      "awaiting-human",
      `${pull.url} is ready, and merge.enabled is false in ${spec.repo}: merge it by hand`,
      extra
    );
  return wait(`${pull.url}: ${block.summary}`, extra);
}

/**
 * Where the release stands, and the one step that moves it: `{ status, detail,
 * pull?, packages? }`, with `status` one of waiting, done, failed or
 * awaiting-human.
 */
export async function releaseStep(ctx) {
  const { client, spec, state } = ctx;
  const { repo } = spec;
  const base = client.defaultBranch(repo);
  const holds = (head, commits) =>
    commits.every((sha) => client.contains(repo, sha, head));
  // The runs first: a run seen as finished has already opened its pull request.
  const runs = client.runs(repo, spec.workflow, base);
  const pulls = client.pulls(repo, spec.branch);

  // By its head, not its merge commit: a commit that landed after the last
  // update of the version branch is in the merge, but not in the release.
  const merged = newest(
    pulls.filter((p) => p.state === "MERGED" && p.merge_commit),
    (p) => holds(p.head, spec.commits)
  );
  const needed = [...spec.commits, ...(spec.after ?? [])];
  if (merged.length > 0) {
    const [version] = merged;
    const after = newest(runs, (r) => holds(r.head, [version.merge_commit]));
    const passed = after.filter((r) => !isActive(r) && succeeded(r));
    if (passed.some((r) => client.changesets(repo, r.head).length === 0)) {
      const versions = new Map();
      for (const pull of merged.toReversed())
        for (const p of client.packages(repo, pull)) versions.set(p.name, p);
      return stop("done", `${version.url} is merged and published`, {
        pull: version,
        packages: [...versions.values()]
      });
    }
    const what = `the release workflow on ${short(version.merge_commit)}`;
    if (after.some(isActive))
      return wait(`${what} is running`, { pull: version });
    if (after.length === 0)
      return wait(`${what} has not started`, { pull: version });
    if (passed.length === 0)
      return { ...retryRun(ctx, after[0], what), pull: version };
    // A changeset landed just before the merge: nothing was published, and the
    // workflow opened the next version pull request.
    needed.push(version.merge_commit);
  }

  const open = pulls.find((p) => p.state === "OPEN" && holds(p.head, needed));
  if (open) {
    state.missing = 0;
    return mergePull(ctx, open);
  }

  const covering = newest(runs, (r) => holds(r.head, needed));
  const what = `the release workflow on ${short(needed.at(-1))}`;
  if (covering.length === 0) return wait(`${what} has not started`);
  if (covering.some(isActive)) return wait(`${what} is running`);
  if (!covering.some(succeeded)) return retryRun(ctx, covering[0], what);
  state.missing = (state.missing ?? 0) + 1;
  if (state.missing < MISSING_POLLS)
    return wait(`no version pull request on ${spec.branch} yet`);
  return stop(
    "failed",
    `The release workflow of ${repo} passed, but opened no version pull request on ${spec.branch}: the merged work most likely has no changeset`
  );
}

// ---------------------------------------------------------------------------
// The wait
// ---------------------------------------------------------------------------

/**
 * Take the release to its end (`done`), to what stops it (`failed`,
 * `awaiting-human`), or to the deadline (`awaiting-human`). `ctx` carries
 * `client`, `gate` (`report`, `merge`, `checkCount`), `now`, `sleep`, `log`
 * and the optional `statePath`.
 */
export async function runRelease(
  ctx,
  spec,
  { timeoutMinutes, intervalSeconds, once = false }
) {
  const { now, sleep, log = () => {}, statePath = null } = ctx;
  const target = `${spec.repo} ${spec.commits.map(short).join(",")}`;
  const state = openState(readJson(statePath), {
    kind: KIND,
    target,
    timeoutMinutes,
    at: now()
  });
  state.status = "waiting";
  writeJson(statePath, state);
  const client = remember(ctx.client);
  const deadline = Date.parse(state.deadline);

  const outcome = (step, summary) => {
    const block = {
      status: step.status,
      summary,
      outputs: {
        kind: KIND,
        target,
        deadline: state.deadline,
        polls: state.polls,
        repo: spec.repo,
        ...(step.pull ? { pr: step.pull } : {}),
        ...(step.packages ? { packages: step.packages } : {}),
        ...(step.timed_out ? { timed_out: true } : {})
      }
    };
    if (["failed", "awaiting-human"].includes(step.status))
      block.blockers = [summary];
    state.status = step.status;
    if (step.status !== "waiting") {
      state.ended_at = now().toISOString();
      state.summary = summary;
      state.outputs = block.outputs;
    }
    writeJson(statePath, state);
    return block;
  };

  for (;;) {
    state.polls += 1;
    let step;
    try {
      step = await releaseStep({ client, gate: ctx.gate, spec, state });
      state.errors = 0;
    } catch (err) {
      if (!(err instanceof WaitForError) && !(err instanceof MergeError))
        throw err;
      state.errors += 1;
      step =
        state.errors > MAX_GH_ERRORS
          ? stop("failed", `${err.message} (${state.errors} errors in a row)`)
          : wait(`${err.message} (retrying)`);
    }
    if (step.status === "done") {
      const list = (step.packages ?? [])
        .map((p) => `${p.name} ${p.version}`)
        .join(", ");
      return outcome(step, `Released ${list || spec.repo}: ${step.detail}.`);
    }
    if (step.status !== "waiting")
      return outcome(step, `The release stopped: ${step.detail}.`);
    const remaining = deadline - now().getTime();
    if (remaining <= 0)
      return outcome(
        { ...step, status: "awaiting-human", timed_out: true },
        `The release of ${spec.repo} is not finished at the deadline (${state.deadline}), last: ${step.detail}. A rerun goes on with a new deadline.`
      );
    if (once) return outcome(step, `Not yet: ${step.detail}.`);
    writeJson(statePath, state);
    log(`poll ${state.polls}: ${step.detail}`);
    await sleep(Math.min(intervalSeconds * 1000, remaining));
  }
}

/** The merge gate of the library, under the configuration of its checkout. */
export function mergeGate({ projectDir, checks }, env = process.env) {
  const ctx = buildContext({ "project-dir": projectDir, checks }, env, {
    inspectWorktree: () => null,
    log: () => {}
  });
  return {
    report: (url) => report(ctx, url),
    merge: (url) => cmdMerge(ctx, url),
    checkCount: (number) => ctx.client.checks(number).length
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const USAGE = `Usage: release.mjs --repo <owner/name> --project-dir <checkout>
         --commits <sha,...> --branch <branch> --workflow <file> [options]

Takes the version pull request that holds the commits to its merge, once its CI
passed, then waits for the release workflow to publish.

Options:
  --after <sha,...>       Fixes merged later: a version pull request still open must hold
                          them too
  --merge <policy>        auto (default) merges it; any other leaves it to a person
  --checks <mode>         required (default) or none-expected (the repository runs no CI)
  --state <file>          Persisted clock: a rerun keeps the deadline until the wait ends
  --timeout-minutes <n>   Deadline (default: orchestrate.wait.timeout_minutes, 60)
  --interval-seconds <n>  Poll interval (default: orchestrate.wait.interval_seconds, 30)
  --run-dir <path>        Read these defaults from the run snapshot
  --once                  Check once; status waiting when not finished

Output (last stdout line, JSON): { status: done|awaiting-human|failed|waiting,
summary, outputs: { kind, repo, pr, packages: [{ name, version }], ... } }

Exit codes: 0 done, awaiting-human or waiting (--once); 1 failed; 2 usage error.

Environment:
  ESP_GH_CMD              JSON array replacing the gh command (tests)
  ESP_RUNS_NOW            Fixed clock (tests)`;

const BOOLEAN_OPTIONS = new Set(["once", "help"]);
const REQUIRED = ["repo", "project-dir", "commits", "branch", "workflow"];
const KNOWN_OPTIONS = new Set([
  ...BOOLEAN_OPTIONS,
  ...REQUIRED,
  "after",
  "merge",
  "checks",
  "state",
  "timeout-minutes",
  "interval-seconds",
  "run-dir"
]);

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--"))
      throw new WaitForError(`Unexpected argument: ${arg}`, 2);
    const eq = arg.indexOf("=");
    const key = arg.slice(2, eq === -1 ? undefined : eq);
    requireKnownOption(key, KNOWN_OPTIONS, WaitForError);
    if (BOOLEAN_OPTIONS.has(key)) {
      options[key] = true;
      continue;
    }
    const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
    if (value === undefined)
      throw new WaitForError(`--${key} requires a value`, 2);
    options[key] = value;
  }
  return options;
}

export async function run(argv, env = process.env, io = {}) {
  const options = parseArgs(argv);
  if (options.help) return { output: USAGE, exitCode: 0 };
  for (const key of REQUIRED)
    if (!options[key]) throw new WaitForError(`--${key} is required`, 2);
  if (options.checks !== undefined && !CHECKS_MODES.includes(options.checks))
    throw new WaitForError(`--checks must be ${CHECKS_MODES.join(" or ")}`, 2);
  const path = (value) => (value ? resolve(expandHome(value)) : null);
  const projectDir = path(options["project-dir"]);
  const { config } = loadConfig({
    projectDir,
    runDir: path(options["run-dir"]),
    env
  });
  const spec = {
    repo: options.repo,
    commits: options.commits.split(",").filter(Boolean),
    after: (options.after ?? "").split(",").filter(Boolean),
    branch: options.branch,
    workflow: options.workflow,
    merge: options.merge ?? "auto",
    checks: options.checks ?? "required"
  };
  const block = await runRelease(
    {
      client: io.client ?? ghClient(env),
      gate: io.gate ?? mergeGate({ projectDir, checks: spec.checks }, env),
      now: io.now ?? (() => runsNow(env)),
      sleep: io.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms))),
      log: io.log ?? ((line) => process.stderr.write(`[release] ${line}\n`)),
      statePath: path(options.state)
    },
    spec,
    {
      ...waitSettings(options, config.orchestrate?.wait),
      once: Boolean(options.once)
    }
  );
  return {
    output: JSON.stringify(block),
    exitCode: block.status === "failed" ? 1 : 0
  };
}

async function main() {
  try {
    const { output, exitCode } = await run(process.argv.slice(2));
    process.stdout.write(`${output}\n`);
    process.exitCode = exitCode;
  } catch (err) {
    const known =
      err instanceof WaitForError ||
      err instanceof MergeError ||
      err instanceof ConfigError;
    process.stderr.write(
      `release error: ${known ? err.message : (err.stack ?? err)}\n`
    );
    process.exitCode = known ? (err.exitCode ?? 1) : 1;
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
