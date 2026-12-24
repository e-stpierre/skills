import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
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
import {
  checksStatus,
  codexState,
  hasActivity,
  nextInterval,
  prArgument,
  resolveReviewers,
  reviewerStatus,
  sameLogin,
  triggerPosted,
  waitForReview,
  WaitError
} from "../wait-for-review.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, "..", "wait-for-review.mjs");
const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const HEAD_DATE = "2026-11-08T10:00:00Z";

const CONFIGURED = {
  claude: { login: "claude[bot]", trigger: null },
  codex: { login: "chatgpt-codex-connector[bot]", trigger: "@codex review" }
};

function codexSummary(sha, status) {
  return `<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${sha}","has_any_findings":false,"status":"${status}"},"security_review":{"commit_sha":null,"status":null}} -->\n\n<details>Codex Review Summary</details>`;
}

/**
 * A scripted fake GitHub client. `steps` is a list of per-poll snapshots:
 * `{ head, state, reviews, comments, reactions }`; the last one repeats. A
 * `reactions` value that is an Error is thrown by the reactions call.
 */
function fakeClient(steps, { failures = 0 } = {}) {
  let poll = -1;
  let toFail = failures;
  const calls = { comment: [], pr: 0 };
  const current = () => steps[Math.min(poll, steps.length - 1)];
  return {
    calls,
    pr() {
      if (toFail > 0) {
        toFail -= 1;
        throw new WaitError("gh pr view failed: HTTP 502");
      }
      poll += 1;
      calls.pr += 1;
      const step = current();
      return {
        number: 7,
        url: "https://github.com/o/r/pull/7",
        state: step.state ?? "OPEN",
        head: step.head ?? HEAD,
        draft: false
      };
    },
    commitDate() {
      return current().headDate ?? HEAD_DATE;
    },
    reviews() {
      return current().reviews ?? [];
    },
    comments() {
      return current().comments ?? [];
    },
    reactions() {
      calls.reactions = (calls.reactions ?? 0) + 1;
      const reactions = current().reactions ?? [];
      if (reactions instanceof Error) throw reactions;
      return reactions;
    },
    comment(number, body) {
      calls.comment.push({ number, body });
    },
    checks() {
      return current().checks ?? [];
    }
  };
}

function fakeClock(start = "2026-11-08T10:05:00Z") {
  let t = Date.parse(start);
  const sleeps = [];
  return {
    sleeps,
    now: () => new Date(t),
    sleep: async (ms) => {
      sleeps.push(ms);
      t += ms;
    }
  };
}

function baseOptions(extra = {}) {
  return {
    pr: "7",
    reviewers: resolveReviewers(["codex"], CONFIGURED),
    timeoutMinutes: 30,
    pollSeconds: 60,
    maxPollSeconds: 300,
    backoff: 1.5,
    trigger: false,
    once: false,
    statePath: null,
    runDir: null,
    ...extra
  };
}

const codexReview = (commit_id, extra = {}) => ({
  id: 1,
  login: "chatgpt-codex-connector[bot]",
  commit_id,
  state: "COMMENTED",
  submitted_at: "2026-11-08T10:10:00Z",
  html_url: "https://github.com/o/r/pull/7#pullrequestreview-1",
  ...extra
});

const CODEX_REACTIONS = { done: ["+1"], in_progress: ["eyes"] };
const WITH_REACTIONS = {
  ...CONFIGURED,
  codex: { ...CONFIGURED.codex, reactions: CODEX_REACTIONS }
};

const reaction = (content, created_at, extra = {}) => ({
  id: 5,
  login: "chatgpt-codex-connector[bot]",
  content,
  created_at,
  ...extra
});

describe("helpers", () => {
  test("sameLogin ignores case and the [bot] suffix", () => {
    assert.ok(sameLogin("claude[bot]", "Claude"));
    assert.ok(
      sameLogin("chatgpt-codex-connector", "chatgpt-codex-connector[bot]")
    );
    assert.ok(!sameLogin("claude[bot]", "claude-dev[bot]"));
    assert.ok(!sameLogin("", ""));
  });

  test("resolveReviewers maps names to logins and keeps raw logins", () => {
    assert.deepEqual(resolveReviewers("codex, my-bot[bot],codex", CONFIGURED), [
      {
        name: "codex",
        login: "chatgpt-codex-connector[bot]",
        trigger: "@codex review"
      },
      { name: "my-bot[bot]", login: "my-bot[bot]", trigger: null }
    ]);
    assert.throws(
      () => resolveReviewers([], CONFIGURED),
      (err) => err.exitCode === 2
    );
  });

  test("prArgument accepts numbers, #n, PR n and URLs", () => {
    assert.equal(prArgument("12"), "12");
    assert.equal(prArgument("#12"), "12");
    assert.equal(prArgument("PR 12"), "12");
    assert.equal(
      prArgument("https://github.com/o/r/pull/12"),
      "https://github.com/o/r/pull/12"
    );
    assert.equal(prArgument(""), null);
    assert.throws(
      () => prArgument("feature/x"),
      (err) => err.exitCode === 2
    );
  });

  test("nextInterval backs off and caps", () => {
    assert.equal(nextInterval(60, 1.5, 0, 300), 60);
    assert.equal(nextInterval(60, 1.5, 1, 300), 90);
    assert.equal(nextInterval(60, 1.5, 2, 300), 135);
    assert.equal(nextInterval(60, 1.5, 10, 300), 300);
  });

  test("codexState parses the review state marker", () => {
    assert.deepEqual(codexState(codexSummary(HEAD, "completed")), {
      commit_sha: HEAD,
      status: "completed"
    });
    assert.equal(codexState("plain comment"), null);
    assert.equal(codexState("<!-- codex-review-state:v1 {broken -->"), null);
  });
});

