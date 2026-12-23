import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { MISSING_POLLS, run, runRelease } from "../release.mjs";
import { MergeError } from "../merge-ready.mjs";

const SPEC = {
  repo: "acme/kitchen-lib",
  commits: ["c1", "c2"],
  branch: "changeset-release/main",
  workflow: "release.yml",
  merge: "auto",
  checks: "required"
};

let dir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "esp-release-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/**
 * A repository in memory: `log` is the history of its base branch, `runs` and
 * `pulls` what GitHub lists. A version pull request branches off a commit of
 * the history (`from`).
 */
function repository({ log = ["c0", "c1", "c2"], checks = "pass" } = {}) {
  const repo = {
    log,
    runs: [],
    pulls: [],
    changesets: {},
    reruns: [],
    merges: 0,
    checks,
    push(sha, run) {
      if (!repo.log.includes(sha)) repo.log.push(sha);
      repo.runs.unshift({
        id: repo.runs.length + 1,
        head: sha,
        status: "completed",
        conclusion: "success",
        attempt: 1,
        url: `run-${sha}`,
        ...run
      });
    },
    open(from, number = 34) {
      repo.pulls.unshift({
        number,
        url: `https://github.com/acme/kitchen-lib/pull/${number}`,
        state: "OPEN",
        head: `v-${from}`,
        merge_commit: null
      });
    },
    /** The merge of a version pull request, and what the push starts. */
    merge(pull, run) {
      pull.state = "MERGED";
      pull.merge_commit = `m${pull.number}`;
      repo.merges += 1;
      repo.push(pull.merge_commit, run);
    }
  };
  const indexOf = (sha) => repo.log.indexOf(sha.replace(/^v-/, ""));
  repo.client = {
    defaultBranch: () => "main",
    pulls: () => repo.pulls.map((p) => ({ ...p })),
    runs: () => repo.runs.map((r) => ({ ...r })),
    contains: (_, sha, head) => indexOf(sha) <= indexOf(head),
    changesets: (_, sha) => repo.changesets[sha] ?? [],
    rerun: (_, id) => repo.reruns.push(id),
    packages: (_, pull) => [
      { name: "@acme/kitchen", version: `0.${pull.number}.0` }
    ]
  };
  const reports = {
    pass: { outcome: "ready", conditions: [] },
    pending: {
      outcome: "pending",
      conditions: [{ name: "checks", status: "pending", reason: "pending" }]
    },
    fail: {
      outcome: "blocked",
      conditions: [{ name: "checks", status: "fail", reason: "failing: ci" }]
    },
    held: {
      outcome: "blocked",
      conditions: [
        { name: "ci-approval", status: "fail", reason: "CI is waiting" }
      ]
    },
    none: { outcome: "ready", conditions: [] }
  };
  repo.gate = {
    report: () => reports[repo.checks],
    checkCount: () => (repo.checks === "none" ? 0 : 2),
    merge: async (url) => {
      repo.merge(
        repo.pulls.find((p) => p.url === url),
        repo.afterMerge
      );
      return { status: "merged", summary: "merged", outputs: {} };
    }
  };
  return repo;
}

/** Run the wait; `each(n)` changes the repository after poll `n`. */
async function release(repo, { spec = {}, each = () => {}, ...options } = {}) {
  let t = Date.parse("2026-12-01T10:00:00Z");
  let polls = 0;
  return runRelease(
    {
      client: repo.client,
      gate: repo.gate,
      now: () => new Date(t),
      sleep: async (ms) => {
        t += ms;
        await each(++polls);
      },
      statePath: join(dir, "release.json")
    },
    { ...SPEC, ...spec },
    { timeoutMinutes: 60, intervalSeconds: 30, ...options }
  );
}

