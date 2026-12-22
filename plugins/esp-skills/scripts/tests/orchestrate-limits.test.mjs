import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { readEvents } from "../lib/orchestrate/events.mjs";
import {
  holds,
  limitFromTranscript,
  parseLimitMessage
} from "../lib/orchestrate/limits.mjs";
import { scheduleOf } from "../lib/orchestrate/schedule.mjs";
import {
  newUnitEntry,
  readGraph,
  readState,
  writeGraph,
  writeNewState
} from "../lib/orchestrate/state.mjs";
import { waitForEvents } from "../lib/orchestrate/wait.mjs";
import { run } from "../orchestrate.mjs";

const MIN = 60_000;
const T0 = Date.parse("2026-12-20T22:00:00.000Z");
let dir;
let clock;
let io;

const write = (path, data) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, typeof data === "string" ? data : JSON.stringify(data));
};
const iso = (ms) => new Date(ms).toISOString();
const envAt = (ms) => ({ ...process.env, ESP_RUNS_NOW: iso(ms) });
const cli = (args, ms = clock.t) =>
  run([...args, "--run-dir", dir], envAt(ms)).output;

const unit = (id, kind = "ship", settings = {}) => ({
  id,
  kind,
  title: `Unit ${id}`,
  repo: kind === "investigate" ? null : "o/shop",
  repo_dir: "/shop",
  depends_on: [],
  files: [`src/${id}.js`],
  files_missing: [],
  resources: [],
  run_dir: null,
  brief: `Do ${id}`,
  settings: {
    branch: `b/${id}`,
    merge: "auto",
    checks: "required",
    ...settings
  }
});

const child = (id) => ({
  launcher: "background",
  id: `c0ffee${id}`,
  session_id: `c0ffee${id}-0000-4000-8000-000000000000`,
  attempt: 1,
  worktree: join(dir, "wt", id),
  started_at: iso(clock.t - 10 * MIN)
});

/** A run with `units`; `running` lists the units with a live child. */
function setup(units, running = []) {
  writeNewState(dir, {
    state_format: 1,
    workflow: "esp-orchestrate",
    request: "Open the bakery",
    project_dir: dir,
    phase: "run",
    settings: {
      max_parallel: 4,
      merge_policy: "auto",
      max_rounds: 3,
      housekeeping: true,
      wait: { timeout_minutes: 60, interval_seconds: 30 }
    },
    units: Object.fromEntries(
      units.map((u) => [
        u.id,
        running.includes(u.id)
          ? {
              ...newUnitEntry(),
              status: "running",
              started_at: iso(clock.t - 10 * MIN),
              attempts: 1,
              child: child(u.id)
            }
          : newUnitEntry()
      ])
    ),
    waits: {},
    config_snapshot: join(dir, "config.snapshot.json")
  });
  writeGraph(dir, { mode: "auto", units });
}

/** Run a wait on the fake clock; `at` maps seconds to an action. */
function wait({ at = {}, timeoutMinutes = 10, intervals } = {}) {
  const start = clock.t;
  const pending = Object.entries(at)
    .map(([s, fn]) => [start + Number(s) * 1000, fn])
    .sort((a, b) => a[0] - b[0]);
  return waitForEvents(dir, {
    now: () => new Date(clock.t),
    sleep: async (ms) => {
      const target = clock.t + ms;
      while (pending.length && pending[0][0] <= target) {
        const [when, fn] = pending.shift();
        clock.t = Math.max(clock.t, when);
        await fn();
      }
      clock.t = target;
    },
    timeoutMinutes,
    intervals,
    io
  });
}

const schedule = (ms = clock.t) =>
  scheduleOf(readState(dir), readGraph(dir), { at: new Date(ms) });