describe("reviewerStatus", () => {
  const codex = resolveReviewers(["codex"], CONFIGURED)[0];
  const claude = resolveReviewers(["claude"], CONFIGURED)[0];

  test("a review on the head SHA completes the reviewer", () => {
    const status = reviewerStatus(codex, {
      head: HEAD,
      headDate: HEAD_DATE,
      reviews: [codexReview(HEAD)]
    });
    assert.equal(status.status, "reviewed");
    assert.equal(status.kind, "review");
    assert.equal(status.stale, 0);
  });

  test("a review on another SHA is stale, not a completion", () => {
    const status = reviewerStatus(codex, {
      head: HEAD,
      headDate: HEAD_DATE,
      reviews: [codexReview(OLD)]
    });
    assert.equal(status.status, "pending");
    assert.equal(status.stale, 1);
  });

  test("a review by another login does not count", () => {
    const review = codexReview(HEAD, { login: "someone" });
    assert.equal(
      reviewerStatus(codex, { head: HEAD, reviews: [review] }).status,
      "pending"
    );
  });

  test("a Codex summary comment completes only for the head SHA", () => {
    const comment = (sha, status) => ({
      id: 9,
      login: "chatgpt-codex-connector[bot]",
      body: codexSummary(sha, status),
      created_at: "2026-11-08T09:00:00Z",
      updated_at: "2026-11-08T10:20:00Z"
    });
    assert.equal(
      reviewerStatus(codex, {
        head: HEAD,
        headDate: HEAD_DATE,
        comments: [comment(HEAD, "completed")]
      }).status,
      "reviewed"
    );
    assert.equal(
      reviewerStatus(codex, {
        head: HEAD,
        headDate: HEAD_DATE,
        comments: [comment(HEAD, "in_progress")]
      }).status,
      "in-progress"
    );
    assert.equal(
      reviewerStatus(codex, {
        head: HEAD,
        headDate: HEAD_DATE,
        comments: [comment(OLD, "completed")]
      }).status,
      "pending"
    );
  });

  test("a plain comment after the head commit completes, a progress placeholder does not", () => {
    const comment = (body, at) => ({
      id: 3,
      login: "claude[bot]",
      body,
      created_at: at,
      updated_at: at
    });
    const after = "2026-11-08T10:30:00Z";
    const before = "2026-11-08T09:30:00Z";
    assert.equal(
      reviewerStatus(claude, {
        head: HEAD,
        headDate: HEAD_DATE,
        comments: [comment("# Review\nLooks fine.", after)]
      }).status,
      "reviewed"
    );
    assert.equal(
      reviewerStatus(claude, {
        head: HEAD,
        headDate: HEAD_DATE,
        comments: [comment("# Review\nOld.", before)]
      }).status,
      "pending"
    );
    assert.equal(
      reviewerStatus(claude, {
        head: HEAD,
        headDate: HEAD_DATE,
        comments: [comment("Claude is working on it", after)]
      }).status,
      "in-progress"
    );
  });

  describe("reactions", () => {
    const codexR = resolveReviewers(["codex"], WITH_REACTIONS)[0];
    const after = "2026-11-08T10:25:00Z";
    const before = "2026-11-08T09:55:00Z";

    test("resolveReviewers carries the configured reactions", () => {
      assert.deepEqual(codexR.reactions, CODEX_REACTIONS);
    });

    test("a done reaction at or after the head commit completes the reviewer", () => {
      const status = reviewerStatus(codexR, {
        head: HEAD,
        headDate: HEAD_DATE,
        reactions: [reaction("+1", after)]
      });
      assert.equal(status.status, "reviewed");
      assert.equal(status.kind, "reaction");
      assert.equal(status.state, "+1");
      assert.equal(status.at, after);
      assert.equal(
        reviewerStatus(codexR, {
          head: HEAD,
          headDate: HEAD_DATE,
          reactions: [reaction("+1", HEAD_DATE)]
        }).status,
        "reviewed"
      );
    });

    test("a reaction older than the head commit is ignored", () => {
      const status = reviewerStatus(codexR, {
        head: HEAD,
        headDate: HEAD_DATE,
        reactions: [reaction("+1", before), reaction("eyes", before)]
      });
      assert.equal(status.status, "pending");
      assert.equal(
        reviewerStatus(codexR, {
          head: HEAD,
          headDate: null,
          reactions: [reaction("+1", after)]
        }).status,
        "pending"
      );
    });

    test("an in-progress reaction means started, a later done reaction completes", () => {
      const started = reviewerStatus(codexR, {
        head: HEAD,
        headDate: HEAD_DATE,
        reactions: [reaction("eyes", after)]
      });
      assert.equal(started.status, "in-progress");
      assert.equal(started.kind, "reaction");
      assert.equal(
        reviewerStatus(codexR, {
          head: HEAD,
          headDate: HEAD_DATE,
          reactions: [
            reaction("eyes", "2026-11-08T10:05:00Z"),
            reaction("+1", after)
          ]
        }).status,
        "reviewed"
      );
    });

    test("a reaction by another login or with another content does not count", () => {
      assert.equal(
        reviewerStatus(codexR, {
          head: HEAD,
          headDate: HEAD_DATE,
          reactions: [reaction("+1", after, { login: "someone" })]
        }).status,
        "pending"
      );
      assert.equal(
        reviewerStatus(codexR, {
          head: HEAD,
          headDate: HEAD_DATE,
          reactions: [reaction("heart", after)]
        }).status,
        "pending"
      );
    });

    test("a reviewer without a reactions config ignores reactions", () => {
      assert.equal(
        reviewerStatus(codex, {
          head: HEAD,
          headDate: HEAD_DATE,
          reactions: [reaction("+1", after)]
        }).status,
        "pending"
      );
    });

    test("a review or a comment keeps precedence over a reaction", () => {
      const review = reviewerStatus(codexR, {
        head: HEAD,
        headDate: HEAD_DATE,
        reviews: [codexReview(HEAD)],
        reactions: [reaction("+1", after)]
      });
      assert.equal(review.kind, "review");
      const comment = reviewerStatus(codexR, {
        head: HEAD,
        headDate: HEAD_DATE,
        comments: [
          {
            id: 9,
            login: "chatgpt-codex-connector[bot]",
            body: codexSummary(HEAD, "completed"),
            created_at: after,
            updated_at: after
          }
        ],
        reactions: [reaction("+1", after)]
      });
      assert.equal(comment.kind, "comment");
    });
  });

  test("triggerPosted only sees trigger comments on the current head", () => {
    const comment = (at) => ({
      login: "me",
      body: "@codex review please",
      created_at: at
    });
    assert.ok(
      triggerPosted("@codex review", {
        headDate: HEAD_DATE,
        comments: [comment("2026-11-08T10:01:00Z")]
      })
    );
    assert.ok(
      !triggerPosted("@codex review", {
        headDate: HEAD_DATE,
        comments: [comment("2026-11-08T09:59:00Z")]
      })
    );
    assert.ok(!triggerPosted(null, { comments: [] }));
  });
});

