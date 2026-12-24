#!/usr/bin/env node
// esp-skills merge gate for esp-merge.
//
// Decides whether a pull request may merge, under objective conditions only,
// and with which method the repository allows. The model never decides that a
// pull request is mergeable: it runs this script, and acts on its outcome
// (update the branch when behind, wait when checks are pending, stop otherwise).
//
// Commands:
//   check [pr]   Evaluate every merge condition, print the report
//   method [pr]  Resolve the merge method, print it
//   merge [pr]   Check again right before merging, merge, clean up, log the
//                decision, print the outcome as JSON ({ status, summary, outputs })
//   wait-merge [pr]  Wait for someone else to merge or close the pull request,
//                print the outcome as JSON ({ status, summary, outputs })
//   ci-approval [pr]  Whether GitHub holds workflow runs of the head commit for
//                an approval (exit 1 while it does)
//
// Exit codes: 0 ok (check and method when they ran, read `ready` / `method`;
// merge and wait-merge with any status but failed), 1 failed, 2 usage error.

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ConfigError,
  expandHome,
  findRepoRoot,
  loadConfig
} from "./config.mjs";
import {
  classifyChecks,
  fetchChecks,
  fetchHeldRuns,
  heldReason
} from "./lib/checks.mjs";
import { requireKnownOption } from "./lib/cli-options.mjs";
import { knownWorktreesRoots, realPath } from "./lib/roots.mjs";
import { appendDecision } from "./runs.mjs";
import { prArgument, repoFromUrl } from "./wait-for-review.mjs";

export class MergeError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = "MergeError";
    this.exitCode = exitCode;
  }
}

export const METHODS = ["squash", "rebase", "merge"];
export const CHECKS_MODES = ["required", "none-expected"];
export const MERGE_WAIT_FILE = "merge-wait.json";
export const CONDITIONS = [
  "open",
  "halt",
  "draft",
  "changes-requested",
  "threads",
  "checks",
  "ci-approval",
  "up-to-date",
  "branch-protection"
];
const SHORT_SHA = 7;
const UNREGISTERED = "(not registered yet)";
const HALTED_RUN_STATUSES = new Set(["halted", "failed", "canceled"]);

// ---------------------------------------------------------------------------
// gh client
// ---------------------------------------------------------------------------

function parseJsonLines(text) {
  return String(text ?? "")
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));
}

const SETTINGS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    squashMergeAllowed rebaseMergeAllowed mergeCommitAllowed deleteBranchOnMerge
    pullRequest(number: $number) { isMergeQueueEnabled isInMergeQueue }
  }
}`;

const PROTECTION_QUERY = `query($owner: String!, $name: String!, $ref: String!) {
  repository(owner: $owner, name: $name) {
    ref(qualifiedName: $ref) { branchProtectionRule { requiresLinearHistory } }
  }
}`;

const THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $endCursor) {
        pageInfo { hasNextPage endCursor }
        nodes { isResolved comments(first: 1) { nodes { url } } }
      }
    }
  }
}`;

const PR_FIELDS = [
  "number",
  "url",
  "state",
  "isDraft",
  "headRefOid",
  "headRefName",
  "baseRefName",
  "isCrossRepository",
  "mergeable",
  "mergeStateStatus",
  "reviewDecision",
  "latestReviews",
  "autoMergeRequest",
  "mergeCommit"
].join(",");

