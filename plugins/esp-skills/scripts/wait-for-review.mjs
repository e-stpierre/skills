#!/usr/bin/env node
// esp-skills wait primitive for esp-fix-review --wait and the esp-ship tail.
//
// Waits until every requested bot reviewer has reviewed the current head SHA
// of a GitHub pull request and, with --checks, until no CI check of that head
// is pending, without an LLM session polling: the skill starts this script in
// the background and resumes when it exits. Each poll reads the pull request,
// its reviews, its issue comments, the reactions on its description and
// (with --checks) its checks through
// `gh`, matches reviewer completion on the head SHA, optionally posts the
// trigger comment of a reviewer that needs one, and backs off while nothing
// changes. A reviewer with no activity at all on the pull request after
// --absent-minutes is marked absent and no longer blocks the wait. A failing check never ends the wait early: the reviews are always
// awaited, so the next fix round handles both.
//
// The last stdout line is the outcome as JSON ({ status, summary, outputs }):
// done, awaiting-human (timeout, or still pending with --once) or failed.
// Progress goes to stderr and to the state file, which a session can read
// while the script runs.
//
// Exit codes: 0 ok (done or awaiting-human), 1 failed (closed pull request,
// gh errors), 2 usage error.

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigError, findRepoRoot, loadConfig } from "./config.mjs";
import {
  classifyChecks,
  fetchChecks,
  fetchHeldRuns,
  heldReason
} from "./lib/checks.mjs";
import { requireKnownOption } from "./lib/cli-options.mjs";

export class WaitError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = "WaitError";
    this.exitCode = exitCode;
  }
}

export const STATE_FORMAT = 1;
export const DEFAULT_STATE_FILE = "fix-review-wait.json";
export const DEFAULT_CHECKS_GRACE_SECONDS = 120;
export const DEFAULT_ABSENT_MINUTES = 10;
const SHORT_SHA = 7;
const MAX_CONSECUTIVE_ERRORS = 5;
const CODEX_STATE = /<!--\s*codex-review-state:v1\s+(\{.*?\})\s*-->/s;
const IN_PROGRESS =
  /\b(is working|in progress|reviewing now)\b|^\s*:?eyes:?\s*$/i;

// ---------------------------------------------------------------------------
// Reviewers
// ---------------------------------------------------------------------------

/** Compare logins case-insensitively, with or without the `[bot]` suffix (GraphQL drops it). */
export function sameLogin(a, b) {
  const norm = (login) =>
    String(login ?? "")
      .toLowerCase()
      .replace(/\[bot\]$/, "");
  return norm(a) !== "" && norm(a) === norm(b);
}

/**
 * Resolve requested reviewer names to `{ name, login, trigger, reactions? }`.
 * A name found in `fix-review.wait.reviewers` uses its login, trigger and
 * reactions (`{ done, in_progress }` reaction contents). Any other value is
 * taken as a raw login with no trigger and no reactions.
 */
export function resolveReviewers(
  names,
  configured = {},
  { allowEmpty = false } = {}
) {
  const list = (Array.isArray(names) ? names : String(names ?? "").split(","))
    .map((name) => String(name).trim())
    .filter((name) => name !== "");
  if (list.length === 0 && !allowEmpty)
    throw new WaitError("No reviewers to wait for (pass --reviewers)", 2);
  const seen = new Set();
  const reviewers = [];
  for (const name of list) {
    if (seen.has(name)) continue;
    seen.add(name);
    const entry = configured[name];
    reviewers.push(
      entry
        ? {
            name,
            login: entry.login,
            trigger: entry.trigger ?? null,
            ...(entry.reactions ? { reactions: entry.reactions } : {})
          }
        : { name, login: name, trigger: null }
    );
  }
  return reviewers;
}

// ---------------------------------------------------------------------------
// Completion matching
// ---------------------------------------------------------------------------

function mentionsSha(text, head) {
  if (!text || !head) return false;
  const lower = text.toLowerCase();
  const sha = head.toLowerCase();
  if (lower.includes(sha)) return true;
  const short = new RegExp(`\\b([0-9a-f]{${SHORT_SHA},40})\\b`, "g");
  for (const match of lower.matchAll(short)) {
    if (sha.startsWith(match[1])) return true;
  }
  return false;
}

/** Parse the machine-readable Codex review state from a summary comment, or null. */
export function codexState(body) {
  const match = CODEX_STATE.exec(body ?? "");
  if (!match) return null;
  try {
    const state = JSON.parse(match[1]);
    const review = state.code_review ?? {};
    return {
      commit_sha: review.commit_sha ?? null,
      status: review.status ?? null
    };
  } catch {
    return null;
  }
}

