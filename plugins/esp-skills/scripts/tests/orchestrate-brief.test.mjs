import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { BRIEF_LIMIT } from "../lib/orchestrate/brief.mjs";
import { addItem, updateItem } from "../lib/orchestrate/queue.mjs";
import { writeGraph, writeNewState } from "../lib/orchestrate/state.mjs";
import { run } from "../orchestrate.mjs";

const AT = "2026-03-02T08:00:00.000Z";
const ENV = { ESP_RUNS_NOW: AT };
const N = 42;
const idOf = (n) => `M${String(n).padStart(2, "0")}`;

let dir;

const ship = (n, extra = {}) => ({
  id: idOf(n),
  kind: "ship",
  title: `Bake the ${n}th loaf of the long bakery milestone title`,
  repo: "o/bakery",
  repo_dir: "/bakery",
  depends_on: n > 1 ? [idOf(n - 1)] : [],
  files: [`src/loaf-${n}.js`],
  files_missing: [],
  resources: [],
  ...extra
});

function setup(units, entries, extra = {}) {
  writeFileSync(join(dir, "run.json"), "{}");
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
    units: entries,
    waits: {},
    ...extra
  });
  writeGraph(dir, { epic: null, mode: "auto", units });
}

const brief = () => run(["brief", "--run-dir", dir], ENV).output;
const outcome = () => run(["outcome", "--run-dir", dir], ENV).output;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "esp-brief-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A busy run: 42 units, 10 landed, 3 running, held units, questions, events. */
function busyRun() {
  const units = Array.from({ length: N }, (_, i) =>
    ship(i + 1, { depends_on: [], files: ["src/shared.js"] })
  );
  // The units 11 to 13 run on their own files; the rest share one file.
  for (const n of [11, 12, 13]) units[n - 1].files = [`src/own-${n}.js`];
  const entries = {};
  units.forEach((u, i) => {
    if (i < 10) entries[u.id] = { status: "merged", pr: `https://x/pr/${i}` };
    else if (i < 13) entries[u.id] = { status: "running" };
    else entries[u.id] = { status: "pending" };
  });
  entries[idOf(20)] = {
    status: "failed",
    reason: "the gates failed twice",
    recoveries: 1,
    recovery: { case: "verification", action: "investigate", at: AT }
  };
  setup(units, entries);
  for (let i = 0; i < 14; i++) {
    const { item } = addItem(
      dir,
      {
        unit: idOf(11),
        kind: "question",
        title: `Which flour ${i}?`,
        detail: null,
        evidence: [],
        choices: [
          { key: "a", text: "rye" },
          { key: "b", text: "wheat" }
        ],
        recommended: "a",
        applied: null,
        blocks: []
      },
      ENV
    );
    updateItem(dir, item.id, (it) => {
      it.status = "waiting";
    });
  }
  writeFileSync(
    join(dir, "events.jsonl"),
    Array.from({ length: 12 }, (_, i) =>
      JSON.stringify({ at: AT, type: "report", unit: idOf(11), text: `e${i}` })
    ).join("\n")
  );
}