/** A `gh`-backed client. `ESP_GH_CMD` (a JSON array) replaces `gh`, for tests. */
export function ghClient({ cwd, env = process.env } = {}) {
  const prefix = env.ESP_GH_CMD ? JSON.parse(env.ESP_GH_CMD) : ["gh"];
  const call = (args) => {
    const res = spawnSync(prefix[0], [...prefix.slice(1), ...args], {
      cwd,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true
    });
    if (res.error)
      throw new MergeError(`gh could not run: ${res.error.message}`);
    return res;
  };
  const gh = (args, { okStatuses = [0] } = {}) => {
    const res = call(args);
    if (!okStatuses.includes(res.status))
      throw new MergeError(
        `gh ${args.slice(0, 3).join(" ")} failed: ${(res.stderr || res.stdout).trim()}`
      );
    return res.stdout;
  };
  const graphql = (query, vars, jq) => {
    const args = ["api", "graphql", "-f", `query=${query}`];
    for (const [key, value] of Object.entries(vars))
      args.push(typeof value === "number" ? "-F" : "-f", `${key}=${value}`);
    if (jq) args.push("--jq", jq);
    return gh(args);
  };
  return {
    pr(target) {
      const args = ["pr", "view"];
      if (target) args.push(String(target));
      args.push("--json", PR_FIELDS);
      const pr = JSON.parse(gh(args));
      return {
        number: pr.number,
        url: pr.url,
        state: pr.state,
        draft: Boolean(pr.isDraft),
        head: pr.headRefOid,
        branch: pr.headRefName,
        base: pr.baseRefName,
        cross_repository: Boolean(pr.isCrossRepository),
        mergeable: pr.mergeable ?? "UNKNOWN",
        merge_state: pr.mergeStateStatus ?? "UNKNOWN",
        review_decision: pr.reviewDecision || null,
        latest_reviews: (pr.latestReviews ?? []).map((r) => ({
          login: r.author?.login ?? null,
          state: r.state
        })),
        auto_merge: Boolean(pr.autoMergeRequest),
        merge_commit: pr.mergeCommit?.oid ?? null
      };
    },
    commitDate(repo, sha) {
      try {
        return (
          gh([
            "api",
            `repos/${repo}/commits/${sha}`,
            "--jq",
            ".commit.committer.date"
          ]).trim() || null
        );
      } catch {
        return null;
      }
    },
    checks(number, { required = false } = {}) {
      return fetchChecks(call, number, { required, ErrorClass: MergeError });
    },
    heldRuns(repo, sha) {
      return fetchHeldRuns(call, repo, sha, { ErrorClass: MergeError });
    },
    unresolvedThreads(repo, number) {
      const [owner, name] = repo.split("/");
      const args = [
        "api",
        "graphql",
        "--paginate",
        "-f",
        `query=${THREADS_QUERY}`,
        "-F",
        `owner=${owner}`,
        "-F",
        `name=${name}`,
        "-F",
        `number=${number}`,
        "--jq",
        ".data.repository.pullRequest.reviewThreads.nodes[] | select(.isResolved | not) | {url: .comments.nodes[0].url}"
      ];
      return parseJsonLines(gh(args)).map((t) => t.url ?? null);
    },
    compare(repo, base, head) {
      const out = gh([
        "api",
        `repos/${repo}/compare/${encodeURIComponent(base)}...${head}`,
        "--jq",
        "{status, ahead_by, behind_by}"
      ]);
      return JSON.parse(out);
    },
    settings(repo, number) {
      const [owner, name] = repo.split("/");
      const out = graphql(
        SETTINGS_QUERY,
        { owner, name, number: Number(number) },
        ".data.repository"
      );
      const data = JSON.parse(out);
      return {
        squash: Boolean(data.squashMergeAllowed),
        rebase: Boolean(data.rebaseMergeAllowed),
        merge: Boolean(data.mergeCommitAllowed),
        delete_branch_on_merge: Boolean(data.deleteBranchOnMerge),
        merge_queue: Boolean(data.pullRequest?.isMergeQueueEnabled),
        in_merge_queue: Boolean(data.pullRequest?.isInMergeQueue)
      };
    },
    rules(repo, branch) {
      const res = call([
        "api",
        "--paginate",
        `repos/${repo}/rules/branches/${encodeURIComponent(branch)}`,
        "--jq",
        ".[] | {type, parameters}"
      ]);
      if (res.status !== 0) {
        const out = `${res.stderr}${res.stdout}`;
        if (/HTTP 404|Not Found/i.test(out)) return [];
        // A private repository on a free plan answers 403 "Upgrade to GitHub Pro": rulesets are not enforced there.
        if (/HTTP 403/.test(out) && /Upgrade to GitHub Pro/i.test(out))
          return [];
        throw new MergeError(
          `gh api rules failed: ${(res.stderr || res.stdout).trim()}`
        );
      }
      return parseJsonLines(res.stdout);
    },
    protection(repo, branch) {
      // Classic branch protection is only readable with enough permission: null when unknown.
      const [owner, name] = repo.split("/");
      try {
        const out = graphql(
          PROTECTION_QUERY,
          { owner, name, ref: `refs/heads/${branch}` },
          ".data.repository.ref.branchProtectionRule"
        );
        const rule =
          out.trim() === "" || out.trim() === "null" ? null : JSON.parse(out);
        return rule
          ? { linear_history: Boolean(rule.requiresLinearHistory) }
          : { linear_history: false };
      } catch {
        return null;
      }
    },
    merge(number, { method, head, auto = false }) {
      const args = ["pr", "merge", String(number), `--${method}`];
      if (head) args.push("--match-head-commit", head);
      if (auto) args.push("--auto");
      return gh(args).trim();
    },
    deleteBranch(repo, branch) {
      const res = call([
        "api",
        "-X",
        "DELETE",
        `repos/${repo}/git/refs/heads/${branch}`
      ]);
      if (res.status === 0) return "deleted";
      if (
        /Reference does not exist|HTTP 422|HTTP 404/i.test(
          `${res.stderr}${res.stdout}`
        )
      )
        return "already-deleted";
      throw new MergeError(
        `Deleting branch ${branch} failed: ${(res.stderr || res.stdout).trim()}`
      );
    }
  };
}

// ---------------------------------------------------------------------------
// Method resolution
// ---------------------------------------------------------------------------

const QUEUE_METHODS = { MERGE: "merge", SQUASH: "squash", REBASE: "rebase" };

/** Combine repository settings, rulesets and classic protection into one policy. */
export function mergePolicy(settings, rules = [], protection = null) {
  let allowed = METHODS.filter((m) => settings[m]);
  const rulesetMethods = rules
    .filter(
      (r) =>
        r.type === "pull_request" &&
        Array.isArray(r.parameters?.allowed_merge_methods)
    )
    .map((r) =>
      r.parameters.allowed_merge_methods.map((m) => String(m).toLowerCase())
    );
  for (const methods of rulesetMethods)
    allowed = allowed.filter((m) => methods.includes(m));
  const queueRule = rules.find((r) => r.type === "merge_queue");
  const linearHistory =
    rules.some((r) => r.type === "required_linear_history") ||
    Boolean(protection?.linear_history);
  return {
    allowed,
    linear_history: linearHistory,
    linear_history_known:
      protection !== null ||
      rules.some((r) => r.type === "required_linear_history"),
    merge_queue: Boolean(settings.merge_queue || queueRule),
    queue_method: QUEUE_METHODS[queueRule?.parameters?.merge_method] ?? null,
    delete_branch_on_merge: Boolean(settings.delete_branch_on_merge)
  };
}

/**
 * Resolve the merge method (plan rules 2-5). `method` is `repo` or an explicit
 * method. Returns `{ method, queue, allowed, reason, alternatives }`. An explicit
 * method the repository does not allow is an error, never a silent fallback.
 */