describe("a release", () => {
  test("goes from the merged milestones to the published packages, with one merge", async () => {
    const repo = repository({ checks: "pending" });
    repo.push("c1");
    repo.push("c2", { status: "in_progress", conclusion: null });
    repo.afterMerge = { status: "queued", conclusion: null };
    const block = await release(repo, {
      each: (n) => {
        if (n === 1) {
          repo.runs[0].status = "completed";
          repo.runs[0].conclusion = "success";
          repo.open("c2");
        }
        if (n === 2) repo.checks = "pass";
        if (n === 5)
          Object.assign(repo.runs[0], {
            status: "completed",
            conclusion: "success"
          });
      }
    });
    assert.equal(block.status, "done", block.summary);
    assert.equal(repo.merges, 1);
    assert.deepEqual(block.outputs.packages, [
      { name: "@acme/kitchen", version: "0.34.0" }
    ]);
    const state = JSON.parse(readFileSync(join(dir, "release.json"), "utf8"));
    assert.equal(state.status, "done");
    assert.ok(state.ended_at);
    assert.equal(state.outputs.kind, "release");
  });

  test("restarted after the merge, it waits for the workflow and never merges again", async () => {
    const repo = repository();
    repo.push("c2");
    repo.open("c2");
    repo.afterMerge = { status: "in_progress", conclusion: null };
    const cut = await release(repo, { once: true });
    assert.equal(cut.status, "waiting");
    assert.equal(repo.merges, 1);
    repo.runs[0].status = "completed";
    repo.runs[0].conclusion = "success";
    const block = await release(repo);
    assert.equal(block.status, "done");
    assert.equal(repo.merges, 1);
  });

  test("a release someone else finished is found, with nothing merged", async () => {
    const repo = repository();
    repo.push("c2");
    repo.open("c2");
    repo.merge(repo.pulls[0]);
    repo.merges = 0;
    const block = await release(repo);
    assert.equal(block.status, "done");
    assert.equal(repo.merges, 0);
  });

  test("waits for a version pull request that holds every commit", async () => {
    const repo = repository();
    repo.push("c1");
    repo.open("c1");
    const early = await release(repo, { once: true });
    assert.equal(early.status, "waiting");
    assert.equal(repo.merges, 0);
  });

  test("a changeset that landed before the merge needs the next version pull request", async () => {
    const repo = repository({ log: ["c0", "c1", "c2", "c3"] });
    repo.push("c2");
    repo.open("c2");
    repo.changesets.m34 = ["late.md"];
    const block = await release(repo, {
      each: (n) => {
        if (n === 1) repo.open("m34", 35);
      }
    });
    assert.equal(block.status, "done");
    assert.equal(repo.merges, 2);
    assert.deepEqual(block.outputs.packages, [
      { name: "@acme/kitchen", version: "0.35.0" }
    ]);
  });
});

describe("a release stops", () => {
  test("when the merged work has no changeset", async () => {
    const repo = repository();
    repo.push("c2");
    const block = await release(repo);
    assert.equal(block.status, "failed");
    assert.match(block.summary, /has no changeset/);
    assert.equal(block.outputs.polls, MISSING_POLLS);
  });

  test("when the CI of the version pull request fails", async () => {
    const repo = repository({ checks: "fail" });
    repo.push("c2");
    repo.open("c2");
    const block = await release(repo);
    assert.equal(block.status, "failed");
    assert.match(block.summary, /failing: ci/);
    assert.equal(repo.merges, 0);
  });

  test("for the owner on held or absent CI, unless the repository runs none", async () => {
    for (const checks of ["held", "none"]) {
      const repo = repository({ checks });
      repo.push("c2");
      repo.open("c2");
      const block = await release(repo);
      assert.equal(block.status, "awaiting-human", checks);
      assert.equal(block.outputs.pr.number, 34);
      assert.equal(repo.merges, 0);
    }
    const repo = repository({ checks: "none" });
    repo.push("c2");
    repo.open("c2");
    const block = await release(repo, { spec: { checks: "none-expected" } });
    assert.equal(block.status, "done");
  });

  test("for the owner when the merge policy is human, then goes on", async () => {
    const repo = repository();
    repo.push("c2");
    repo.open("c2");
    const spec = { merge: "human" };
    const block = await release(repo, { spec });
    assert.equal(block.status, "awaiting-human");
    assert.equal(repo.merges, 0);
    repo.merge(repo.pulls[0]);
    assert.equal((await release(repo, { spec })).status, "done");
  });

  test("after the workflow failed twice", async () => {
    const repo = repository();
    repo.push("c2");
    repo.open("c2");
    repo.afterMerge = { conclusion: "failure" };
    const block = await release(repo, {
      each: () => {
        if (repo.reruns.length > 0) repo.runs[0].attempt = 2;
      }
    });
    assert.equal(block.status, "failed");
    assert.match(block.summary, /ended failure twice/);
    assert.deepEqual(repo.reruns, [2]);
  });

  test("at the deadline, and after GitHub errors in a row", async () => {
    const slow = repository();
    const late = await release(slow, { timeoutMinutes: 2 });
    assert.equal(late.status, "awaiting-human");
    assert.equal(late.outputs.timed_out, true);
    const down = repository();
    down.client.runs = () => {
      throw new MergeError("HTTP 502");
    };
    const block = await release(down);
    assert.equal(block.status, "failed");
    assert.match(block.summary, /4 errors in a row/);
  });
});

test("usage errors exit 2", async () => {
  await assert.rejects(run(["--repo", "acme/kitchen-lib"]), {
    exitCode: 2,
    message: /--project-dir is required/
  });
  await assert.rejects(run(["--rpo", "x"]), { exitCode: 2 });
});