const startIds = (s) => s.start.map((u) => u.id);
const heldOf = (s, id) => s.held.find((h) => h.id === id);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "limits-"));
  clock = { t: T0 };
  io = {
    sessions: [],
    checks: [],
    limits: {},
    listSessions: () => io.sessions,
    gh: () => ({ state: "OPEN" }),
    transcriptChange: () => 0,
    limitOf: (c) => io.limits[c.id] ?? null,
    runCheck: (check) => {
      io.checks.push(check.command);
      return { ok: io.checkPasses === true, output: "" };
    }
  };
  write(join(dir, "run.json"), {
    id: "r",
    type: "skill",
    status: "running",
    started_at: iso(T0 - 60 * MIN)
  });
  write(join(dir, "config.snapshot.json"), { orchestrate: {} });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("limit messages", () => {
  test("a reset hour in a named zone, the same day", () => {
    const limit = parseLimitMessage(
      "You\u2019ve hit your limit \u00b7 resets 3pm (America/New_York)",
      { at: Date.parse("2026-12-20T15:00:00Z") }
    );
    assert.equal(limit.until, "2026-12-20T20:00:00.000Z");
    assert.equal(limit.zone, "America/New_York");
  });

  test("a reset hour already past that day is the next day, across midnight", () => {
    // 23:40 in Paris: 2am is tomorrow.
    assert.equal(
      parseLimitMessage(
        "Session limit reached \u2219 resets 2am (Europe/Paris)",
        {
          at: Date.parse("2026-12-20T22:40:00Z")
        }
      ).until,
      "2026-12-21T01:00:00.000Z"
    );
    // And across the new year, in the zone given when the message names none.
    assert.equal(
      parseLimitMessage("5-hour limit reached - resets 1:30am", {
        at: Date.parse("2026-12-31T23:00:00Z"),
        timeZone: "UTC"
      }).until,
      "2027-01-01T01:30:00.000Z"
    );
  });

  test("a date, a weekday, a daylight saving change and the epoch form", () => {
    assert.equal(
      parseLimitMessage("Weekly limit reached - resets Jan 2, 9am (UTC)", {
        at: Date.parse("2026-12-30T00:00:00Z")
      }).until,
      "2027-01-02T09:00:00.000Z"
    );
    // 2026-12-20 is a Sunday.
    assert.equal(
      parseLimitMessage("Weekly limit reached - resets Mon 9am (UTC)", {
        at: Date.parse("2026-12-20T12:00:00Z")
      }).until,
      "2026-12-21T09:00:00.000Z"
    );
    assert.equal(
      parseLimitMessage(
        "Claude usage limit reached. Your limit will reset at 3am (America/New_York).",
        { at: Date.parse("2026-03-08T06:30:00Z") }
      ).until,
      "2026-03-08T07:00:00.000Z"
    );
    assert.equal(
      parseLimitMessage("Claude AI usage limit reached|1798765200").until,
      "2027-01-01T01:00:00.000Z"
    );
  });

  test("a limit with no reset time, and a message that is no limit", () => {
    assert.deepEqual(parseLimitMessage("Session limit reached"), {
      until: null,
      zone: null
    });
    assert.equal(parseLimitMessage("All tests pass"), null);
  });
});

describe("transcripts", () => {
  const entry = (type, text, at, extra = {}) =>
    JSON.stringify({
      type,
      timestamp: at,
      message: { role: type, content: [{ type: "text", text }] },
      ...extra
    });
  const transcript = (lines) => {
    const path = join(dir, "t.jsonl");
    write(path, `${lines.join("\n")}\n`);
    return path;
  };

  test("a recorded limit message gives the reset time, across midnight", () => {
    const path = transcript([
      entry("user", "Run the milestone", "2026-12-20T22:00:00Z"),
      entry("assistant", "Working on T2", "2026-12-20T22:10:00Z"),
      entry(
        "assistant",
        "You've hit your limit \u00b7 resets 1am (Europe/Paris)",
        "2026-12-20T23:50:00Z",
        { isApiErrorMessage: true }
      ),
      entry("user", "continue", "2026-12-20T23:55:00Z")
    ]);
    const limit = limitFromTranscript(path, { since: "2026-12-20T21:00:00Z" });
    // 00:50 in Paris on the 21st: 1am is ten minutes later, not a day.
    assert.equal(limit.until, "2026-12-21T00:00:00.000Z");
    assert.equal(limit.at, "2026-12-20T23:50:00.000Z");
  });

  test("a turn after the limit, an older child and a long answer are no limit", () => {
    const limited = entry(
      "assistant",
      "Session limit reached \u2219 resets 3pm (UTC)",
      "2026-12-20T10:00:00Z",
      { isApiErrorMessage: true }
    );
    assert.ok(limitFromTranscript(transcript([limited])));
    const resumed = transcript([
      limited,
      entry("assistant", "Back at work", "2026-12-20T15:05:00Z")
    ]);
    assert.equal(limitFromTranscript(resumed), null);
    const older = transcript([limited]);
    assert.equal(
      limitFromTranscript(older, { since: "2026-12-20T11:00:00Z" }),
      null
    );
    // Whatever the child says, short or long, only Claude Code reports a limit.
    for (const text of [
      `The usage limit reached message is parsed here. ${"x".repeat(400)}`,
      "Added the usage limit handling and its tests. Waiting on CI.",
      "You've hit your limit, resets 3pm (UTC)"
    ])
      assert.equal(
        limitFromTranscript(
          transcript([entry("assistant", text, "2026-12-20T10:00:00Z")])
        ),
        null
      );
    const throttled = transcript([
      entry("assistant", "Rate limit reached", "2026-12-20T10:00:00Z", {
        isApiErrorMessage: true
      })
    ]);
    assert.equal(limitFromTranscript(throttled), null);
    assert.equal(limitFromTranscript(join(dir, "none.jsonl")), null);
  });
});