export function resolveMethod(
  policy,
  { method = "repo", preference = METHODS } = {}
) {
  const usable = policy.allowed.filter(
    (m) => !(policy.linear_history && m === "merge")
  );
  const excluded =
    policy.linear_history && policy.allowed.includes("merge")
      ? " (merge commits excluded: linear history required)"
      : "";
  if (method && method !== "repo") {
    if (!METHODS.includes(method))
      throw new MergeError(`Unknown merge method: ${method}`, 2);
    if (!usable.includes(method)) {
      const why = policy.allowed.includes(method)
        ? "linear history is required"
        : "the repository does not allow it";
      throw new MergeError(
        `Merge method ${method} is not allowed: ${why}. Allowed: ${usable.join(", ") || "none"}`
      );
    }
    return {
      method,
      queue: policy.merge_queue,
      allowed: usable,
      reason: policy.merge_queue
        ? `explicit method ${method}, then the merge queue decides`
        : `explicit method ${method} (merge.method or --method)`,
      alternatives: usable.filter((m) => m !== method)
    };
  }
  if (usable.length === 0)
    throw new MergeError(
      `No merge method is allowed on this repository${excluded}`
    );
  if (policy.merge_queue) {
    const chosen =
      policy.queue_method && usable.includes(policy.queue_method)
        ? policy.queue_method
        : firstPreferred(usable, preference);
    return {
      method: chosen,
      queue: true,
      allowed: usable,
      reason: `merge queue enabled on the base branch: enqueue, the queue decides${policy.queue_method ? ` (queue method ${policy.queue_method})` : ""}`,
      alternatives: []
    };
  }
  if (usable.length === 1) {
    return {
      method: usable[0],
      queue: false,
      allowed: usable,
      reason: `only method allowed${excluded}`,
      alternatives: []
    };
  }
  const chosen = firstPreferred(usable, preference);
  return {
    method: chosen,
    queue: false,
    allowed: usable,
    reason: `first allowed method in merge.preference [${preference.join(", ")}]${excluded}`,
    alternatives: usable.filter((m) => m !== chosen)
  };
}

function firstPreferred(usable, preference) {
  return preference.find((m) => usable.includes(m)) ?? usable[0];
}

// ---------------------------------------------------------------------------
// Conditions
// ---------------------------------------------------------------------------

/**
 * Read halt signals from a run directory: the run status, and Halt decisions
 * that no later operator decision references (an operator decision whose
 * `refs` names the Halt decision ID lifts it).
 */
export function haltSignals(runDir) {
  if (!runDir) return { known: false, reasons: [] };
  const reasons = [];
  const runPath = join(runDir, "run.json");
  if (existsSync(runPath)) {
    const run = JSON.parse(readFileSync(runPath, "utf8"));
    if (HALTED_RUN_STATUSES.has(run.status))
      reasons.push(`run status is ${run.status}`);
  }
  const decisionsPath = join(runDir, "decisions.jsonl");
  if (existsSync(decisionsPath)) {
    const decisions = parseJsonLines(readFileSync(decisionsPath, "utf8"));
    const lifted = new Set(
      decisions
        .filter((d) => d.source === "operator")
        .flatMap((d) => d.refs ?? [])
    );
    for (const d of decisions) {
      if (d["x-esp-class"] === "Halt" && !lifted.has(d.id))
        reasons.push(`${d.id}: ${d.decision}`);
    }
  }
  return { known: true, reasons };
}

function condition(name, status, reason, extra = {}) {
  return { name, status, reason, ...extra };
}

/** Classify checks (the shared module, kept as an export of this script). */
export { classifyChecks };

/**
 * Evaluate every merge condition from the gathered facts. Returns
 * `{ ready, outcome, conditions }`. Conditions are `pass`, `fail` or
 * `pending`. Outcomes, by precedence: `closed`, `merged`, `halted`, `blocked`
 * (a condition only a human or another skill can fix), `conflict`, `behind`
 * (update the branch and re-check), `pending` (checks running), `protected` (branch
 * protection unmet, never bypassed), `queued` (already in the merge queue),
 * `ready`.
 */