describe("waitForReview", () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "esp-wait-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("waits until the reviewer reviews the head, with backoff", async () => {
    const client = fakeClient([{}, {}, {}, { reviews: [codexReview(HEAD)] }]);
    const clock = fakeClock();
    const statePath = join(dir, "fix-review-wait.json");
    const { result } = await waitForReview(baseOptions({ statePath }), {
      client,
      ...clock
    });
    assert.equal(result.status, "done");
    assert.deepEqual(clock.sleeps, [60_000, 90_000, 135_000]);
    assert.deepEqual(result.outputs.completed, ["codex"]);
    assert.equal(result.outputs.polls, 4);
    assert.equal(result.outputs.head, HEAD);
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    assert.equal(state.status, "done");
    assert.ok(state.ended_at);
  });

  test("head SHA mismatch: an old review does not count, and a new head resets the wait", async () => {
    const client = fakeClient([
      { head: OLD, reviews: [] },
      { head: OLD, reviews: [] },
      { head: HEAD, reviews: [codexReview(OLD)] },
      { head: HEAD, reviews: [codexReview(OLD), codexReview(HEAD, { id: 2 })] }
    ]);
    const clock = fakeClock();
    const lines = [];
    const { result, state } = await waitForReview(baseOptions(), {
      client,
      ...clock,
      log: (l) => lines.push(l)
    });
    assert.equal(result.status, "done");
    assert.equal(result.outputs.head, HEAD);
    assert.deepEqual(state.heads, [OLD, HEAD]);
    assert.ok(lines.some((l) => l.startsWith("head changed")));
    // The backoff restarts on the new head.
    assert.deepEqual(clock.sleeps, [60_000, 90_000, 60_000]);
  });

  test("times out to awaiting-human with the choice as a blocker", async () => {
    const client = fakeClient([{ reviews: [codexReview(OLD)] }]);
    const clock = fakeClock();
    const { result } = await waitForReview(baseOptions({ timeoutMinutes: 5 }), {
      client,
      ...clock
    });
    assert.equal(result.status, "awaiting-human");
    assert.match(result.summary, /Timed out after 5 min/);
    assert.match(result.blockers[0], /wait again/);
    assert.deepEqual(result.outputs.pending, ["codex"]);
    const waited = clock.sleeps.reduce((a, b) => a + b, 0);
    assert.equal(waited, 5 * 60_000);
  });

  test("multiple reviewers: done only when every reviewer reviewed the head", async () => {
    const claudeComment = {
      id: 4,
      login: "claude[bot]",
      body: "# Review\nNo issues.",
      created_at: "2026-11-08T10:30:00Z"
    };
    const client = fakeClient([
      { reviews: [codexReview(HEAD)] },
      { reviews: [codexReview(HEAD)] },
      { reviews: [codexReview(HEAD)], comments: [claudeComment] }
    ]);
    const clock = fakeClock();
    const reviewers = resolveReviewers(["codex", "claude"], CONFIGURED);
    const { result } = await waitForReview(baseOptions({ reviewers }), {
      client,
      ...clock
    });
    assert.equal(result.status, "done");
    assert.deepEqual(result.outputs.completed, ["codex", "claude"]);
    assert.deepEqual(result.outputs.reviewers, {
      codex: "reviewed",
      claude: "reviewed"
    });
    assert.equal(clock.sleeps.length, 2);
  });

  test("multiple reviewers: a timeout lists only the missing ones", async () => {
    const client = fakeClient([{ reviews: [codexReview(HEAD)] }]);
    const reviewers = resolveReviewers(["codex", "claude"], CONFIGURED);
    const { result } = await waitForReview(
      baseOptions({ reviewers, timeoutMinutes: 2 }),
      { client, ...fakeClock() }
    );
    assert.equal(result.status, "awaiting-human");
    assert.deepEqual(result.outputs.completed, ["codex"]);
    assert.deepEqual(result.outputs.pending, ["claude"]);
    assert.match(result.blockers[0], /claude/);
  });

  test("posts the trigger once per head, never on the first poll", async () => {
    const client = fakeClient([{}, {}, {}, { reviews: [codexReview(HEAD)] }]);
    const { result } = await waitForReview(baseOptions({ trigger: true }), {
      client,
      ...fakeClock()
    });
    assert.equal(result.status, "done");
    assert.deepEqual(client.calls.comment, [
      { number: 7, body: "@codex review" }
    ]);
    assert.deepEqual(result.outputs.triggered, ["codex"]);
  });

  test("does not trigger when a trigger comment exists or the review is in progress", async () => {
    const existing = {
      id: 5,
      login: "me",
      body: "@codex review",
      created_at: "2026-11-08T10:01:00Z"
    };
    const running = {
      id: 6,
      login: "chatgpt-codex-connector[bot]",
      body: codexSummary(HEAD, "in_progress"),
      created_at: "2026-11-08T10:02:00Z"
    };
    for (const comments of [[existing], [running]]) {
      const client = fakeClient([
        { comments },
        { comments },
        { comments, reviews: [codexReview(HEAD)] }
      ]);
      await waitForReview(baseOptions({ trigger: true }), {
        client,
        ...fakeClock()
      });
      assert.deepEqual(client.calls.comment, []);
    }
  });

  test("a closed pull request fails", async () => {
    const client = fakeClient([{ state: "MERGED" }]);
    const { result } = await waitForReview(baseOptions(), {
      client,
      ...fakeClock()
    });
    assert.equal(result.status, "failed");
    assert.match(result.summary, /merged/);
  });

  test("transient gh errors are retried, persistent ones fail", async () => {
    const ok = fakeClient([{ reviews: [codexReview(HEAD)] }], { failures: 2 });
    assert.equal(
      (await waitForReview(baseOptions(), { client: ok, ...fakeClock() }))
        .result.status,
      "done"
    );
    const broken = fakeClient([{}], { failures: 99 });
    const { result } = await waitForReview(baseOptions(), {
      client: broken,
      ...fakeClock()
    });
    assert.equal(result.status, "failed");
    assert.match(result.summary, /5 time/);
  });

  test("with only checks pending, it polls at most every 60 seconds", async () => {
    const waiting = {
      reviews: [codexReview(HEAD)],
      checks: [{ name: "ci", bucket: "pending" }]
    };
    const done = {
      reviews: [codexReview(HEAD)],
      checks: [{ name: "ci", bucket: "pass" }]
    };
    const clock = fakeClock();
    await waitForReview(baseOptions({ checks: true }), {
      client: fakeClient([waiting, waiting, waiting, done]),
      ...clock
    });
    assert.deepEqual(clock.sleeps, [60_000, 60_000, 60_000]);
  });

  test("--once checks a single time", async () => {
    const client = fakeClient([{}]);
    const clock = fakeClock();
    const { result } = await waitForReview(baseOptions({ once: true }), {
      client,
      ...clock
    });
    assert.equal(result.status, "awaiting-human");
    assert.equal(clock.sleeps.length, 0);
  });

  test("an interrupted wait keeps its clock", async () => {
    const statePath = join(dir, "fix-review-wait.json");
    writeFileSync(
      statePath,
      JSON.stringify({
        pr: 7,
        started_at: "2026-11-08T09:40:00Z",
        ended_at: null,
        triggered: []
      })
    );
    const client = fakeClient([{}]);
    const { result } = await waitForReview(
      baseOptions({ statePath, timeoutMinutes: 30 }),
      { client, ...fakeClock() }
    );
    // Started 25 minutes before the clock: 5 minutes left.
    assert.equal(result.status, "awaiting-human");
    assert.equal(result.outputs.waited_seconds, 30 * 60);
  });

  test("writes only its state file in the run dir", async () => {
    const runDir = join(dir, "run");
    const runs = spawnSync(
      process.execPath,
      [
        join(HERE, "..", "runs.mjs"),
        "create",
        "wait",
        "--root",
        dir,
        "--run-dir",
        runDir,
        "--workflow",
        "esp-fix-review"
      ],
      {
        encoding: "utf8"
      }
    );
    assert.equal(runs.status, 0, runs.stderr);
    const client = fakeClient([{ reviews: [codexReview(HEAD)] }]);
    const { result } = await waitForReview(
      baseOptions({ runDir, statePath: join(runDir, "fix-review-wait.json") }),
      { client, ...fakeClock() }
    );
    assert.equal(result.status, "done");
    assert.deepEqual(readdirSync(runDir).sort(), [
      "fix-review-wait.json",
      "run.json"
    ]);
  });
});