describe("usage limit", () => {
  test("the wait reports a child cut by a limit, never as gone", async () => {
    setup([unit("A")], ["A"]);
    // The session list no longer has the child.
    io.limits.c0ffeeA = {
      until: "2026-12-21T01:00:00.000Z",
      at: iso(T0 - MIN),
      text: "limit"
    };
    const result = await wait();
    assert.equal(result.status, "events");
    assert.deepEqual(
      result.events.map((e) => e.type),
      ["usage-limit"]
    );
    assert.match(
      result.events[0].text,
      /record --unit A --case usage-limit --until 2026-12-21T01:00:00.000Z/
    );
  });

  test("nothing starts before the reset, then the units resume with no recovery counted", async () => {
    setup([unit("A"), unit("B")], ["A"]);
    const until = iso(T0 + 30 * MIN);
    const recorded = cli([
      "record",
      "--unit",
      "A",
      "--case",
      "usage-limit",
      "--until",
      until
    ]);
    assert.equal(recorded.response.action, "wait");
    assert.equal(recorded.response.until, until);
    assert.equal(recorded.recoveries, 0);

    const before = schedule(T0 + 29 * MIN);
    assert.deepEqual(startIds(before), []);
    assert.equal(heldOf(before, "A").reason, "usage-limit");
    assert.equal(heldOf(before, "B").until, until);

    // The wait sleeps through the limit and wakes on its reset.
    const result = await wait({
      timeoutMinutes: 60,
      intervals: { local: MIN, sessions: MIN }
    });
    assert.equal(result.status, "events");
    assert.equal(result.events[0].type, "limit-reset");
    assert.match(result.events[0].text, /A resume, with no recovery counted/);
    assert.ok(clock.t >= Date.parse(until));
    assert.ok(clock.t < Date.parse(until) + 2 * MIN);

    const after = schedule(clock.t);
    assert.deepEqual(startIds(after), ["A", "B"]);
    assert.equal(after.start[0].resume, true);
    assert.equal(readState(dir).units.A.recoveries, 0);
  });

  test("a limit with no reset holds until limit clear", () => {
    setup([unit("A")], ["A"]);
    cli(["record", "--unit", "A", "--case", "usage-limit"]);
    assert.equal(heldOf(schedule(T0 + 600 * MIN), "A").reason, "usage-limit");
    const cleared = cli(["limit", "clear"]);
    assert.equal(cleared.cleared, true);
    assert.deepEqual(cleared.resume, ["A"]);
    assert.deepEqual(startIds(schedule()), ["A"]);
  });
});