export function evaluate(facts, config = {}) {
  const { pr, checks, threads, compare, halt, policy } = facts;
  const conditions = [];

  if (pr.state === "MERGED")
    conditions.push(condition("open", "fail", "already merged"));
  else if (pr.state !== "OPEN")
    conditions.push(
      condition(
        "open",
        "fail",
        `pull request is ${String(pr.state).toLowerCase()}`
      )
    );
  else conditions.push(condition("open", "pass", "open"));

  if (!halt?.known)
    conditions.push(
      condition("halt", "pass", "no run directory, no halt recorded")
    );
  else if (halt.reasons.length > 0)
    conditions.push(
      condition("halt", "fail", `halt recorded: ${halt.reasons.join("; ")}`)
    );
  else conditions.push(condition("halt", "pass", "no halt in the run"));

  conditions.push(
    pr.draft
      ? condition("draft", "fail", "pull request is a draft")
      : condition("draft", "pass", "ready for review")
  );

  const requesting = (pr.latest_reviews ?? [])
    .filter((r) => r.state === "CHANGES_REQUESTED")
    .map((r) => r.login);
  if (requesting.length > 0 || pr.review_decision === "CHANGES_REQUESTED") {
    conditions.push(
      condition(
        "changes-requested",
        "fail",
        `changes requested${requesting.length ? ` by ${requesting.join(", ")}` : ""}`,
        { reviewers: requesting }
      )
    );
  } else
    conditions.push(
      condition("changes-requested", "pass", "no changes requested")
    );

  if (config.require_resolved_threads === false)
    conditions.push(
      condition(
        "threads",
        "pass",
        "not required (merge.require_resolved_threads)"
      )
    );
  else if (threads.length > 0)
    conditions.push(
      condition(
        "threads",
        "fail",
        `${threads.length} unresolved review thread(s)`,
        { threads }
      )
    );
  else
    conditions.push(
      condition("threads", "pass", "all review threads resolved")
    );

  const scopeLabel = checks.scope === "all" ? "checks" : "required checks";
  if (checks.failing.length > 0) {
    conditions.push(
      condition(
        "checks",
        "fail",
        `failing ${scopeLabel}: ${checks.failing.join(", ")}`,
        { failing: checks.failing, pending: checks.pending }
      )
    );
  } else if (checks.pending.length > 0) {
    conditions.push(
      condition(
        "checks",
        "pending",
        `pending ${scopeLabel}: ${checks.pending.join(", ")}`,
        { pending: checks.pending }
      )
    );
  } else {
    conditions.push(
      condition(
        "checks",
        "pass",
        checks.passing.length
          ? `${checks.passing.length} ${scopeLabel} green`
          : `no ${scopeLabel}`
      )
    );
  }

  // Listed only when it fails: most repositories never hold a workflow run.
  if (facts.held?.length > 0)
    conditions.push(
      condition("ci-approval", "fail", heldReason(facts.held), {
        held: facts.held
      })
    );

  if (policy.merge_queue)
    conditions.push(
      condition("up-to-date", "pass", "merge queue keeps the branch up to date")
    );
  else if (pr.mergeable === "CONFLICTING" || pr.merge_state === "DIRTY") {
    conditions.push(
      condition(
        "up-to-date",
        "fail",
        `conflicts with ${pr.base}: update the branch and resolve`,
        { conflict: true, behind_by: compare?.behind_by ?? null }
      )
    );
  } else if ((compare?.behind_by ?? 0) > 0 || pr.merge_state === "BEHIND") {
    conditions.push(
      condition(
        "up-to-date",
        "fail",
        `behind ${pr.base} by ${compare?.behind_by ?? "some"} commit(s): update the branch and re-check`,
        { conflict: false, behind_by: compare?.behind_by ?? null }
      )
    );
  } else
    conditions.push(
      condition("up-to-date", "pass", `up to date with ${pr.base}`)
    );

  const others = conditions.filter((c) => c.name !== "branch-protection");
  const clean = others.every((c) => c.status === "pass");
  if (pr.state !== "OPEN") {
    conditions.push(
      condition(
        "branch-protection",
        "pass",
        "not evaluated: the pull request is not open"
      )
    );
  } else if (pr.review_decision === "REVIEW_REQUIRED") {
    conditions.push(
      condition(
        "branch-protection",
        "fail",
        "an approving review is required by branch protection"
      )
    );
  } else if (clean && pr.merge_state === "BLOCKED" && !policy.merge_queue) {
    conditions.push(
      condition(
        "branch-protection",
        "fail",
        "branch protection or rulesets block the merge (mergeStateStatus BLOCKED)"
      )
    );
  } else
    conditions.push(
      condition(
        "branch-protection",
        "pass",
        clean
          ? "no unmet protection rule reported"
          : "re-checked once the other conditions pass"
      )
    );

  const failed = (name) =>
    conditions.find((c) => c.name === name)?.status === "fail";
  let outcome;
  if (pr.state === "MERGED") outcome = "merged";
  else if (pr.state !== "OPEN") outcome = "closed";
  else if (failed("halt")) outcome = "halted";
  else if (
    ["draft", "changes-requested", "threads", "checks", "ci-approval"].some(
      failed
    )
  )
    outcome = "blocked";
  else if (failed("up-to-date"))
    outcome = conditions.find((c) => c.name === "up-to-date").conflict
      ? "conflict"
      : "behind";
  else if (conditions.some((c) => c.status === "pending")) outcome = "pending";
  else if (failed("branch-protection")) outcome = "protected";
  else if (policy.in_merge_queue || pr.auto_merge) outcome = "queued";
  else outcome = "ready";
  return { ready: outcome === "ready", outcome, conditions };
}

// ---------------------------------------------------------------------------
// Gathering facts
// ---------------------------------------------------------------------------

/** Read everything the conditions and the method need, through the client. */
export function gather(ctx, target) {
  const { client, config, runDir } = ctx;
  const merge = config.merge ?? {};
  const pr = client.pr(target);
  const repo = repoFromUrl(pr.url);
  const settings = client.settings(repo, pr.number);
  const rules = client.rules(repo, pr.base);
  const protection = client.protection(repo, pr.base);
  const policy = {
    ...mergePolicy(settings, rules, protection),
    in_merge_queue: settings.in_merge_queue
  };
  const open = pr.state === "OPEN";
  const all = open ? client.checks(pr.number) : [];
  const required = open ? client.checks(pr.number, { required: true }) : [];
  const checks = classifyChecks(all, required, {
    requireGreen: merge.require_green_checks !== false
  });
  // Checks register a short time after a push: an empty list on a head
  // committed within the grace period is pending, not "no checks". With
  // --checks none-expected the pull request runs no checks: no grace period.
  if (
    open &&
    all.length === 0 &&
    ctx.checks !== "none-expected" &&
    typeof client.commitDate === "function"
  ) {
    const grace = config["fix-review"]?.wait?.checks_grace_seconds ?? 120;
    const since = Date.parse(client.commitDate(repo, pr.head) ?? "");
    const at = (ctx.now ?? (() => new Date()))().getTime();
    if (Number.isFinite(since) && at - since < grace * 1000)
      checks.pending = [...checks.pending, UNREGISTERED];
  }
  // A held run registers no check, so it would pass for "no checks".
  const held =
    open &&
    ctx.checks !== "none-expected" &&
    merge.require_green_checks !== false &&
    typeof client.heldRuns === "function"
      ? client.heldRuns(repo, pr.head)
      : [];
  if (held.length > 0)
    checks.pending = checks.pending.filter((c) => c !== UNREGISTERED);
  const threads =
    open && merge.require_resolved_threads !== false
      ? client.unresolvedThreads(repo, pr.number)
      : [];
  const compare =
    open && !policy.merge_queue ? client.compare(repo, pr.base, pr.head) : null;
  const halt = haltSignals(runDir);
  return { repo, pr, policy, checks, held, threads, compare, halt };
}

function shortHead(sha) {
  return String(sha ?? "").slice(0, SHORT_SHA);
}

/** The `check` report: facts, conditions, outcome and the resolved method. */
export function report(ctx, target) {
  const facts = gather(ctx, target);
  const merge = ctx.config.merge ?? {};
  const evaluation = evaluate(facts, merge);
  let method;
  try {
    method = resolveMethod(facts.policy, {
      method: ctx.method ?? merge.method ?? "repo",
      preference: merge.preference ?? METHODS
    });
  } catch (err) {
    if (!(err instanceof MergeError) || err.exitCode === 2) throw err;
    method = { method: null, error: err.message };
  }
  return {
    pr: facts.pr.number,
    url: facts.pr.url,
    repo: facts.repo,
    head: facts.pr.head,
    branch: facts.pr.branch,
    base: facts.pr.base,
    cross_repository: facts.pr.cross_repository,
    ready: evaluation.ready && Boolean(method.method),
    outcome:
      evaluation.ready && !method.method ? "blocked" : evaluation.outcome,
    conditions: evaluation.conditions,
    method,
    policy: facts.policy,
    enabled: merge.enabled !== false,
    auto_merge: Boolean(merge.use_auto_merge)
  };
}