describe("brief", () => {
  test("a 42-milestone busy run stays under the limit and says what it cut", () => {
    busyRun();
    const text = brief();
    assert.ok(text.length < BRIEF_LIMIT, `${text.length} characters`);
    assert.match(text, /10 of 42 landed \(not listed\)/);
    assert.match(text, /Running \(3\)/);
    assert.match(text, /M11 .*\[running\]/);
    assert.match(text, /Held \(\d+\)/);
    assert.match(text, /M14: limit with M11/);
    assert.match(text, /Questions waiting for the owner \(14\)/);
    assert.match(text, /\.\.\. \d+ more not shown/);
    assert.match(text, /Unhandled events \(12\)/);
    assert.match(text, /M20 failed: the gates failed twice \[verification\]/);
    assert.match(text, /Next allowed actions/);
    assert.match(text, /ask-owner: 14 question\(s\) wait, from AO-1/);
    assert.match(text, /unit add --kind investigate --blocks M20/);
    assert.doesNotMatch(text, /M01 /);
  });

  test("the settings and the usage limit are printed", () => {
    setup(
      [ship(1)],
      { M01: { status: "pending" } },
      {
        usage_limit: { until: "2026-03-02T12:00:00.000Z" }
      }
    );
    const text = brief();
    assert.match(text, /autonomy ask-important \(ask on /);
    assert.match(text, /max_parallel 3, pool_spare 2, max_recoveries 2/);
    assert.match(text, /usage limit until 2026-03-02T12:00:00.000Z/);
    assert.match(text, /M01: usage-limit/);
  });

  test("the run settings are printed, and units outside --only end the run", () => {
    setup(
      [ship(1), ship(2), ship(3)],
      {
        M01: { status: "merged", pr: "https://x/pr/1" },
        M02: { status: "merged", pr: "https://x/pr/2" },
        M03: { status: "pending" }
      },
      {}
    );
    const settings = (extra) => {
      const path = join(dir, "orchestrate.json");
      const s = JSON.parse(readFileSync(path, "utf8"));
      Object.assign(s.settings, extra);
      writeFileSync(path, JSON.stringify(s));
    };
    settings({ autonomy: "full-auto", launcher: "background", only: "1-2" });
    const text = brief();
    assert.match(text, /autonomy full-auto/);
    assert.match(text, /launcher background, only 1-2/);
    assert.match(text, /outcome: every unit is terminal/);
    const out = outcome();
    assert.equal(out.status, "merged");
    assert.match(
      out.not_landed.find((u) => u.id === "M03").why,
      /outside --only 1-2/
    );
  });

  test("handled events are left out, and a run with no graph asks for intake", () => {
    setup(
      [ship(1)],
      { M01: { status: "running" } },
      {
        events_handled_at: AT
      }
    );
    writeFileSync(
      join(dir, "events.jsonl"),
      `${JSON.stringify({ at: AT, type: "report", text: "old" })}\n` +
        `${JSON.stringify({ at: "2026-03-02T09:00:00.000Z", type: "report", text: "new" })}\n`
    );
    const text = brief();
    assert.match(text, /Unhandled events \(1\)/);
    assert.match(text, /new/);
    assert.doesNotMatch(text, /old/);
  });
});

describe("the next actions of the brief", () => {
  const stopped = (status, recovery) => {
    setup([ship(1)], {
      M01: { status, reason: "It burned", recoveries: 2, recovery }
    });
    return brief();
  };

  test("a unit that needs a fix is not sent again by hand", () => {
    const text = stopped("failed", { case: "conflict", action: "fix", at: AT });
    assert.match(text, /unit add --kind fix --blocks M01/);
    assert.doesNotMatch(text, /unit retry/);
  });

  test("only the owner sends a repeated failure again", () => {
    const recovery = { case: "repeated-failure", action: "decide", at: AT };
    for (const status of ["awaiting-human", "stuck"])
      assert.match(stopped(status, recovery), /unit retry M01 --by owner/);
    const other = { case: "decision", action: "decide", at: AT };
    assert.doesNotMatch(stopped("awaiting-human", other), /--by owner/);
  });

  test("outcome comes in phase done", () => {
    const landed = { M01: { status: "merged" } };
    setup([ship(1)], landed, { phase: "done" });
    assert.match(brief(), /- outcome: the run is done/);
  });

  test("a check starts its wait, and an await-pr that found its pull request its child", () => {
    setup(
      [
        {
          id: "c",
          kind: "check",
          title: "Release",
          depends_on: [],
          command: "true"
        },
        {
          id: "p",
          kind: "await-pr",
          title: "Bot PR",
          repo: "o/r",
          depends_on: [],
          match: { head: "bot" }
        }
      ],
      {
        c: { status: "pending" },
        p: { status: "pending", pr: "https://github.com/o/r/pull/2" }
      }
    );
    assert.match(brief(), /- start: c \(wait start\) Release/);
    assert.match(brief(), /- start: p Bot PR/);
  });

  test("a usage limit is gone after its reset", () => {
    const until = "2026-03-02T07:00:00.000Z";
    const usage_limit = { until };
    setup([ship(1)], { M01: { status: "pending" } }, { usage_limit });
    assert.match(brief(), /- start: M01/);
    assert.doesNotMatch(brief(), /usage limit/);
    setup([ship(1)], { M01: { status: "merged" } }, { usage_limit });
    assert.match(brief(), /- outcome: every unit is terminal/);
  });

  const raise = (title, extra = {}) =>
    addItem(
      dir,
      {
        unit: "M01",
        kind: "bug",
        title,
        detail: null,
        evidence: [],
        choices: [],
        recommended: null,
        applied: null,
        blocks: [],
        ...extra
      },
      ENV
    ).item;

  test("open items are triaged before anything starts, and kept in the outcome", () => {
    setup([ship(1), ship(2)], {
      M01: { status: "merged" },
      M02: { status: "pending" }
    });
    const { id } = raise("The till rounds up");
    const text = brief();
    assert.match(text, /Open queue items \(1\):\n- AO-1 \(M01, bug\) The till/);
    assert.ok(text.indexOf("- triage: 1 open") < text.indexOf("- start: M02"));
    assert.match(text, /- triage: /);
    assert.deepEqual(outcome().open, [
      { id, unit: "M01", kind: "bug", title: "The till rounds up" }
    ]);
  });

  const cli = (...args) => run([...args, "--run-dir", dir], ENV).output;
  /** Logging a decision needs a valid run. */
  const validRun = () =>
    writeFileSync(
      join(dir, "run.json"),
      JSON.stringify({
        id: "bakery",
        type: "skill",
        status: "running",
        started_at: AT
      })
    );

  test("a unit stopped on a decision of the owner waits for the answer", () => {
    for (const named of [true, false]) {
      setup([ship(1)], { M01: { status: "running" } });
      validRun();
      mkdirSync(join(dir, "reports"), { recursive: true });
      writeFileSync(
        join(dir, "reports", "M01.json"),
        JSON.stringify({
          unit: "M01",
          at: AT,
          status: "needs-decision",
          summary: "Rye or wheat?"
        })
      );
      const { response } = cli("record", "--unit", "M01");
      assert.match(response.note, /queue add --unit <id> --blocks <id>/);
      const flags = "--unit M01 --blocks M01";
      assert.ok(
        brief().includes(`queue add ${flags} and decide, then unit retry M01`)
      );
      const { item } = cli(
        ...["queue", "add", "--kind", "question", "--title", `Flour ${named}`],
        ...(named ? flags.split(" ") : ["--unit", "M01"])
      );
      cli("decide", "--item", item.id, "--importance", "owner-only");
      const wait = `wait for the answer to ${item.id}, then unit retry M01`;
      assert.ok(brief().includes(wait));
      assert.doesNotMatch(brief(), /queue add/);
      if (named) {
        cli("unit", "retry", "M01");
        assert.deepEqual(cli("schedule").start, []);
      }
      cli("answer", "--item", item.id, "--answer", "Rye");
      assert.ok(!brief().includes(wait));
      if (named)
        assert.deepEqual(
          cli("schedule").start.map((u) => u.id),
          ["M01"]
        );
    }
  });

  test("a held decision is named with its item, until the owner answers", () => {
    setup([ship(1), ship(2, { depends_on: [] })], {
      M01: { status: "running" },
      M02: { status: "pending" }
    });
    const { id } = raise("Which flour?", {
      kind: "question",
      choices: [
        { key: "a", text: "rye" },
        { key: "b", text: "wheat" }
      ],
      recommended: "a",
      blocks: ["M02"]
    });
    validRun();
    cli("decide", "--item", id, "--importance", "owner-only");
    assert.match(brief(), /- M02: decision on AO-1/);
    assert.deepEqual(cli("schedule").start, []);
    cli("answer", "--item", id, "--option", "a");
    assert.deepEqual(
      cli("schedule").start.map((u) => u.id),
      ["M02"]
    );
  });
});

describe("outcome", () => {
  test("lists what landed, what did not and why, decisions by risk and deferred items", () => {
    const units = [ship(1), ship(2), ship(3)];
    setup(units, {
      M01: { status: "merged", pr: "https://x/pr/1" },
      M02: { status: "failed", reason: "CI broke" },
      M03: { status: "pending" }
    });
    writeFileSync(
      join(dir, "decisions.jsonl"),
      [
        { id: "D001", risk: "high", decision: "Dropped the glaze" },
        { id: "D002", risk: "low", decision: "Used rye" }
      ]
        .map((d) => JSON.stringify(d))
        .join("\n")
    );
    const { item } = addItem(
      dir,
      {
        unit: "M02",
        kind: "idea",
        title: "Sell bread",
        detail: null,
        evidence: [],
        choices: [],
        recommended: null,
        applied: null,
        blocks: []
      },
      ENV
    );
    run(
      ["queue", "defer", item.id, "--reason", "later", "--run-dir", dir],
      ENV
    );
    const out = outcome();
    assert.equal(out.status, "partial");
    assert.deepEqual(
      out.landed.map((u) => u.id),
      ["M01"]
    );
    assert.deepEqual(
      out.not_landed.map((u) => [u.id, u.status, u.why]),
      [
        ["M02", "failed", "CI broke"],
        ["M03", "blocked", "dependency M02 is failed"]
      ]
    );
    assert.deepEqual(out.decisions.high, [
      { id: "D001", decision: "Dropped the glaze" }
    ]);
    assert.equal(out.decisions.low.length, 1);
    assert.deepEqual(
      out.deferred.map((d) => [d.id, d.reason]),
      [[item.id, "later"]]
    );
  });

  test("a graph of an open pull request and a check has the same outcome, with what housekeeping left", () => {
    const pr = "https://github.com/o/r/pull/1";
    setup(
      [
        {
          id: "a",
          kind: "adopt",
          title: "A",
          repo: "o/r",
          repo_dir: "/r",
          depends_on: [],
          pr
        },
        {
          id: "b",
          kind: "check",
          title: "B",
          depends_on: ["a"],
          command: "true"
        }
      ],
      {
        a: {
          status: "merged",
          pr,
          housekeeping: { status: "skipped", reason: "dirty", files: ["x.js"] }
        },
        b: { status: "done" }
      }
    );
    const out = outcome();
    assert.equal(out.status, "merged");
    assert.deepEqual(
      out.landed.map((u) => u.id),
      ["a", "b"]
    );
    assert.deepEqual(out.dirty, [
      { unit: "a", repo_dir: "/r", files: ["x.js"] }
    ]);
    assert.deepEqual(out.housekeeping_issues, []);
  });
});