describe("critical stops", () => {
  const units = () => [
    unit("A"),
    unit("B", "investigate"),
    unit("C", "ship", { checks: "none-expected" }),
    unit("D")
  ];

  test("a billing stop names its units, the owner's task and the check", () => {
    setup(units(), ["A"]);
    cli(["record", "--unit", "A", "--case", "critical"]);
    const stop = cli([
      "critical",
      "add",
      "--units",
      "A",
      "--cause",
      "billing",
      "--action",
      "Raise the GitHub Actions spending limit",
      "--check",
      "gh api /user"
    ]);
    assert.equal(stop.id, "CS-1");
    assert.equal(stop.needs, "ci");
    assert.deepEqual(stop.held, ["A", "D"]);
    assert.match(stop.push, /CS-1 \(billing\): A cannot go on/);
    assert.match(stop.push, /The owner must: Raise the GitHub Actions/);
    assert.match(stop.push, /Also held: D/);
    assert.match(stop.push, /checks it with: gh api \/user/);
    assert.deepEqual(cli(["critical", "list"]).stops[0].held, ["A", "D"]);
  });

  test("a billing stop on one unit does not hold a unit that needs no CI", () => {
    setup(units());
    cli([
      "critical",
      "add",
      "--units",
      "A",
      "--cause",
      "billing",
      "--action",
      "Pay the bill"
    ]);
    const s = schedule();
    assert.deepEqual(startIds(s), ["B", "C"]);
    assert.deepEqual(heldOf(s, "A"), {
      id: "A",
      reason: "critical",
      stop: "CS-1",
      cause: "billing"
    });
    assert.equal(heldOf(s, "D").reason, "critical");
  });

  test("a missing secret holds only its units, and needs widens a stop", () => {
    const [a, b, c, d] = units();
    const stop = (needs) => ({ status: "open", units: ["A"], needs });
    assert.deepEqual(
      [a, b, c, d].filter((u) => holds(stop("none"), u)).map((u) => u.id),
      ["A"]
    );
    assert.deepEqual(
      [a, b, c, d].filter((u) => holds(stop("github"), u)).map((u) => u.id),
      ["A", "C", "D"]
    );
    assert.deepEqual(
      [a, b, c, d].filter((u) => holds(stop("all"), u)).map((u) => u.id),
      ["A", "B", "C", "D"]
    );
    setup(units());
    cli([
      "critical",
      "add",
      "--units",
      "C",
      "--cause",
      "secret",
      "--action",
      "Add STRIPE_KEY"
    ]);
    // The investigation comes first: it repairs the run.
    assert.deepEqual(startIds(schedule()), ["B", "A", "D"]);
  });

  test("the wait runs the check until it passes, and clear sends the units again", async () => {
    setup(units(), ["A"]);
    cli(["record", "--unit", "A", "--case", "critical"]);
    cli([
      "critical",
      "add",
      "--units",
      "A",
      "--cause",
      "billing",
      "--action",
      "Pay the bill",
      "--check",
      "gh api /user"
    ]);
    const result = await wait({
      at: { 150: () => (io.checkPasses = true) }
    });
    assert.equal(result.status, "events");
    assert.deepEqual(
      result.events.map((e) => e.type),
      ["critical-cleared"]
    );
    assert.match(result.events[0].text, /critical clear CS-1/);
    // At 0, 60 and 120 seconds it failed; at 180 it passed.
    assert.equal(io.checks.length, 4);

    const cleared = cli(["critical", "clear", "CS-1", "--by", "owner"]);
    assert.deepEqual(cleared.resumed, ["A"]);
    const entry = readState(dir).units.A;
    assert.equal(entry.status, "pending");
    assert.equal(entry.recoveries, 0);
    assert.deepEqual(startIds(schedule()), ["B", "A", "C", "D"]);
    assert.equal(readEvents(dir).length, 1);
  });

  test("a stop needs its units and the owner's task", () => {
    setup(units());
    assert.throws(() => cli(["critical", "add", "--units", "A"]), /--action/);
    assert.throws(
      () => cli(["critical", "add", "--units", "Z", "--action", "Pay"]),
      /Unknown unit: Z/
    );
    assert.throws(
      () =>
        cli([
          "critical",
          "add",
          "--units",
          "A",
          "--action",
          "Pay",
          "--cause",
          "rain"
        ]),
      /--cause/
    );
    assert.throws(() => cli(["critical", "clear", "CS-9"]), /Unknown/);
  });
});