/** When this call returns, whatever the deadline of the whole wait. */
const sliceEnd = (now, maxSeconds) =>
  maxSeconds === null ? Infinity : now().getTime() + maxSeconds * 1000;

/**
 * `check --wait`: poll while the only obstacle is pending checks. With
 * `maxSeconds`, a call that is still waiting then returns `waiting: true` with
 * the `deadline`, which the next call takes as `until`.
 */
export async function waitForChecks(
  ctx,
  target,
  { timeoutMinutes, pollSeconds = 30, maxSeconds = null, until = null }
) {
  const { sleep, now = () => new Date(), log = () => {} } = ctx;
  const deadline = until ?? now().getTime() + timeoutMinutes * 60_000;
  const slice = sliceEnd(now, maxSeconds);
  let polls = 0;
  for (;;) {
    polls += 1;
    const out = report(ctx, target);
    out.polls = polls;
    if (out.outcome !== "pending") return out;
    const remaining = deadline - now().getTime();
    if (remaining <= 0) {
      out.timed_out = true;
      return out;
    }
    if (now().getTime() >= slice) {
      out.waiting = true;
      out.deadline = new Date(deadline).toISOString();
      return out;
    }
    const pending =
      out.conditions.find((c) => c.name === "checks")?.pending ?? [];
    log(
      `poll ${polls}: waiting for ${pending.join(", ") || "checks"} on ${shortHead(out.head)}`
    );
    await sleep(
      Math.min(pollSeconds * 1000, remaining, slice - now().getTime())
    );
  }
}

// ---------------------------------------------------------------------------
// Waiting for a human merge
// ---------------------------------------------------------------------------

const MAX_WAIT_ERRORS = 3;

function readJson(path) {
  if (!path || !existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function writeJson(path, value) {
  if (!path) return;
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, path);
}

/**
 * `wait-merge`: poll the pull request until someone else merges it (`merged`),
 * closes it (`failed`), or the deadline passes (`awaiting-human`). With a run
 * directory, the deadline lives in `<run-dir>/merge-wait.json`: a rerun on the
 * same pull request after an interrupted wait keeps the first deadline, so a
 * wait cut into slices still ends at the time the first call set. A rerun after
 * a wait that ended (deadline reached, merged, closed) starts a new deadline.
 * With `maxSeconds`, a call still waiting then returns `waiting`.
 */
export async function waitForMerge(
  ctx,
  target,
  { timeoutMinutes, pollSeconds = 30, maxSeconds = null, until = null }
) {
  const { client, sleep, now = () => new Date(), log = () => {} } = ctx;
  const slice = sliceEnd(now, maxSeconds);
  const statePath = ctx.runDir ? join(ctx.runDir, MERGE_WAIT_FILE) : null;
  const previous = readJson(statePath);
  const startedAt = now();
  let pr = client.pr(target);
  const samePr =
    previous &&
    !previous.ended_at &&
    Number.isFinite(Date.parse(previous.deadline ?? "")) &&
    (String(previous.pr) === String(pr.number) || previous.url === pr.url);
  const state = samePr
    ? { ...previous, resumed_at: startedAt.toISOString() }
    : {
        pr: pr.number,
        url: pr.url,
        started_at: startedAt.toISOString(),
        deadline: new Date(
          until ?? startedAt.getTime() + timeoutMinutes * 60_000
        ).toISOString(),
        timeout_minutes: timeoutMinutes
      };
  state.status = "waiting";
  state.ended_at = null;
  writeJson(statePath, state);
  const deadline = Date.parse(state.deadline);
  let polls = 0;
  let errors = 0;

  const finish = (status, summary, extra = {}) => {
    state.status = status;
    state.ended_at = now().toISOString();
    state.polls = polls;
    writeJson(statePath, state);
    const block = {
      status,
      summary,
      max_risk: "low",
      pr: pr.url,
      outputs: {
        pr: pr.number,
        url: pr.url,
        merge_commit: pr.merge_commit ?? null,
        state: pr.state,
        deadline: state.deadline,
        polls,
        ...extra
      }
    };
    if (status !== "merged") block.blockers = [summary];
    return block;
  };

  for (;;) {
    polls += 1;
    if (pr.state === "MERGED")
      return finish(
        "merged",
        `#${pr.number} was merged${pr.merge_commit ? ` as ${shortHead(pr.merge_commit)}` : ""}.`
      );
    if (pr.state === "CLOSED")
      return finish("failed", `#${pr.number} was closed without merging.`, {
        reason: "closed"
      });
    const remaining = deadline - now().getTime();
    if (remaining <= 0)
      return finish(
        "awaiting-human",
        `#${pr.number} is still open at the merge wait deadline (${state.deadline}): merge or close it, then wait again: a rerun starts a new deadline.`,
        { timed_out: true }
      );
    if (now().getTime() >= slice) {
      state.polls = polls;
      writeJson(statePath, state);
      return {
        status: "waiting",
        summary: `#${pr.number} is still open. The deadline is ${state.deadline}: run the same command again${statePath ? "" : ", with --deadline"}.`,
        pr: pr.url,
        outputs: { pr: pr.number, url: pr.url, deadline: state.deadline, polls }
      };
    }
    log(
      `poll ${polls}: #${pr.number} is ${String(pr.state).toLowerCase()}, waiting for a merge until ${state.deadline}`
    );
    await sleep(
      Math.min(pollSeconds * 1000, remaining, slice - now().getTime())
    );
    try {
      pr = client.pr(target);
      errors = 0;
    } catch (err) {
      if (!(err instanceof MergeError)) throw err;
      errors += 1;
      if (errors >= MAX_WAIT_ERRORS) throw err;
      log(`poll ${polls}: ${err.message} (retrying)`);
    }
  }
}

/** The end of this call (--max-seconds) and of the whole wait (--deadline). */
function sliceSettings(options) {
  const until = options.deadline ? Date.parse(options.deadline) : null;
  if (Number.isNaN(until))
    throw new MergeError("--deadline must be an ISO 8601 time", 2);
  return {
    ...(options["max-seconds"] !== undefined
      ? {
          maxSeconds: positiveNumber(options["max-seconds"], "max-seconds", 1)
        }
      : {}),
    ...(until === null ? {} : { until })
  };
}

/**
 * `wait-merge` timeout and poll interval: the CLI options, else
 * merge.human_wait_minutes and merge.poll_seconds.
 */
export function mergeWaitSettings(options, merge = {}) {
  return {
    timeoutMinutes:
      options["wait-minutes"] !== undefined
        ? positiveNumber(options["wait-minutes"], "wait-minutes", 0)
        : (merge.human_wait_minutes ?? 1440),
    pollSeconds:
      options["poll-seconds"] !== undefined
        ? positiveNumber(options["poll-seconds"], "poll-seconds", 1)
        : (merge.poll_seconds ?? 30),
    ...sliceSettings(options)
  };
}

// ---------------------------------------------------------------------------
// Cleanup
// ---------------------------------------------------------------------------

function git(args, cwd) {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true
  });
  return res.status === 0 ? res.stdout.trim() : null;
}