describe("waiting on reactions", () => {
  test("a done reaction on the head ends the wait, a stale one before a new head does not", async () => {
    const clock = fakeClock();
    const client = fakeClient([
      { reactions: [reaction("+1", "2026-11-08T10:20:00Z")] },
      {
        head: OLD,
        headDate: "2026-11-08T10:30:00Z",
        reactions: [reaction("+1", "2026-11-08T10:20:00Z")]
      },
      {
        head: OLD,
        headDate: "2026-11-08T10:30:00Z",
        reactions: [
          reaction("+1", "2026-11-08T10:20:00Z"),
          reaction("+1", "2026-11-08T10:40:00Z", { id: 6 })
        ]
      }
    ]);
    const options = baseOptions({
      reviewers: resolveReviewers(["codex"], WITH_REACTIONS),
      once: true
    });
    const first = await waitForReview(options, { client, ...clock });
    assert.equal(first.result.status, "done");
    assert.equal(first.state.reviewers.codex.kind, "reaction");

    const second = await waitForReview(
      { ...options, once: false },
      { client, ...clock }
    );
    assert.equal(second.result.status, "done");
    assert.equal(second.result.outputs.head, OLD);
    assert.equal(second.result.outputs.polls, 2);
    assert.equal(second.state.reviewers.codex.id, 6);
  });

  test("a reactions error is logged and counts as no reactions", async () => {
    const clock = fakeClock();
    const client = fakeClient([
      { reactions: new WaitError("gh api reactions failed: HTTP 502") }
    ]);
    const { result, state } = await waitForReview(
      baseOptions({
        reviewers: resolveReviewers(["codex"], WITH_REACTIONS),
        once: true
      }),
      { client, ...clock }
    );
    assert.equal(result.status, "awaiting-human");
    assert.equal(state.errors.length, 1);
    assert.match(state.errors[0].message, /reactions failed/);
  });

  test("reactions are not fetched when no reviewer reads them", async () => {
    const clock = fakeClock();
    const client = fakeClient([{ reviews: [codexReview(HEAD)] }]);
    await waitForReview(baseOptions({ once: true }), { client, ...clock });
    assert.equal(client.calls.reactions, undefined);
  });
});