/**
 * Decide the state of one reviewer for one head SHA.
 *
 * Completion signals, strongest first:
 * 1. A pull request review by the login whose `commit_id` is the head SHA.
 * 2. A comment by the login carrying a machine-readable review state for the
 *    head SHA with status `completed` (Codex summary comment).
 * 3. A comment by the login without such a state, created or edited at or
 *    after the head commit date, that is not a progress placeholder.
 * 4. A reaction by the login on the pull request description, created at or
 *    after the head commit date, whose content is in `reviewer.reactions.done`
 *    (an `in_progress` content means started). Reactions carry no SHA, so an
 *    older one, or any one without a head date, is ignored.
 *
 * Returns `{ status: reviewed|in-progress|pending, kind, url, at, stale }`.
 * `stale` counts reviews by the login on other commits.
 */
export function reviewerStatus(reviewer, snapshot) {
  const {
    head,
    headDate,
    reviews = [],
    comments = [],
    reactions = []
  } = snapshot;
  const mine = reviews.filter((r) => sameLogin(r.login, reviewer.login));
  const stale = mine.filter((r) => r.commit_id && r.commit_id !== head).length;
  const onHead = mine
    .filter((r) => r.commit_id === head && r.state !== "PENDING")
    .sort((a, b) =>
      String(b.submitted_at).localeCompare(String(a.submitted_at))
    );
  if (onHead.length > 0) {
    const review = onHead[0];
    return {
      status: "reviewed",
      kind: "review",
      state: review.state ?? null,
      id: review.id ?? null,
      url: review.html_url ?? null,
      at: review.submitted_at ?? null,
      stale
    };
  }

  let inProgress = null;
  const byLogin = comments
    .filter((c) => sameLogin(c.login, reviewer.login))
    .sort((a, b) =>
      String(b.updated_at ?? b.created_at).localeCompare(
        String(a.updated_at ?? a.created_at)
      )
    );
  for (const comment of byLogin) {
    const at = comment.updated_at ?? comment.created_at ?? null;
    const state = codexState(comment.body);
    if (state) {
      if (state.commit_sha && state.commit_sha === head) {
        if (state.status === "completed") {
          return {
            status: "reviewed",
            kind: "comment",
            state: "COMMENTED",
            id: comment.id ?? null,
            url: comment.html_url ?? null,
            at,
            stale
          };
        }
        inProgress ??= {
          status: "in-progress",
          kind: "comment",
          state: state.status,
          id: comment.id ?? null,
          url: comment.html_url ?? null,
          at,
          stale
        };
      }
      continue;
    }
    const recent =
      headDate && at
        ? Date.parse(at) >= Date.parse(headDate)
        : mentionsSha(comment.body, head);
    if (!recent) continue;
    if (IN_PROGRESS.test(comment.body ?? "")) {
      inProgress ??= {
        status: "in-progress",
        kind: "comment",
        state: null,
        id: comment.id ?? null,
        url: comment.html_url ?? null,
        at,
        stale
      };
      continue;
    }
    return {
      status: "reviewed",
      kind: "comment",
      state: "COMMENTED",
      id: comment.id ?? null,
      url: comment.html_url ?? null,
      at,
      stale
    };
  }

  const done = reviewer.reactions?.done ?? [];
  const started = reviewer.reactions?.in_progress ?? [];
  const since = Date.parse(headDate ?? "");
  if ((done.length > 0 || started.length > 0) && Number.isFinite(since)) {
    const recent = reactions
      .filter(
        (r) =>
          sameLogin(r.login, reviewer.login) &&
          Date.parse(r.created_at ?? "") >= since
      )
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    const reaction = (status, r) => ({
      status,
      kind: "reaction",
      state: r.content ?? null,
      id: r.id ?? null,
      url: null,
      at: r.created_at ?? null,
      stale
    });
    const finished = recent.find((r) => done.includes(r.content));
    if (finished) return reaction("reviewed", finished);
    const begun = recent.find((r) => started.includes(r.content));
    if (begun) inProgress ??= reaction("in-progress", begun);
  }
  return (
    inProgress ?? {
      status: "pending",
      kind: null,
      state: null,
      id: null,
      url: null,
      at: null,
      stale
    }
  );
}

/**
 * True when the reviewer's login left any review, comment or reaction on the
 * pull request, on any commit: the reviewer is installed.
 */
export function hasActivity(reviewer, snapshot) {
  const by = (list) =>
    (list ?? []).some((item) => sameLogin(item.login, reviewer.login));
  return (
    by(snapshot.reviews) || by(snapshot.comments) || by(snapshot.reactions)
  );
}

/** True when a comment posting `trigger` already exists for the head (created at or after the head commit). */
export function triggerPosted(trigger, snapshot) {
  if (!trigger) return false;
  const wanted = trigger.trim().toLowerCase();
  return (snapshot.comments ?? []).some((c) => {
    if (
      !String(c.body ?? "")
        .trim()
        .toLowerCase()
        .startsWith(wanted)
    )
      return false;
    if (!snapshot.headDate) return true;
    return Date.parse(c.created_at ?? 0) >= Date.parse(snapshot.headDate);
  });
}

/**
 * The check state of a head: `{ failing, pending, passing, registered }`
 * names. An empty check list is pending (`registered: false`) for
 * `graceSeconds` after the head commit date, since checks register a short
 * time after a push, then counts as "no checks".
 */