function isInside(child, parent) {
  const rel = relative(realPath(resolve(parent)), realPath(resolve(child)));
  return (
    rel === "" ||
    (!rel.startsWith("..") && !rel.startsWith(sep) && !/^[a-z]:/i.test(rel))
  );
}

/** Worktree cleanup advice: remove a linked worktree under worktrees.root when cleanup allows it. */
export function worktreeCleanup(projectDir, worktrees = {}) {
  const top = git(["rev-parse", "--show-toplevel"], projectDir);
  const gitDir = git(["rev-parse", "--absolute-git-dir"], projectDir);
  const common = git(
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    projectDir
  );
  if (!top || !gitDir || !common || resolve(gitDir) === resolve(common))
    return { path: null, remove: false, reason: "not a linked worktree" };
  const main = resolve(common, "..");
  const roots = worktrees.root
    ? knownWorktreesRoots({ worktrees }, projectDir)
    : [];
  const policy = worktrees.cleanup ?? "on-merge";
  if (!roots.some((root) => isInside(top, root)))
    return {
      path: top,
      main,
      remove: false,
      reason: "worktree is not under worktrees.root"
    };
  if (policy === "never")
    return {
      path: top,
      main,
      remove: false,
      reason: "worktrees.cleanup is never"
    };
  return {
    path: top,
    main,
    remove: true,
    reason: `worktrees.cleanup is ${policy}`
  };
}

// ---------------------------------------------------------------------------
// Merge
// ---------------------------------------------------------------------------

const STATUS_BY_OUTCOME = {
  merged: "merged",
  queued: "done",
  "auto-merge": "done",
  disabled: "done",
  "dry-run": "done",
  halted: "halted",
  closed: "failed",
  error: "failed"
};

function failingReasons(rep) {
  const reasons = rep.conditions
    .filter((c) => c.status !== "pass")
    .map((c) => c.reason);
  if (rep.method?.error) reasons.push(rep.method.error);
  return reasons;
}

/** Build the merge outcome. */
export function buildResult(
  rep,
  {
    outcome,
    summary,
    extra = {},
    decision = null,
    cleanup = null,
    blockers = []
  }
) {
  const status = STATUS_BY_OUTCOME[outcome] ?? "awaiting-human";
  const reasons = [...(rep ? failingReasons(rep) : []), ...blockers];
  const block = {
    status,
    summary,
    max_risk: status === "halted" ? "high" : "low",
    ...(rep?.url ? { pr: rep.url } : {}),
    outputs: {
      pr: rep?.pr ?? null,
      outcome,
      merged: outcome === "merged",
      method: rep?.method?.method ?? null,
      method_reason: rep?.method?.reason ?? rep?.method?.error ?? null,
      queue: Boolean(rep?.method?.queue),
      head: rep?.head ?? null,
      base: rep?.base ?? null,
      conditions: Object.fromEntries(
        (rep?.conditions ?? []).map((c) => [c.name, c.status])
      ),
      failing: reasons,
      decision: decision?.id ?? null,
      cleanup,
      ...extra
    }
  };
  if (status !== "done" && status !== "merged" && reasons.length > 0)
    block.blockers = reasons;
  return block;
}

function logDecision(ctx, entry) {
  if (!ctx.runDir) return null;
  return appendDecision(
    ctx.runDir,
    { phase: "merge", source: "policy", ...entry },
    ctx.env
  );
}

function summaryFor(rep, outcome) {
  const pr = rep ? `#${rep.pr}` : "the pull request";
  const head = rep ? ` at ${shortHead(rep.head)}` : "";
  switch (outcome) {
    case "merged":
      return `Merged ${pr}${head} with ${rep.method.method} (${rep.method.reason}).`;
    case "queued":
      return `Added ${pr}${head} to the merge queue (${rep.method.reason}).`;
    case "auto-merge":
      return `Enabled auto-merge (${rep.method.method}) on ${pr}${head}: GitHub merges once the pending checks pass.`;
    case "disabled":
      return `Merge is disabled (merge.enabled false): ${pr} left open.`;
    case "dry-run":
      return `Dry run: ${pr}${head} ${rep.ready ? `is ready, would merge with ${rep.method.method}` : `is not ready (${rep.outcome})`}.`;
    default:
      return `Did not merge ${pr}${head} (${outcome}): ${failingReasons(rep).join("; ") || rep?.method?.error || "not ready"}.`;
  }
}

/**
 * The `merge` command. Checks the pull request again right before merging, so
 * a base that moved since the last check ends `behind` instead of merging.
 */