describe("absent reviewers", () => {
  const pass = [{ name: "ci", state: "pass", bucket: "pass" }];
  const both = () => resolveReviewers(["claude", "codex"], CONFIGURED);
  const claudeOnly = () => resolveReviewers(["claude"], CONFIGURED);
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "esp-wait-absent-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("hasActivity sees reviews, comments and reactions on any commit", () => {
    const [claude] = claudeOnly();
    assert.ok(!hasActivity(claude, { reviews: [codexReview(HEAD)] }));
    assert.ok(
      hasActivity(claude, {
        reviews: [codexReview(OLD, { login: "claude[bot]" })]
      })
    );
    assert.ok(hasActivity(claude, { comments: [{ login: "claude" }] }));
    assert.ok(hasActivity(claude, { reactions: [{ login: "claude[bot]" }] }));
  });

  test("PR #26: a reviewer with no activity is absent after the window, the wait ends done", async () => {
    const client = fakeClient([{ reviews: [codexReview(HEAD)], checks: pass }]);
    const clock = fakeClock();
    const lines = [];
    const { result, state } = await waitForReview(
      baseOptions({ reviewers: both(), checks: true, absentMinutes: 10 }),
      { client, ...clock, log: (line) => lines.push(line) }
    );
    assert.equal(result.status, "done");
    assert.deepEqual(result.outputs.reviewers, {
      claude: "absent",
      codex: "reviewed"
    });
    assert.deepEqual(result.outputs.absent, ["claude"]);
    assert.equal(result.outputs.absent_minutes, 10);
    assert.deepEqual(result.outputs.pending, []);
    assert.equal(result.outputs.waited_seconds, 600);
    assert.match(result.summary, /codex reviewed #7.*claude absent/);
    assert.equal(state.reviewers.claude.status, "absent");
    assert.deepEqual(state.absent, ["claude"]);
    assert.equal(
      lines.filter((l) => l === "claude absent: no activity on #7 after 10 min")
        .length,
      1
    );
  });

  test("a reviewer with activity on an earlier commit is never absent", async () => {
    const client = fakeClient([
      {
        reviews: [
          codexReview(HEAD),
          codexReview(OLD, { id: 2, login: "claude[bot]" })
        ]
      }
    ]);
    const clock = fakeClock();
    const { result } = await waitForReview(
      baseOptions({ reviewers: both(), absentMinutes: 1, timeoutMinutes: 15 }),
      { client, ...clock }
    );
    assert.equal(result.status, "awaiting-human");
    assert.match(result.summary, /Timed out after 15 min/);
    assert.deepEqual(result.outputs.pending, ["claude"]);
    assert.equal(result.outputs.absent, undefined);
  });

  test("absentMinutes 0 keeps waiting until the timeout", async () => {
    const client = fakeClient([{ reviews: [codexReview(HEAD)] }]);
    const clock = fakeClock();
    const { result } = await waitForReview(
      baseOptions({ reviewers: both(), absentMinutes: 0, timeoutMinutes: 15 }),
      { client, ...clock }
    );
    assert.equal(result.status, "awaiting-human");
    assert.deepEqual(result.outputs.pending, ["claude"]);
    assert.equal(result.outputs.reviewers.claude, "pending");
    assert.equal(client.calls.reactions, undefined);
  });

  test("every reviewer absent with --checks ends on the checks alone", async () => {
    const client = fakeClient([{ checks: pass }]);
    const clock = fakeClock();
    const { result } = await waitForReview(
      baseOptions({ reviewers: claudeOnly(), checks: true, absentMinutes: 10 }),
      { client, ...clock }
    );
    assert.equal(result.status, "done");
    assert.deepEqual(result.outputs.absent, ["claude"]);
    assert.match(result.summary, /claude absent.*checks passed/);
  });

  test("every reviewer absent without --checks is awaiting-human with blockers", async () => {
    const client = fakeClient([{}]);
    const clock = fakeClock();
    const { result } = await waitForReview(
      baseOptions({ reviewers: claudeOnly(), absentMinutes: 10 }),
      { client, ...clock }
    );
    assert.equal(result.status, "awaiting-human");
    assert.deepEqual(result.outputs.absent, ["claude"]);
    assert.equal(result.blockers.length, 1);
    assert.match(
      result.blockers[0],
      /claude did not show up on #7 after 10 min/
    );
  });

  test("an absent reviewer stays absent in the next wait of the same pull request", async () => {
    const statePath = join(dir, "wait.json");
    const clock = fakeClock();
    const options = baseOptions({
      reviewers: both(),
      absentMinutes: 10,
      statePath
    });
    const client = fakeClient([
      { reviews: [codexReview(HEAD)] },
      { reviews: [codexReview(HEAD)] }
    ]);
    const first = await waitForReview(options, { client, ...clock });
    assert.equal(first.result.status, "done");
    const second = await waitForReview(
      { ...options, once: true },
      { client, ...clock }
    );
    assert.equal(second.result.status, "done");
    assert.equal(second.result.outputs.reviewers.claude, "absent");
    assert.equal(second.result.outputs.polls, 1);
  });

  test("an absent reviewer that shows activity in a later wait is pending again", async () => {
    const statePath = join(dir, "wait.json");
    const clock = fakeClock();
    const options = baseOptions({
      reviewers: both(),
      absentMinutes: 10,
      statePath
    });
    const first = await waitForReview(options, {
      client: fakeClient([{ reviews: [codexReview(HEAD)] }]),
      ...clock
    });
    assert.equal(first.result.outputs.reviewers.claude, "absent");
    const lines = [];
    const client = fakeClient([
      {
        reviews: [
          codexReview(HEAD),
          codexReview(OLD, { id: 2, login: "claude[bot]" })
        ]
      }
    ]);
    const second = await waitForReview(
      { ...options, once: true },
      { client, ...clock, log: (line) => lines.push(line) }
    );
    assert.equal(second.result.outputs.reviewers.claude, "pending");
    assert.equal(second.result.outputs.absent, undefined);
    assert.deepEqual(second.state.absent, []);
    assert.ok(lines.includes("claude active on #7: no longer absent"));
  });

  test("a failed reactions fetch never newly marks a reaction-only reviewer absent", async () => {
    const statePath = join(dir, "wait.json");
    const clock = fakeClock();
    const options = baseOptions({
      reviewers: resolveReviewers(["claude", "codex"], WITH_REACTIONS),
      checks: true,
      absentMinutes: 10,
      statePath
    });
    const first = await waitForReview(options, {
      client: fakeClient([
        {
          reviews: [codexReview(HEAD, { login: "claude[bot]" })],
          reactions: [reaction("+1", "2026-11-08T10:04:00Z")],
          checks: pass
        }
      ]),
      ...clock
    });
    assert.equal(first.result.status, "done");
    assert.equal(first.state.reviewers.codex.kind, "reaction");
    await clock.sleep(20 * 60 * 1000);
    const second = await waitForReview(
      { ...options, once: true },
      {
        client: fakeClient([
          {
            head: OLD,
            headDate: "2026-11-08T10:24:00Z",
            reviews: [
              codexReview(HEAD, { login: "claude[bot]" }),
              codexReview(OLD, { id: 2, login: "claude[bot]" })
            ],
            reactions: new WaitError("gh api reactions failed: HTTP 502"),
            checks: pass
          }
        ]),
        ...clock
      }
    );
    assert.notEqual(second.result.status, "done");
    assert.equal(second.result.outputs.reviewers.codex, "pending");
    assert.equal(second.result.outputs.absent, undefined);
    assert.deepEqual(second.state.absent, []);
  });

  test("a trigger of its own restarts the window", async () => {
    // codex triggers on its second poll (60 s), so it turns absent 10 min later.
    const client = fakeClient([{}]);
    const clock = fakeClock();
    const { result } = await waitForReview(
      baseOptions({ absentMinutes: 10, trigger: true }),
      { client, ...clock }
    );
    assert.equal(client.calls.comment.length, 1);
    assert.equal(result.status, "awaiting-human");
    assert.deepEqual(result.outputs.absent, ["codex"]);
    assert.equal(result.outputs.waited_seconds, 660);
  });

  const operatorTrigger = {
    id: 9,
    login: "operator",
    body: "@codex review",
    created_at: "2026-11-08T10:34:00Z"
  };

  test("PR #27: a resumed wait sees a posted trigger before the expired window", async () => {
    const statePath = join(dir, "wait.json");
    const clock = fakeClock();
    const options = baseOptions({ checks: true, absentMinutes: 10, statePath });
    const first = await waitForReview(
      { ...options, once: true },
      { client: fakeClient([{ checks: pass }]), ...clock }
    );
    assert.equal(first.result.outputs.absent, undefined);
    await clock.sleep(30 * 60 * 1000);
    const client = fakeClient([
      { comments: [operatorTrigger], checks: pass },
      {
        comments: [operatorTrigger],
        reviews: [codexReview(HEAD)],
        checks: pass
      }
    ]);
    const { result, state } = await waitForReview(
      { ...options, trigger: true },
      { client, ...clock }
    );
    assert.equal(result.status, "done");
    assert.equal(result.outputs.reviewers.codex, "reviewed");
    assert.equal(result.outputs.absent, undefined);
    assert.equal(client.calls.comment.length, 0);
    assert.equal(state.triggered[0].posted, false);
  });

  test("a fresh trigger clears a carried absent status", async () => {
    const statePath = join(dir, "wait.json");
    const clock = fakeClock();
    const options = baseOptions({ checks: true, absentMinutes: 10, statePath });
    const first = await waitForReview(options, {
      client: fakeClient([{ checks: pass }]),
      ...clock
    });
    assert.deepEqual(first.result.outputs.absent, ["codex"]);
    await clock.sleep(20 * 60 * 1000);
    const lines = [];
    const second = await waitForReview(
      { ...options, trigger: true, once: true },
      {
        client: fakeClient([{ comments: [operatorTrigger], checks: pass }]),
        ...clock,
        log: (line) => lines.push(line)
      }
    );
    assert.equal(second.result.outputs.reviewers.codex, "pending");
    assert.equal(second.result.outputs.absent, undefined);
    assert.deepEqual(second.state.absent, []);
    assert.ok(lines.includes("codex triggered on #7: no longer absent"));
  });

  test("with auto-trigger, an expired window waits for the wait's own trigger", async () => {
    const statePath = join(dir, "wait.json");
    const clock = fakeClock();
    const options = baseOptions({ checks: true, absentMinutes: 10, statePath });
    await waitForReview(
      { ...options, once: true },
      { client: fakeClient([{ checks: pass }]), ...clock }
    );
    await clock.sleep(30 * 60 * 1000);
    const client = fakeClient([{ checks: pass }]);
    const { result } = await waitForReview(
      { ...options, trigger: true },
      { client, ...clock }
    );
    assert.equal(client.calls.comment.length, 1);
    assert.equal(result.status, "done");
    assert.deepEqual(result.outputs.absent, ["codex"]);
    assert.equal(result.outputs.waited_seconds, 660);
  });
});