function latestDate(a, b) {
  const ta = Date.parse(a ?? "");
  const tb = Date.parse(b ?? "");
  if (!Number.isFinite(ta)) return Number.isFinite(tb) ? b : null;
  if (!Number.isFinite(tb)) return a;
  return ta >= tb ? a : b;
}

export function checksStatus(list, { headDate, now, graceSeconds }) {
  const checks = list ?? [];
  if (checks.length > 0) {
    const { failing, pending, passing } = classifyChecks(checks);
    return { failing, pending, passing, registered: true };
  }
  const since = Date.parse(headDate ?? "");
  const inGrace =
    Number.isFinite(since) && now.getTime() - since < graceSeconds * 1000;
  return {
    failing: [],
    pending: inGrace ? ["(not registered yet)"] : [],
    passing: [],
    registered: false
  };
}

// ---------------------------------------------------------------------------
// GitHub client
// ---------------------------------------------------------------------------

function exec(cmd, args, cwd) {
  const res = spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true
  });
  if (res.error)
    throw new WaitError(`${cmd} could not run: ${res.error.message}`);
  return res;
}

function parseJsonLines(text) {
  return text
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));
}

/** Parse `owner/repo` from a pull request URL. */
export function repoFromUrl(url) {
  const match = /github\.com\/([^/]+)\/([^/]+)\/pull\/\d+/i.exec(url ?? "");
  if (!match)
    throw new WaitError(
      `Cannot read the repository from the pull request URL: ${url}`
    );
  return `${match[1]}/${match[2]}`;
}

/** A `gh`-backed client. `ESP_GH_CMD` (a JSON array) replaces `gh`, for tests. */
export function ghClient({ cwd, env = process.env } = {}) {
  const prefix = env.ESP_GH_CMD ? JSON.parse(env.ESP_GH_CMD) : ["gh"];
  const gh = (args) => {
    const res = exec(prefix[0], [...prefix.slice(1), ...args], cwd);
    if (res.status !== 0)
      throw new WaitError(
        `gh ${args.join(" ")} failed: ${(res.stderr || res.stdout).trim()}`
      );
    return res.stdout;
  };
  return {
    pr(target) {
      const args = ["pr", "view"];
      if (target) args.push(String(target));
      args.push("--json", "number,url,state,headRefOid,isDraft");
      const pr = JSON.parse(gh(args));
      return {
        number: pr.number,
        url: pr.url,
        state: pr.state,
        head: pr.headRefOid,
        draft: Boolean(pr.isDraft)
      };
    },
    commitDate(repo, sha) {
      const out = gh([
        "api",
        `repos/${repo}/commits/${sha}`,
        "--jq",
        ".commit.committer.date"
      ]).trim();
      return out === "" || out === "null" ? null : out;
    },
    reviews(repo, number) {
      return parseJsonLines(
        gh([
          "api",
          "--paginate",
          `repos/${repo}/pulls/${number}/reviews?per_page=100`,
          "--jq",
          ".[] | {id, login: .user.login, commit_id, state, submitted_at, html_url}"
        ])
      );
    },
    comments(repo, number) {
      return parseJsonLines(
        gh([
          "api",
          "--paginate",
          `repos/${repo}/issues/${number}/comments?per_page=100`,
          "--jq",
          ".[] | {id, login: .user.login, body, created_at, updated_at, html_url}"
        ])
      );
    },
    reactions(repo, number) {
      return parseJsonLines(
        gh([
          "api",
          "--paginate",
          `repos/${repo}/issues/${number}/reactions?per_page=100`,
          "--jq",
          ".[] | {id, login: .user.login, content, created_at}"
        ])
      );
    },
    comment(number, body) {
      gh(["pr", "comment", String(number), "--body", body]);
    },
    checks(number) {
      return fetchChecks(
        (args) => exec(prefix[0], [...prefix.slice(1), ...args], cwd),
        number,
        { ErrorClass: WaitError }
      );
    },
    heldRuns(repo, sha) {
      return fetchHeldRuns(
        (args) => exec(prefix[0], [...prefix.slice(1), ...args], cwd),
        repo,
        sha,
        { ErrorClass: WaitError }
      );
    }
  };
}

// ---------------------------------------------------------------------------
// State file
// ---------------------------------------------------------------------------