export async function cmdMerge(ctx, target, options = {}) {
  const merge = ctx.config.merge ?? {};

  if (options.halt) {
    const rep = safeReport(ctx, target);
    const decision = logDecision(ctx, {
      risk: "high",
      decision: `Halted the merge of ${rep ? `#${rep.pr}` : "the pull request"}`,
      rationale: `Halt: ${options.halt}`,
      refs: rep?.url ? [rep.url] : [],
      "x-esp-class": "Halt"
    });
    return buildResult(rep, {
      outcome: "halted",
      summary: `Halted, not merged: ${options.halt}.`,
      decision,
      blockers: [options.halt]
    });
  }

  if (merge.enabled === false && !options.dryRun) {
    const rep = safeReport(ctx, target);
    return buildResult(rep, {
      outcome: "disabled",
      summary: summaryFor(rep, "disabled")
    });
  }

  const rep = report(ctx, target);
  let outcome = rep.outcome;
  if (options.dryRun) outcome = "dry-run";
  else if (outcome === "pending" && merge.use_auto_merge && rep.method.method)
    outcome = "auto-merge";
  else if (outcome === "ready" && rep.method.queue) outcome = "queued";

  if (rep.outcome === "merged" && !options.dryRun) {
    return buildResult(rep, {
      outcome,
      summary: `#${rep.pr} was already merged.`,
      extra: { already_merged: true }
    });
  }
  if (rep.outcome === "queued" && !options.dryRun) {
    return buildResult(rep, {
      outcome: "queued",
      summary: `#${rep.pr} is already ${rep.policy.in_merge_queue ? "in the merge queue" : "set to auto-merge"}.`,
      extra: { already_queued: true }
    });
  }
  if (!["ready", "queued", "auto-merge"].includes(outcome)) {
    const decision =
      outcome === "dry-run"
        ? null
        : logDecision(ctx, {
            risk: outcome === "halted" ? "high" : "medium",
            decision: `Did not merge #${rep.pr}: ${outcome}`,
            rationale:
              failingReasons(rep).join("; ") || rep.method.error || outcome,
            refs: [
              rep.url,
              ...(rep.conditions.find((c) => c.name === "threads")?.threads ??
                [])
            ].filter(Boolean),
            ...(outcome === "halted" ? { "x-esp-class": "Halt" } : {})
          });
    return buildResult(rep, {
      outcome,
      summary: summaryFor(rep, outcome),
      decision
    });
  }

  const auto = outcome !== "ready";
  ctx.client.merge(rep.pr, {
    method: rep.method.method,
    head: rep.head,
    auto
  });
  if (outcome === "ready") outcome = "merged";

  const decision = logDecision(ctx, {
    risk: "low",
    decision:
      outcome === "merged"
        ? `Merged #${rep.pr} with ${rep.method.method}`
        : outcome === "queued"
          ? `Enqueued #${rep.pr} in the merge queue`
          : `Enabled auto-merge (${rep.method.method}) on #${rep.pr}`,
    rationale: `Method: ${rep.method.reason}. Conditions: ${rep.conditions.map((c) => `${c.name} ${c.status}`).join(", ")}`,
    alternatives: rep.method.alternatives ?? [],
    refs: [rep.url],
    commit: rep.head
  });

  const cleanup = { remote_branch: "kept", worktree: null };
  if (outcome === "merged") {
    if (merge.delete_branch === false)
      cleanup.remote_branch = "kept (merge.delete_branch false)";
    else if (rep.cross_repository) cleanup.remote_branch = "kept (fork branch)";
    else if (rep.policy.delete_branch_on_merge)
      cleanup.remote_branch = "deleted by GitHub (delete_branch_on_merge)";
    else {
      try {
        cleanup.remote_branch = ctx.client.deleteBranch(rep.repo, rep.branch);
      } catch (err) {
        if (!(err instanceof MergeError)) throw err;
        cleanup.remote_branch = `failed: ${err.message}`;
      }
    }
    cleanup.worktree = ctx.inspectWorktree ? ctx.inspectWorktree() : null;
  } else {
    cleanup.remote_branch = "pending (GitHub merges later)";
  }
  return buildResult(rep, {
    outcome,
    summary: summaryFor(rep, outcome),
    decision,
    cleanup
  });
}

function safeReport(ctx, target) {
  try {
    return report(ctx, target);
  } catch (err) {
    if (err instanceof MergeError && err.exitCode !== 2) return null;
    throw err;
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const USAGE = `Usage: merge-ready.mjs <command> [pr] [options]

Commands:
  check [pr]              Evaluate the merge conditions and resolve the method (JSON report)
  method [pr]             Resolve the merge method only
  merge [pr]              Check again, merge, clean up, log the decision, print the
                          outcome { status, summary, outputs }
  wait-merge [pr]         Wait for someone else to merge or close the pull request,
                          print the outcome { status, summary, outputs }: merged,
                          failed (closed) or awaiting-human (deadline)
  ci-approval [pr]        List the workflow runs of the head commit that wait for an
                          approval; exit 1 while there is one

[pr] is a number, #<n>, or a URL (default: the pull request of the current branch).

Options:
  --method <m>            repo, squash, rebase or merge (default: merge.method)
  --checks <mode>         check, merge: required (default) or none-expected (the pull
                          request runs no checks: no grace period for checks to register)
  --wait                  check: poll while checks are pending
  --wait-minutes <n>      check --wait timeout (default: merge.checks_timeout_minutes);
                          wait-merge deadline (default: merge.human_wait_minutes)
  --poll-seconds <n>      check --wait and wait-merge interval (default: merge.poll_seconds)
  --max-seconds <n>       check --wait, wait-merge: return after n seconds even when
                          still waiting: waiting: true (check) or status waiting
                          (wait-merge), with the deadline of the whole wait
  --deadline <time>       check --wait, wait-merge: the deadline a call with
                          --max-seconds printed, so the total wait stays bounded
  --dry-run               merge: evaluate only, never merge
  --halt <reason>         merge: record a Halt and report halted, never merge
  --run-dir <path>        Run directory: halt signals and decisions; wait-merge keeps
                          its deadline in <run-dir>/merge-wait.json across an
                          interrupted wait
  --project-dir <dir>     Repository root (default: nearest git root)

Exit codes: 0 ok (check and method when they ran; merge and wait-merge with any
status but failed), 1 failed, 2 usage error.

Environment:
  ESP_GH_CMD              JSON array replacing the gh command (tests)`;

const BOOLEAN_OPTIONS = new Set(["wait", "dry-run", "help"]);

/** Every option a command reads. */
const KNOWN_OPTIONS = new Set([
  ...BOOLEAN_OPTIONS,
  "checks",
  "deadline",
  "halt",
  "max-seconds",
  "method",
  "poll-seconds",
  "project-dir",
  "run-dir",
  "wait-minutes"
]);

export function parseArgs(argv) {
  const options = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") options.help = true;
    else if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      requireKnownOption(key, KNOWN_OPTIONS, MergeError);
      if (BOOLEAN_OPTIONS.has(key) && eq === -1) {
        options[key] = true;
        continue;
      }
      const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
      if (value === undefined)
        throw new MergeError(`--${key} requires a value`, 2);
      options[key] = value;
    } else positional.push(arg);
  }
  return { command: positional[0], args: positional.slice(1), options };
}