describe("waiting for checks", () => {
  const check = (name, bucket) => ({ name, state: bucket, bucket });
  const reviewed = { reviews: [codexReview(HEAD)] };

  test("checksStatus classifies checks and applies the grace period", () => {
    const now = new Date("2026-11-08T10:01:00Z");
    assert.deepEqual(
      checksStatus([check("ci", "pass"), check("lint", "fail")], {
        headDate: HEAD_DATE,
        now,
        graceSeconds: 120
      }),
      { failing: ["lint"], pending: [], passing: ["ci"], registered: true }
    );
    const inGrace = checksStatus([], {
      headDate: HEAD_DATE,
      now,
      graceSeconds: 120
    });
    assert.equal(inGrace.registered, false);
    assert.equal(inGrace.pending.length, 1);
    assert.deepEqual(
      checksStatus([], { headDate: HEAD_DATE, now, graceSeconds: 30 }).pending,
      []
    );
  });

  test("reviews done and checks pending keeps waiting", async () => {
    const client = fakeClient([
      { ...reviewed, checks: [check("ci", "pending")] },
      { ...reviewed, checks: [check("ci", "pending")] },
      { ...reviewed, checks: [check("ci", "pass")] }
    ]);
    const clock = fakeClock();
    const { result } = await waitForReview(baseOptions({ checks: true }), {
      client,
      ...clock
    });
    assert.equal(result.status, "done");
    assert.equal(client.calls.pr, 3);
    assert.deepEqual(result.outputs.checks, {
      failing: [],
      pending: [],
      passing: ["ci"]
    });
    assert.match(result.summary, /checks passed/);
  });

  test("checks failing and reviews pending keeps waiting", async () => {
    const failing = { checks: [check("ci", "fail")] };
    const client = fakeClient([failing, failing, { ...failing, ...reviewed }]);
    const { result } = await waitForReview(baseOptions({ checks: true }), {
      client,
      ...fakeClock()
    });
    assert.equal(client.calls.pr, 3);
    assert.equal(result.status, "done");
  });

  test("both done with a failing check is done and reports it", async () => {
    const client = fakeClient([
      { ...reviewed, checks: [check("ci", "fail"), check("lint", "pass")] }
    ]);
    const { result } = await waitForReview(baseOptions({ checks: true }), {
      client,
      ...fakeClock()
    });
    assert.equal(result.status, "done");
    assert.deepEqual(result.outputs.checks.failing, ["ci"]);
    assert.deepEqual(result.outputs.checks.passing, ["lint"]);
    assert.match(result.summary, /1 failing \(ci\)/);
  });

  test("an empty check list is pending inside the grace period", async () => {
    // The clock starts 5 minutes after the head commit: a 10 minute grace
    // keeps the wait open until the timeout.
    const client = fakeClient([reviewed]);
    const { result } = await waitForReview(
      baseOptions({ checks: true, checksGraceSeconds: 600, timeoutMinutes: 3 }),
      { client, ...fakeClock() }
    );
    assert.equal(result.status, "awaiting-human");
    assert.match(result.summary, /checks/);
    assert.equal(result.outputs.checks.pending.length, 1);
  });

  test("an empty check list after the grace period counts as no checks", async () => {
    const client = fakeClient([reviewed]);
    const { result } = await waitForReview(
      baseOptions({ checks: true, checksGraceSeconds: 120 }),
      { client, ...fakeClock() }
    );
    assert.equal(result.status, "done");
    // The grace runs from when the wait first saw the head, not from its
    // older commit date, so the first empty poll is still pending.
    assert.ok(client.calls.pr > 1);
    assert.match(result.summary, /no checks/);
    assert.deepEqual(result.outputs.checks, {
      failing: [],
      pending: [],
      passing: []
    });
  });

  test("a CI run held for an approval ends the wait at once", async () => {
    const held = [{ name: "CI", url: "https://github.com/o/r/actions/runs/1" }];
    const client = { ...fakeClient([{}]), heldRuns: () => held };
    const clock = fakeClock();
    const { result } = await waitForReview(baseOptions({ checks: true }), {
      client,
      ...clock
    });
    assert.equal(result.status, "awaiting-human");
    assert.deepEqual(clock.sleeps, []);
    assert.deepEqual(result.outputs.checks.held, held);
    assert.match(result.blockers[0], /CI is waiting for an approval.*runs\/1/);
  });

  test("a pull request declared without checks never looks for held runs", async () => {
    const client = {
      ...fakeClient([reviewed]),
      heldRuns: () => assert.fail("not asked")
    };
    const { result } = await waitForReview(
      baseOptions({ checks: true, checksGraceSeconds: 0 }),
      { client, ...fakeClock() }
    );
    assert.equal(result.status, "done");
  });

  test("a timeout with pending checks asks to wait again", async () => {
    const client = fakeClient([
      { ...reviewed, checks: [check("ci", "pending")] }
    ]);
    const { result } = await waitForReview(
      baseOptions({ checks: true, timeoutMinutes: 5 }),
      { client, ...fakeClock() }
    );
    assert.equal(result.status, "awaiting-human");
    assert.match(result.blockers[0], /checks \(ci\)/);
    assert.deepEqual(result.outputs.checks.pending, ["ci"]);
  });

  test("without --checks the result has no checks output", async () => {
    const client = fakeClient([
      { ...reviewed, checks: [check("ci", "pending")] }
    ]);
    const { result } = await waitForReview(baseOptions(), {
      client,
      ...fakeClock()
    });
    assert.equal(result.status, "done");
    assert.equal(result.outputs.checks, undefined);
  });

  test("checks only, with no reviewers", async () => {
    const client = fakeClient([{ checks: [check("ci", "pass")] }]);
    const { result } = await waitForReview(
      baseOptions({ checks: true, reviewers: [] }),
      { client, ...fakeClock() }
    );
    assert.equal(result.status, "done");
    await assert.rejects(
      waitForReview(baseOptions({ reviewers: [] }), {
        client,
        ...fakeClock()
      }),
      /No reviewers/
    );
  });

  test("a closed pull request with pending checks fails", async () => {
    const client = fakeClient([
      { ...reviewed, state: "CLOSED", checks: [check("ci", "pending")] }
    ]);
    const { result } = await waitForReview(baseOptions({ checks: true }), {
      client,
      ...fakeClock()
    });
    assert.equal(result.status, "failed");
    assert.match(result.summary, /closed and the checks/);
  });
});