function readState(path) {
  if (!path || !existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function writeState(path, state) {
  if (!path) return;
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(tmp, path);
}

// ---------------------------------------------------------------------------
// Wait loop
// ---------------------------------------------------------------------------

/** The longest poll interval, in seconds, once only checks are pending. */
export const CHECKS_POLL_SECONDS = 60;

/** Next poll interval in seconds: base * factor^idle, capped. */
export function nextInterval(base, factor, idlePolls, cap) {
  return Math.min(cap, Math.round(base * factor ** idlePolls));
}

/** The choice a timeout leaves to the caller, as a blocker line. */
function timeoutBlocker(pending, minutes) {
  return `Still waiting for ${pending.join(", ")} on the head commit after ${minutes} minute${minutes === 1 ? "" : "s"}: wait again with the same state file, or continue without it.`;
}

function checksSummary(checks, pr, short) {
  if (!checks.registered) return `no checks on #${pr} at ${short}`;
  const failing = checks.failing.length;
  return failing > 0
    ? `checks finished on #${pr} at ${short}, ${failing} failing (${checks.failing.join(", ")})`
    : `checks passed on #${pr} at ${short}`;
}

/**
 * Wait for reviewers, and for checks with `checks`. Options: `pr`,
 * `reviewers` (resolved), `timeoutMinutes`, `pollSeconds`, `maxPollSeconds`,
 * `backoff`, `trigger`, `once`, `statePath`, `runDir`, `checks`,
 * `checksGraceSeconds`, `absentMinutes` (0 or absent: never mark a reviewer
 * absent). Deps: `client`, `sleep(ms)`, `now()` (Date), `log(line)`, `env`.
 * Returns `{ result, state }`.
 */
export async function waitForReview(options, deps) {
  const {
    client,
    sleep,
    now = () => new Date(),
    log = () => {},
    env = process.env
  } = deps;
  const reviewers = options.reviewers;
  const absentMs = Math.max(0, options.absentMinutes ?? 0) * 60_000;
  // Reactions are fetched only when a reviewer reads them, or as activity
  // for the absent check.
  const withReactions =
    absentMs > 0 ||
    reviewers.some(
      (r) =>
        (r.reactions?.done?.length ?? 0) > 0 ||
        (r.reactions?.in_progress?.length ?? 0) > 0
    );
  const timeoutMs = options.timeoutMinutes * 60_000;
  const base = options.pollSeconds;
  const cap = Math.max(base, options.maxPollSeconds ?? base * 5);
  const factor = options.backoff ?? 1.5;
  const withChecks = Boolean(options.checks);
  const graceSeconds =
    options.checksGraceSeconds ?? DEFAULT_CHECKS_GRACE_SECONDS;
  if (reviewers.length === 0 && !withChecks)
    throw new WaitError("No reviewers to wait for (pass --reviewers)", 2);

  const previous = readState(options.statePath);
  const startedAt = now();
  const state = {
    state_format: STATE_FORMAT,
    pr: null,
    url: null,
    repo: null,
    head: null,
    head_date: null,
    started_at: startedAt.toISOString(),
    updated_at: startedAt.toISOString(),
    ended_at: null,
    timeout_minutes: options.timeoutMinutes,
    absent_minutes: options.absentMinutes ?? 0,
    first_seen_at: null,
    absent: [],
    polls: 0,
    status: "waiting",
    reviewers: {},
    checks: null,
    triggered: Array.isArray(previous?.triggered) ? previous.triggered : [],
    heads: Array.isArray(previous?.heads) ? previous.heads : [],
    errors: []
  };
  // An interrupted wait (no ended_at) on the same pull request keeps its clock.
  const samePr =
    options.pr == null ||
    String(previous?.pr) === String(options.pr) ||
    previous?.url === options.pr;
  let carriedClock = false;
  if (previous && !previous.ended_at && previous.started_at && samePr) {
    state.started_at = previous.started_at;
    carriedClock = true;
  }
  let deadline = Date.parse(state.started_at) + timeoutMs;
  const announced = new Set(
    Object.entries(previous?.reviewers ?? {})
      .filter(([, r]) => r.status === "reviewed" && r.head === previous.head)
      .map(([name]) => `${name}@${previous.head}`)
  );

  let idle = 0;
  let consecutiveErrors = 0;
  let lastKey = null;

  const finish = (status, summary, extra = {}) => {
    state.status = status;
    state.ended_at = now().toISOString();
    state.updated_at = state.ended_at;
    writeState(options.statePath, state);
    const names = reviewers.map((r) => r.name);
    const completed = names.filter(
      (n) => state.reviewers[n]?.status === "reviewed"
    );
    const absent = names.filter((n) => state.reviewers[n]?.status === "absent");
    const pending = names.filter(
      (n) => !completed.includes(n) && !absent.includes(n)
    );
    const result = {
      status,
      summary,
      max_risk: "low",
      outputs: {
        pr: state.pr,
        url: state.url,
        head: state.head,
        reviewers: Object.fromEntries(
          names.map((n) => [n, state.reviewers[n]?.status ?? "pending"])
        ),
        completed,
        pending,
        ...(absent.length > 0
          ? { absent, absent_minutes: state.absent_minutes }
          : {}),
        triggered: state.triggered
          .filter((t) => t.head === state.head)
          .map((t) => t.reviewer),
        ...(withChecks
          ? {
              checks: {
                failing: state.checks?.failing ?? [],
                pending: state.checks?.pending ?? [],
                passing: state.checks?.passing ?? [],
                ...(state.checks?.held ? { held: state.checks.held } : {})
              }
            }
          : {}),
        polls: state.polls,
        waited_seconds: Math.max(
          0,
          Math.round(
            (Date.parse(state.ended_at) - Date.parse(state.started_at)) / 1000
          )
        ),
        state_path: options.statePath ?? null
      },
      ...extra
    };
    return { result, state };
  };

  for (;;) {
    state.polls += 1;
    let snapshot;
    let closedState = null;
    try {
      const pr = client.pr(options.pr);
      // Without a PR argument, a clock carried from another pull request
      // is reset once the pull request is known.
      if (
        carriedClock &&
        options.pr == null &&
        previous.pr != null &&
        String(previous.pr) !== String(pr.number)
      ) {
        state.started_at = startedAt.toISOString();
        deadline = startedAt.getTime() + timeoutMs;
      }
      carriedClock = false;
      // The absent window runs from the first wait on this pull request, and
      // a reviewer found absent stays absent while it shows no activity.
      if (state.first_seen_at === null) {
        const same = previous && String(previous.pr) === String(pr.number);
        state.first_seen_at =
          (same && previous.first_seen_at) || state.started_at;
        state.absent =
          same && Array.isArray(previous.absent) ? [...previous.absent] : [];
      }
      state.pr = pr.number;
      state.url = pr.url;
      state.repo ??= repoFromUrl(pr.url);
      closedState =
        pr.state && pr.state !== "OPEN" ? pr.state.toLowerCase() : null;
      if (pr.head !== state.head) {
        if (state.head)
          log(
            `head changed: ${state.head.slice(0, SHORT_SHA)} -> ${pr.head.slice(0, SHORT_SHA)}, waiting on the new head`
          );
        // Fetch the date first: a failed call leaves the old head in place,
        // so the next poll retries instead of keeping the old head's date.
        const headDate = client.commitDate(state.repo, pr.head);
        state.head = pr.head;
        state.head_date = headDate;
        state.head_seen_at =
          previous?.head === pr.head && previous?.head_seen_at
            ? previous.head_seen_at
            : now().toISOString();
        if (!state.heads.includes(pr.head)) state.heads.push(pr.head);
        idle = 0;
      }
      snapshot = {
        head: state.head,
        headDate: state.head_date,
        reviews: client.reviews(state.repo, state.pr),
        comments: client.comments(state.repo, state.pr),
        reactions: [],
        checks: withChecks ? client.checks(state.pr) : null,
        held: []
      };
      // A held run registers no check: without this, it looks like no CI. A
      // grace period of 0 says that the pull request runs no checks.
      if (
        withChecks &&
        graceSeconds > 0 &&
        closedState === null &&
        typeof client.heldRuns === "function" &&
        classifyChecks(snapshot.checks).pending.length === 0
      )
        snapshot.held = client.heldRuns(state.repo, state.head);
      // A reactions error never fails the wait: it counts as no reactions,
      // and it never makes a reviewer newly absent (see the absent check).
      if (withReactions) {
        try {
          snapshot.reactions = client.reactions(state.repo, state.pr);
        } catch (err) {
          if (!(err instanceof WaitError) && !(err instanceof SyntaxError))
            throw err;
          snapshot.reactionsFailed = true;
          state.errors = [
            ...state.errors,
            { at: now().toISOString(), message: err.message }
          ].slice(-10);
          log(`poll ${state.polls}: reactions: ${err.message}`);
        }
      }
      consecutiveErrors = 0;
    } catch (err) {
      if (!(err instanceof WaitError) && !(err instanceof SyntaxError))
        throw err;
      consecutiveErrors += 1;
      state.errors = [
        ...state.errors,
        { at: now().toISOString(), message: err.message }
      ].slice(-10);
      log(`poll ${state.polls}: ${err.message}`);
      if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS || options.once) {
        return finish(
          "failed",
          `gh failed ${consecutiveErrors} time(s) in a row: ${err.message}`
        );
      }
      writeState(options.statePath, state);
      await sleep(nextInterval(base, factor, idle++, cap) * 1000);
      continue;
    }

    const triggeredOnHead = (reviewer) =>
      state.triggered.some(
        (t) => t.reviewer === reviewer.name && t.head === state.head
      );
    // Record a trigger comment already posted for the head (by anyone).
    const notePostedTrigger = (reviewer, snap) => {
      if (!triggerPosted(reviewer.trigger, snap)) return false;
      state.triggered.push({
        reviewer: reviewer.name,
        head: state.head,
        at: now().toISOString(),
        posted: false
      });
      return true;
    };
    const absentAt = (reviewer) => {
      const triggers = state.triggered
        .filter((t) => t.reviewer === reviewer.name)
        .map((t) => Date.parse(t.at ?? ""))
        .filter(Number.isFinite);
      // A trigger of its own waits for an answer: the window restarts there.
      return Math.max(Date.parse(state.first_seen_at), ...triggers) + absentMs;
    };
    for (const reviewer of reviewers) {
      let status = reviewerStatus(reviewer, snapshot);
      if (status.status !== "reviewed" && absentMs > 0) {
        // Triggers come before absence: one already posted since the head
        // commit restarts the window before the window is checked.
        if (
          options.trigger &&
          status.status !== "in-progress" &&
          !triggeredOnHead(reviewer)
        )
          notePostedTrigger(reviewer, snapshot);
        const wasAbsent = state.absent.includes(reviewer.name);
        const active = hasActivity(reviewer, snapshot);
        const windowOpen = now().getTime() < absentAt(reviewer);
        // With auto-trigger, a reviewer is never newly absent before the
        // wait triggered it on this head.
        const awaitingTrigger =
          options.trigger &&
          !options.once &&
          Boolean(reviewer.trigger) &&
          !triggeredOnHead(reviewer);
        if (active && wasAbsent) {
          // Activity means installed: a reviewer found absent is pending again.
          state.absent = state.absent.filter((n) => n !== reviewer.name);
          log(`${reviewer.name} active on #${state.pr}: no longer absent`);
        } else if (!active && wasAbsent && windowOpen) {
          // A fresh trigger restarted the window: pending again until it ends.
          state.absent = state.absent.filter((n) => n !== reviewer.name);
          log(`${reviewer.name} triggered on #${state.pr}: no longer absent`);
        } else if (
          !active &&
          (wasAbsent ||
            // Without the reactions, a reaction-only reviewer looks inactive:
            // it turns absent only on a poll that fetched them.
            (!snapshot.reactionsFailed && !windowOpen && !awaitingTrigger))
        ) {
          status = { ...status, status: "absent", kind: null };
          if (!wasAbsent) {
            state.absent.push(reviewer.name);
            log(
              `${reviewer.name} absent: no activity on #${state.pr} after ${state.absent_minutes} min`
            );
          }
        }
      }
      state.reviewers[reviewer.name] = {
        login: reviewer.login,
        head: state.head,
        ...status
      };
      const key = `${reviewer.name}@${state.head}`;
      if (status.status === "reviewed" && !announced.has(key)) {
        announced.add(key);
        log(
          `${reviewer.name} reviewed ${state.head.slice(0, SHORT_SHA)} (${status.kind})`
        );
      }
    }

    if (withChecks) {
      state.checks = checksStatus(snapshot.checks, {
        // The grace runs from when this wait first saw the head, not from
        // the commit date: a push can land minutes after the commit.
        headDate:
          latestDate(state.head_date, state.head_seen_at) ?? state.started_at,
        now: now(),
        graceSeconds
      });
    }
    if (snapshot.held.length > 0) {
      // Only a person starts it: neither the grace period nor a reviewer helps.
      state.checks.held = snapshot.held;
      state.checks.pending = [];
      const reason = heldReason(snapshot.held);
      return finish("awaiting-human", `#${state.pr}: ${reason}.`, {
        blockers: [reason]
      });
    }
    const checksPending = withChecks ? state.checks.pending : [];

    const absent = reviewers.filter(
      (r) => state.reviewers[r.name].status === "absent"
    );
    const pending = reviewers.filter(
      (r) => !["reviewed", "absent"].includes(state.reviewers[r.name].status)
    );
    const short = state.head.slice(0, SHORT_SHA);
    if (pending.length === 0 && checksPending.length === 0) {
      const names = reviewers
        .filter((r) => state.reviewers[r.name].status === "reviewed")
        .map((r) => r.name)
        .join(", ");
      const absentNames = absent.map((r) => r.name).join(", ");
      const absentPart = `${absentNames} absent (no activity on #${state.pr} after ${state.absent_minutes} min)`;
      // Every reviewer absent and no checks to wait for: nothing reviewed.
      if (!names && !withChecks) {
        return finish(
          "awaiting-human",
          `No reviewer showed up on #${state.pr}: ${absentPart}.`,
          {
            blockers: absent.map(
              (r) =>
                `${r.name} did not show up on #${state.pr} after ${state.absent_minutes} min: check that it is enabled in the repository, or continue without it.`
            )
          }
        );
      }
      const parts = [];
      if (names) parts.push(`${names} reviewed #${state.pr} at ${short}`);
      if (absent.length > 0) parts.push(absentPart);
      if (withChecks) parts.push(checksSummary(state.checks, state.pr, short));
      return finish("done", `${parts.join("; ")}.`);
    }
    if (closedState) {
      const missing = [
        ...pending.map((r) => r.name),
        ...(checksPending.length > 0 ? ["the checks"] : [])
      ].join(", ");
      return finish(
        "failed",
        `Pull request #${state.pr} is ${closedState} and ${missing} did not finish on its head, nothing to wait for.`
      );
    }

    // Trigger comments: once per reviewer and head, never on the first poll of
    // a head (the reviewer may start on its own), never when it is in progress.
    if (options.trigger && !options.once) {
      for (const reviewer of pending) {
        if (
          !reviewer.trigger ||
          state.reviewers[reviewer.name].status === "in-progress"
        )
          continue;
        if (triggeredOnHead(reviewer)) continue;
        if (notePostedTrigger(reviewer, snapshot)) continue;
        if (lastKey === null || !lastKey.startsWith(`${state.head}|`)) continue;
        try {
          client.comment(state.pr, reviewer.trigger);
          state.triggered.push({
            reviewer: reviewer.name,
            head: state.head,
            at: now().toISOString(),
            posted: true
          });
          log(`posted trigger for ${reviewer.name}: ${reviewer.trigger}`);
          idle = 0;
        } catch (err) {
          if (!(err instanceof WaitError)) throw err;
          state.errors = [
            ...state.errors,
            { at: now().toISOString(), message: err.message }
          ].slice(-10);
          log(`trigger for ${reviewer.name} failed: ${err.message}`);
        }
      }
    }

    const pendingNames = [
      ...pending.map((r) => r.name),
      ...(checksPending.length > 0
        ? [`checks (${checksPending.join(", ")})`]
        : [])
    ];
    if (options.once) {
      return finish(
        "awaiting-human",
        `Still waiting for ${pendingNames.join(", ")} on #${state.pr} at ${state.head.slice(0, SHORT_SHA)}.`
      );
    }
    const remaining = deadline - now().getTime();
    if (remaining <= 0) {
      return finish(
        "awaiting-human",
        `Timed out after ${options.timeoutMinutes} min waiting for ${pendingNames.join(", ")} on #${state.pr} at ${state.head.slice(0, SHORT_SHA)}.`,
        { blockers: [timeoutBlocker(pendingNames, options.timeoutMinutes)] }
      );
    }

    const checksKey = withChecks
      ? `|checks:${state.checks.failing.join(",")}/${checksPending.join(",")}`
      : "";
    const key = `${state.head}|${reviewers.map((r) => `${r.name}:${state.reviewers[r.name].status}`).join(",")}${checksKey}`;
    if (key !== lastKey) idle = 0;
    lastKey = key;
    // Poll again when the next pending reviewer can turn absent.
    const absentIn =
      absentMs > 0
        ? pending
            .filter((r) => !hasActivity(r, snapshot))
            .map((r) => absentAt(r) - now().getTime())
            .filter((ms) => ms > 0)
        : [];
    // CI ends at any moment: no long backoff once only checks are pending.
    const top = pending.length > 0 ? cap : Math.min(cap, CHECKS_POLL_SECONDS);
    const wait = Math.min(
      nextInterval(base, factor, idle++, top) * 1000,
      remaining,
      ...absentIn
    );
    state.updated_at = now().toISOString();
    state.next_poll_at = new Date(now().getTime() + wait).toISOString();
    writeState(options.statePath, state);
    log(
      `poll ${state.polls}: waiting for ${pendingNames.join(", ")} on ${state.head.slice(0, SHORT_SHA)}, next poll in ${Math.round(wait / 1000)}s`
    );
    await sleep(wait);
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const USAGE = `Usage: node wait-for-review.mjs [pr] [options]

Waits until every reviewer has reviewed the head commit of a pull request
and, with --checks, until no check of that commit is pending.
[pr] is a number, #<n>, or a URL (default: the pull request of the current branch).
The last stdout line is the outcome as JSON; progress goes to stderr.

Options:
  --reviewers <a,b>          Reviewer names from fix-review.wait.reviewers, or raw logins
                             (default: fix-review.wait.default_reviewers)
  --timeout-minutes <n>      Give up after n minutes (default: fix-review.wait.timeout_minutes)
  --poll-seconds <n>         First poll interval (default: fix-review.wait.poll_seconds)
  --max-poll-seconds <n>     Backoff cap (default: 5 x poll seconds; at most 60 once only
                             checks are pending)
  --backoff <factor>         Interval multiplier while nothing changes (default 1.5)
  --trigger / --no-trigger   Post trigger comments (default: fix-review.wait.auto_trigger)
  --checks                   Also wait until no CI check of the head is pending (a
                             failing check does not end the wait early); the outcome
                             carries outputs.checks { failing, pending, passing }
  --absent-minutes <n>       Stop waiting for a reviewer with no activity at all on the
                             pull request after n minutes (0 disables; default:
                             fix-review.wait.absent_minutes)
  --checks-grace-seconds <n> An empty check list is pending for n seconds after the
                             head commit (default: fix-review.wait.checks_grace_seconds)
  --once                     Check once and exit (status done, or awaiting-human while pending)
  --state <file>             Progress file (default: <run-dir>/${DEFAULT_STATE_FILE})
  --run-dir <path>           Run directory: state file location
  --project-dir <dir>        Repository (default: nearest git root, else cwd)
  --help                     Show this help

Exit codes: 0 ok (done or awaiting-human), 1 failed, 2 usage error.

Environment:
  ESP_GH_CMD                 JSON array replacing the gh command (tests)`;

const BOOLEAN_OPTIONS = new Set([
  "trigger",
  "no-trigger",
  "once",
  "checks",
  "help"
]);

/** Every option the script reads. */
const KNOWN_OPTIONS = new Set([
  ...BOOLEAN_OPTIONS,
  "absent-minutes",
  "backoff",
  "checks-grace-seconds",
  "max-poll-seconds",
  "poll-seconds",
  "project-dir",
  "reviewers",
  "run-dir",
  "state",
  "timeout-minutes"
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
      requireKnownOption(key, KNOWN_OPTIONS, WaitError);
      if (BOOLEAN_OPTIONS.has(key) && eq === -1) {
        options[key] = true;
        continue;
      }
      const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
      if (value === undefined)
        throw new WaitError(`--${key} requires a value`, 2);
      options[key] = value;
    } else positional.push(arg);
  }
  return { options, positional };
}

/** Normalize a pull request argument (`12`, `#12`, `PR 12`, URL) for `gh pr view`. */
export function prArgument(text) {
  const value = String(text ?? "").trim();
  if (value === "") return null;
  if (/^https?:\/\//i.test(value)) return value;
  const match = /^(?:pr\s*)?#?(\d+)$/i.exec(value);
  if (!match) throw new WaitError(`Unrecognized pull request: ${value}`, 2);
  return match[1];
}

function positiveNumber(raw, name, min) {
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min)
    throw new WaitError(`--${name} must be a number >= ${min}`, 2);
  return value;
}

/** Build waitForReview options from CLI options and config. */
export function resolveOptions(cli, positional, env = process.env) {
  const projectDir = resolve(
    cli["project-dir"] ?? findRepoRoot(process.cwd()) ?? process.cwd()
  );
  const runDir = cli["run-dir"] ? resolve(cli["run-dir"]) : null;
  if (runDir && !existsSync(join(runDir, "run.json")))
    throw new WaitError(`Not a run directory (no run.json): ${runDir}`, 2);
  // A run's frozen config snapshot replaces the user and project layers.
  let config;
  try {
    ({ config } = loadConfig({ projectDir, runDir, env }));
  } catch (err) {
    if (err instanceof ConfigError)
      throw new WaitError(err.message, err.exitCode ?? 1);
    throw err;
  }
  const section = config["fix-review"]?.wait ?? {};
  const pollSeconds =
    cli["poll-seconds"] !== undefined
      ? positiveNumber(cli["poll-seconds"], "poll-seconds", 1)
      : (section.poll_seconds ?? 60);
  return {
    projectDir,
    pr: prArgument(positional.join(" ")),
    reviewers: resolveReviewers(
      cli.reviewers ?? section.default_reviewers ?? [],
      section.reviewers ?? {},
      { allowEmpty: Boolean(cli.checks) }
    ),
    checks: Boolean(cli.checks),
    checksGraceSeconds:
      cli["checks-grace-seconds"] !== undefined
        ? positiveNumber(cli["checks-grace-seconds"], "checks-grace-seconds", 0)
        : (section.checks_grace_seconds ?? DEFAULT_CHECKS_GRACE_SECONDS),
    absentMinutes:
      cli["absent-minutes"] !== undefined
        ? positiveNumber(cli["absent-minutes"], "absent-minutes", 0)
        : (section.absent_minutes ?? DEFAULT_ABSENT_MINUTES),
    timeoutMinutes:
      cli["timeout-minutes"] !== undefined
        ? positiveNumber(cli["timeout-minutes"], "timeout-minutes", 0)
        : (section.timeout_minutes ?? 30),
    pollSeconds,
    maxPollSeconds:
      cli["max-poll-seconds"] !== undefined
        ? positiveNumber(cli["max-poll-seconds"], "max-poll-seconds", 1)
        : pollSeconds * 5,
    backoff:
      cli.backoff !== undefined
        ? positiveNumber(cli.backoff, "backoff", 1)
        : 1.5,
    trigger: cli["no-trigger"]
      ? false
      : cli.trigger
        ? true
        : Boolean(section.auto_trigger),
    once: Boolean(cli.once),
    statePath: cli.state
      ? resolve(cli.state)
      : runDir
        ? join(runDir, DEFAULT_STATE_FILE)
        : null,
    runDir
  };
}

export async function run(argv, env = process.env, io = {}) {
  const { options: cli, positional } = parseArgs(argv);
  if (cli.help) return { output: USAGE, exitCode: 0 };
  const options = resolveOptions(cli, positional, env);
  const log =
    io.log ?? ((line) => process.stderr.write(`[wait-for-review] ${line}\n`));
  const { result } = await waitForReview(options, {
    client: io.client ?? ghClient({ cwd: options.projectDir, env }),
    sleep: io.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms))),
    now: io.now,
    log,
    env
  });
  return {
    output: JSON.stringify(result),
    exitCode: result.status === "failed" ? 1 : 0
  };
}

async function main() {
  try {
    const { output, exitCode } = await run(process.argv.slice(2));
    process.stdout.write(`${output}\n`);
    process.exitCode = exitCode;
  } catch (err) {
    const known = err instanceof WaitError;
    process.stderr.write(
      `wait-for-review error: ${known ? err.message : (err.stack ?? err)}\n`
    );
    process.exitCode = known ? err.exitCode : 1;
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