function positiveNumber(raw, name, min) {
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min)
    throw new MergeError(`--${name} must be a number >= ${min}`, 2);
  return value;
}

/**
 * `check --wait` timeout and poll interval: the CLI options, else
 * merge.checks_timeout_minutes and merge.poll_seconds.
 */
export function waitSettings(options, merge = {}) {
  return {
    timeoutMinutes:
      options["wait-minutes"] !== undefined
        ? positiveNumber(options["wait-minutes"], "wait-minutes", 0)
        : (merge.checks_timeout_minutes ?? 30),
    pollSeconds:
      options["poll-seconds"] !== undefined
        ? positiveNumber(options["poll-seconds"], "poll-seconds", 1)
        : (merge.poll_seconds ?? 30),
    ...sliceSettings(options)
  };
}

/** Shared context: config, run dir, client, clock. */
export function buildContext(options, env = process.env, io = {}) {
  const projectDir = resolve(
    options["project-dir"] ?? findRepoRoot(process.cwd()) ?? process.cwd()
  );
  const runDir = options["run-dir"]
    ? resolve(expandHome(options["run-dir"]))
    : null;
  if (runDir && !existsSync(join(runDir, "run.json")))
    throw new MergeError(`Not a run directory (no run.json): ${runDir}`, 2);
  // A run's frozen config snapshot replaces the user and project layers.
  let config;
  try {
    ({ config } = loadConfig({ projectDir, runDir, env }));
  } catch (err) {
    if (err instanceof ConfigError)
      throw new MergeError(err.message, err.exitCode ?? 1);
    throw err;
  }
  if (
    options.method &&
    options.method !== "repo" &&
    !METHODS.includes(options.method)
  ) {
    throw new MergeError(`--method must be repo, ${METHODS.join(", ")}`, 2);
  }
  if (options.checks !== undefined && !CHECKS_MODES.includes(options.checks))
    throw new MergeError(`--checks must be ${CHECKS_MODES.join(" or ")}`, 2);
  return {
    config,
    projectDir,
    runDir,
    method: options.method ?? null,
    checks: options.checks ?? "required",
    env,
    sleep: io.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms))),
    now: io.now ?? (() => new Date()),
    log: io.log ?? ((line) => process.stderr.write(`[merge-ready] ${line}\n`)),
    inspectWorktree:
      io.inspectWorktree ??
      (() => worktreeCleanup(projectDir, config.worktrees ?? {})),
    get client() {
      return io.client ?? ghClient({ cwd: projectDir, env });
    }
  };
}

export async function run(argv, env = process.env, io = {}) {
  const { command, args, options } = parseArgs(argv);
  if (options.help || !command)
    return { output: USAGE, exitCode: command ? 0 : 2 };
  const ctx = buildContext(options, env, io);
  const target = prArgument(args.join(" "));
  const merge = ctx.config.merge ?? {};
  switch (command) {
    case "check": {
      if (!options.wait) return { output: report(ctx, target) };
      return {
        output: await waitForChecks(ctx, target, waitSettings(options, merge))
      };
    }
    case "method": {
      const facts = gather(ctx, target);
      return {
        output: {
          pr: facts.pr.number,
          policy: facts.policy,
          ...resolveMethod(facts.policy, {
            method: ctx.method ?? merge.method ?? "repo",
            preference: merge.preference ?? METHODS
          })
        }
      };
    }
    case "merge": {
      const block = await cmdMerge(ctx, target, {
        dryRun: Boolean(options["dry-run"]),
        halt: options.halt
      });
      return {
        output: JSON.stringify(block),
        exitCode: block.status === "failed" ? 1 : 0
      };
    }
    case "ci-approval": {
      const pr = ctx.client.pr(target);
      const held = ctx.client.heldRuns(repoFromUrl(pr.url), pr.head);
      return {
        output: { pr: pr.url, head: pr.head, held },
        exitCode: held.length > 0 ? 1 : 0
      };
    }
    case "wait-merge": {
      const block = await waitForMerge(
        ctx,
        target,
        mergeWaitSettings(options, merge)
      );
      return {
        output: JSON.stringify(block),
        exitCode: block.status === "failed" ? 1 : 0
      };
    }
    default:
      throw new MergeError(`Unknown command: ${command}\n\n${USAGE}`, 2);
  }
}

async function main() {
  try {
    const { output, exitCode = 0 } = await run(process.argv.slice(2));
    const text =
      typeof output === "string" ? output : JSON.stringify(output, null, 2);
    process.stdout.write(`${text}\n`);
    process.exitCode = exitCode;
  } catch (err) {
    const known =
      err instanceof MergeError ||
      err.name === "WaitError" ||
      err.name === "RunsError";
    process.stderr.write(
      `merge-ready error: ${known ? err.message : (err.stack ?? err)}\n`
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