describe("CLI", () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "esp-wait-cli-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function runCli(args, reviews) {
    const fake = join(dir, "fake-gh.mjs");
    writeFileSync(
      fake,
      `const args = process.argv.slice(2);
if (args[0] === "pr" && args[1] === "view") {
  console.log(JSON.stringify({ number: 7, url: "https://github.com/o/r/pull/7", state: "OPEN", headRefOid: "${HEAD}", isDraft: false }));
} else if (args[0] === "api" && args[1].includes("/actions/runs?")) {
  console.log("[]");
} else if (args[0] === "api" && args[1].startsWith("repos/o/r/commits/")) {
  console.log("${HEAD_DATE}");
} else if (args[0] === "api" && args[2].includes("/reviews")) {
  for (const r of ${JSON.stringify(reviews)}) console.log(JSON.stringify(r));
} else if (args[0] === "api" && args[2].includes("/comments")) {
} else if (args[0] === "api" && args[2].includes("/reactions")) {
} else if (args[0] === "pr" && args[1] === "checks") {
  console.log(JSON.stringify([{ name: "ci", state: "FAILURE", bucket: "fail", link: "", workflow: "ci" }]));
  process.exit(1);
} else process.exit(3);
`
    );
    const env = {
      ...process.env,
      ESP_GH_CMD: JSON.stringify([process.execPath, fake]),
      ESP_SKILLS_HOME: join(dir, "home")
    };
    return spawnSync(
      process.execPath,
      [SCRIPT, ...args, "--project-dir", dir],
      { encoding: "utf8", env }
    );
  }

  test("prints the outcome and exits 0 when reviewed", () => {
    const res = runCli(
      ["7", "--reviewers", "codex", "--once"],
      [codexReview(HEAD)]
    );
    assert.equal(res.status, 0, res.stderr);
    const result = JSON.parse(res.stdout.trim().split("\n").pop());
    assert.equal(result.status, "done");
  });

  test("exits 0 with awaiting-human while still pending with --once", () => {
    const res = runCli(
      ["#7", "--reviewers", "codex", "--once"],
      [codexReview(OLD)]
    );
    assert.equal(res.status, 0, res.stderr);
    assert.equal(JSON.parse(res.stdout.trim()).status, "awaiting-human");
  });

  test("--checks reports the checks of the head", () => {
    const res = runCli(
      ["7", "--reviewers", "codex", "--checks", "--once"],
      [codexReview(HEAD)]
    );
    assert.equal(res.status, 0, res.stderr);
    const result = JSON.parse(res.stdout.trim().split("\n").pop());
    assert.deepEqual(result.outputs.checks.failing, ["ci"]);
  });

  test("usage errors exit 2", () => {
    const res = runCli(["feature/x", "--once"], []);
    assert.equal(res.status, 2);
    const bad = runCli(["7", "--poll-seconds", "nope"], []);
    assert.equal(bad.status, 2);
    const absent = runCli(["7", "--once", "--absent-minutes", "-1"], []);
    assert.equal(absent.status, 2);
    assert.match(absent.stderr, /--absent-minutes must be a number >= 0/);
  });

  test("a run dir without run.json is refused", () => {
    const res = runCli(["7", "--once", "--run-dir", join(dir, "missing")], []);
    assert.equal(res.status, 2);
    assert.match(res.stderr, /Not a run directory/);
    assert.ok(!existsSync(join(dir, "missing", "fix-review-wait.json")));
  });
});
