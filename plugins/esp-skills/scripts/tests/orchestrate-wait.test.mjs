import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
  markDone,
  readEvents,
  saveEvents,
  unhandledOf
} from "../lib/orchestrate/events.mjs";
import {
  newUnitEntry,
  updateState,
  writeGraph,
  writeNewState
} from "../lib/orchestrate/state.mjs";
import {
  claimWait,
  FAILING_AFTER,
  waitForEvents
} from "../lib/orchestrate/wait.mjs";
import { run } from "../orchestrate.mjs";

const PR = "https://github.com/o/shop/pull/7";
const MIN = 60_000;
let dir;
let clock;
let io;

const write = (path, data) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, typeof data === "string" ? data : JSON.stringify(data));
};
const iso = (ms) => new Date(ms).toISOString();

const unit = (id, kind = "ship") => ({
  id,
  kind,
  title: `Unit ${id}`,
  repo: "o/shop",
  repo_dir: "/shop",
  depends_on: [],
  files: [],
  files_missing: [],
  resources: [],
  run_dir: null,
  brief: `Do ${id}`,
  settings: { branch: `b/${id}`, merge: "auto" }
});

/**
 * The background child of a running unit, started `ago` ms before the clock,
 * and working in the session list.
 */
function child(id, ago = MIN) {
  io.sessions.push({ id: `c0ffee${id}`, state: "working" });
  return {
    launcher: "background",
    id: `c0ffee${id}`,
    session_id: `c0ffee${id}-0000-4000-8000-000000000000`,
    attempt: 1,
    worktree: join(dir, "wt", id),
    started_at: iso(clock.t - ago)
  };
}

function setup(units, entries = {}) {
  writeNewState(dir, {
    state_format: 1,
    workflow: "esp-orchestrate",
    request: "Open the bakery",
    phase: "run",
    interactive: "off",
    approved: true,
    settings: {
      unit_mode: "auto",
      max_parallel: 3,
      merge_policy: "auto",
      max_rounds: 3,
      housekeeping: true,
      write_back: true,
      wait: { timeout_minutes: 60, interval_seconds: 30 }
    },
    units: Object.fromEntries(
      units.map((u) => [
        u.id,
        {
          ...newUnitEntry(),
          status: "running",
          started_at: iso(clock.t - 2 * MIN),
          ...entries[u.id]
        }
      ])
    ),
    waits: {},
    stop: null,
    config_snapshot: join(dir, "config.snapshot.json")
  });
  writeGraph(dir, { units });
}

const report = (id, summary = "All done", attempt = "1") =>
  run([
    "report",
    "--run-dir",
    dir,
    "--unit",
    id,
    "--attempt",
    attempt,
    "--status",
    "merged",
    "--summary",
    summary,
    "--pr",
    PR
  ]);
const queueAdd = (id, title) =>
  run([
    "queue",
    "add",
    "--run-dir",
    dir,
    "--unit",
    id,
    "--kind",
    "bug",
    "--title",
    title
  ]);

/**
 * Run a wait on the fake clock. `at` maps seconds after the start to an
 * action run when the clock reaches it; `sleeps` records each sleep.
 */
function wait({ at = {}, timeoutMinutes = 10, ...opts } = {}) {
  const start = clock.t;
  const pending = Object.entries(at)
    .map(([s, fn]) => [start + Number(s) * 1000, fn])
    .sort((a, b) => a[0] - b[0]);
  const sleeps = [];
  const promise = waitForEvents(dir, {
    now: () => new Date(clock.t),
    sleep: async (ms) => {
      sleeps.push(ms);
      const target = clock.t + ms;
      while (pending.length && pending[0][0] <= target) {
        const [when, fn] = pending.shift();
        clock.t = Math.max(clock.t, when);
        await fn();
      }
      clock.t = target;
    },
    timeoutMinutes,
    io,
    ...opts
  });
  return { promise, sleeps };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wait-"));
  clock = { t: Date.now() };
  io = {
    sessions: [],
    ghCalls: [],
    pulls: {},
    listSessions: () => io.sessions,
    gh: (args) => {
      io.ghCalls.push(args);
      return io.pulls[args[2]] ?? { state: "OPEN" };
    },
    transcriptChange: () => 0
  };
  write(join(dir, "run.json"), { id: "r", type: "skill", status: "running" });
  write(join(dir, "config.snapshot.json"), { orchestrate: {} });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("events", () => {
  test("a fact is saved once, and stays unhandled until events done", () => {
    setup([unit("01")]);
    const draft = { key: "k1", type: "report", unit: "01", text: "merged" };
    assert.equal(saveEvents(dir, [draft]).length, 1);
    assert.equal(saveEvents(dir, [draft, { ...draft, key: "k2" }]).length, 1);
    assert.deepEqual(
      unhandledOf(dir).map((e) => e.id),
      ["EV-1", "EV-2"]
    );
    assert.deepEqual(markDone(dir, ["EV-1"]).done, ["EV-1"]);
    assert.deepEqual(
      unhandledOf(dir).map((e) => e.id),
      ["EV-2"]
    );
    // A handled fact is not saved again either.
    assert.equal(saveEvents(dir, [draft]).length, 0);
  });

  test("events list and events done through the command line", () => {
    setup([unit("01")]);
    saveEvents(dir, [
      { key: "a", type: "queue", unit: "01", text: "AO-1 bug" },
      { key: "b", type: "quiet", unit: "01", text: "quiet" }
    ]);
    assert.equal(run(["events", "list", "--run-dir", dir]).output.count, 2);
    const out = run(["events", "done", "EV-1,EV-2", "--run-dir", dir]).output;
    assert.deepEqual([out.done, out.left], [["EV-1", "EV-2"], 0]);
    assert.throws(
      () => run(["events", "done", "EV-9", "--run-dir", dir]),
      /Unknown event: EV-9/
    );
    assert.throws(
      () => run(["events", "done", "AO-1", "--run-dir", dir]),
      /Not an event ID/
    );
    assert.throws(() => run(["events", "--run-dir", dir]), /events needs/);
  });
});

describe("wait", () => {
  test("a report wakes the wait; the event is saved before it is printed", async () => {
    setup([unit("01")], { "01": { child: child("01") } });
    const { promise } = wait({ at: { 12: () => report("01", "Shipped") } });
    const result = await promise;
    assert.equal(result.status, "events");
    assert.equal(result.events.length, 1);
    assert.match(
      result.text,
      /^1 event\(s\) to handle:\nEV-1 report 01: merged/
    );
    assert.match(result.text, /Once handled: events done EV-1$/);
    const [saved] = readEvents(dir);
    assert.deepEqual([saved.type, saved.handled], ["report", false]);
  });

  test("an event written between two waits is returned at once by the second", async () => {
    setup([unit("01"), unit("02")], { "01": { child: child("01") } });
    const first = await wait({ at: { 5: () => report("01") } }).promise;
    assert.equal(first.events[0].id, "EV-1");
    run(["events", "done", "EV-1", "--run-dir", dir]);
    queueAdd("02", "The oven runs cold");
    const second = wait();
    const result = await second.promise;
    assert.deepEqual(second.sleeps, []);
    assert.deepEqual(
      result.events.map((e) => [e.id, e.type, e.unit]),
      [["EV-2", "queue", "02"]]
    );
  });

  test("killing the wait and starting it again loses nothing", async () => {
    setup([unit("01")], { "01": { child: child("01") } });
    const killed = wait({
      at: {
        5: () => report("01"),
        8: () => {
          throw new Error("killed");
        }
      }
    });
    await assert.rejects(killed.promise, /killed/);
    assert.equal(unhandledOf(dir).length, 1);
    const again = wait();
    const result = await again.promise;
    assert.deepEqual(again.sleeps, []);
    assert.deepEqual(
      result.events.map((e) => e.type),
      ["report"]
    );
    // Still unhandled until events done: a third wait returns it too.
    assert.equal((await wait().promise).events.length, 1);
    markDone(dir, ["EV-1"]);
    const quiet = await wait({ timeoutMinutes: 1 }).promise;
    assert.equal(quiet.status, "heartbeat");
  });

  test("events less than 10 seconds apart come out together", async () => {
    setup([unit("01"), unit("02")], { "01": { child: child("01") } });
    const together = await wait({
      at: { 5: () => report("01"), 12: () => queueAdd("02", "Flour is late") }
    }).promise;
    assert.deepEqual(
      together.events.map((e) => e.type),
      ["report", "queue"]
    );
  });

  test("an event 10 seconds or more after the last one waits for the next wait", async () => {
    setup([unit("01"), unit("02")], { "01": { child: child("01") } });
    const apart = await wait({
      at: { 5: () => report("01"), 40: () => queueAdd("02", "Sugar is late") }
    }).promise;
    assert.deepEqual(
      apart.events.map((e) => e.type),
      ["report"]
    );
    assert.equal(readEvents(dir).length, 1);
  });

  test("reads local files every 5 s, sessions every 30 s, GitHub every 60 s", async () => {
    setup([unit("01")]);
    const calls = { local: 0, sessions: 0, github: 0 };
    const sources = Object.fromEntries(
      Object.keys(calls).map((name) => [
        name,
        () => {
          calls[name] += 1;
          return { drafts: [] };
        }
      ])
    );
    const result = await wait({ sources, timeoutMinutes: 2 }).promise;
    assert.equal(result.status, "heartbeat");
    // From 0 to 120 seconds, both ends read.
    assert.deepEqual(calls, { local: 25, sessions: 5, github: 3 });
  });

  test("GitHub is read only for the units that wait on it", async () => {
    setup([unit("01"), unit("02")], {
      "01": { child: child("01") },
      "02": { status: "pending" }
    });
    await wait({ timeoutMinutes: 3 }).promise;
    assert.deepEqual(io.ghCalls, []);

    setup([unit("01"), unit("02")], {
      "01": { child: child("01") },
      "02": { status: "awaiting-human", pr: PR }
    });
    const result = await wait({
      at: { 90: () => (io.pulls[PR] = { state: "MERGED" }) }
    }).promise;
    assert.ok(io.ghCalls.every((args) => args[2] === PR));
    assert.equal(io.ghCalls.length, 3);
    assert.deepEqual(
      result.events.map((e) => [e.type, e.unit]),
      [["pr-merged", "02"]]
    );
  });

  test("the heartbeat is one line after --timeout-minutes", async () => {
    setup([unit("01")]);
    const result = await wait({ timeoutMinutes: 3 }).promise;
    assert.equal(result.status, "heartbeat");
    assert.doesNotMatch(result.text, /\n/);
    assert.match(result.text, /no event in 3 minutes/);
  });

  test("a new wait replaces the previous one, which prints nothing", async () => {
    setup([unit("01")], { "01": { child: child("01") } });
    const old = wait({
      token: "old",
      at: {
        20: () => {
          claimWait(dir, {
            token: "new",
            at: clock.t,
            deadline: clock.t + MIN
          });
          report("01");
        }
      }
    });
    const result = await old.promise;
    assert.equal(result.status, "replaced");
    assert.deepEqual(result.events, []);
    // The event is left for the wait that owns the run.
    assert.equal(readEvents(dir).length, 0);
    const owner = await wait({ token: "new" }).promise;
    assert.deepEqual(
      owner.events.map((e) => e.type),
      ["report"]
    );
  });

  test("a failed check never ends the wait, five in a row are an event", async () => {
    setup([unit("01")], { "01": { child: child("01") } });
    let fails = 2;
    const flaky = await wait({
      io: {
        ...io,
        listSessions: () => {
          if (fails-- > 0) throw new Error("claude agents timed out");
          return [{ id: "c0ffee01", state: "done" }];
        }
      }
    }).promise;
    assert.deepEqual(
      flaky.events.map((e) => e.type),
      ["child-gone"]
    );
    markDone(dir, ["EV-1"]);

    let reads = 0;
    const broken = await wait({
      timeoutMinutes: 60,
      sources: {
        local: () => {
          reads += 1;
          throw new Error("queue.jsonl: invalid JSON");
        }
      }
    }).promise;
    // The fifth failure is the event; the batch reads once more before it ends.
    assert.ok(reads >= FAILING_AFTER, `${reads} reads`);
    assert.deepEqual(
      broken.events.map((e) => e.type),
      ["check-failing"]
    );
    assert.match(
      broken.events[0].text,
      /local sources failed 5 times.*invalid JSON/
    );
  });

  test("a child gone without a report, or on a permission prompt", async () => {
    setup([unit("01"), unit("02"), unit("03")], {
      "01": { child: child("01") },
      "02": { child: child("02") },
      "03": { child: child("03") }
    });
    report("03");
    // 03 reported and is gone too: its report event, not a gone one.
    io.sessions = [
      { id: "c0ffee01", state: "done" },
      { id: "c0ffee02", state: "working", status: "waiting for permission" }
    ];
    const result = await wait().promise;
    assert.deepEqual(
      result.events.map((e) => [e.type, e.unit]),
      [
        ["report", "03"],
        ["child-gone", "01"],
        ["permission", "02"]
      ]
    );
    markDone(
      dir,
      result.events.map((e) => e.id)
    );

    // Still on the same prompt: no new event. A new prompt later: one.
    io.sessions = [
      { id: "c0ffee02", state: "working", status: "waiting for permission" }
    ];
    const steady = await wait({
      timeoutMinutes: 2,
      sources: { local: () => ({ drafts: [] }) }
    }).promise;
    assert.equal(steady.status, "heartbeat");
    const again = await wait({
      sources: { local: () => ({ drafts: [] }) },
      at: {
        30: () =>
          (io.sessions = [
            { id: "c0ffee02", state: "working", status: "busy" }
          ]),
        65: () =>
          (io.sessions = [
            { id: "c0ffee02", state: "working", status: "needs permission" }
          ])
      }
    }).promise;
    assert.deepEqual(
      again.events.map((e) => e.type),
      ["permission"]
    );
  });

  test("a retried ship child that ends without reporting is seen through its ship.json", async () => {
    const second = { ...child("01"), attempt: 2 };
    setup([unit("01")], { "01": { attempts: 2, child: second } });
    // The report of attempt 1 is still there.
    write(join(dir, "reports", "01.json"), {
      unit: "01",
      attempt: 1,
      status: "failed",
      summary: "Attempt 1 failed",
      at: iso(clock.t - 60 * MIN)
    });
    write(join(dir, "units", "01", "ship.json"), {
      phases: ["build", "merge"],
      phase_status: { build: "done", merge: "done" },
      pr: PR
    });
    io.sessions = [];
    const result = await wait().promise;
    assert.deepEqual(
      result.events.map((e) => [e.type, e.unit]),
      [["report", "01"]]
    );
    assert.match(result.events[0].text, /^merged.*\[from ship\.json\]/);
  });

  test("a Desktop worker on a permission prompt, or gone, is found by its session ID", async () => {
    const worker = (id, n) => ({
      launcher: "desktop",
      worker: `W${n}`,
      session_id: `S${n}`,
      attempt: 2,
      worktree: join(dir, "wt", id),
      started_at: iso(clock.t - MIN)
    });
    setup([unit("01"), unit("02")], {
      "01": { child: worker("01", 1) },
      "02": { child: worker("02", 2) }
    });
    io.sessions = [
      { id: "d1", sessionId: "S1", status: "waiting for permission" }
    ];
    const result = await wait().promise;
    assert.deepEqual(
      result.events.map((e) => [e.type, e.unit]),
      [
        ["permission", "01"],
        ["child-gone", "02"]
      ]
    );
    assert.match(result.events[0].text, /The child of worker W1 waits/);
    assert.match(result.events[1].text, /The child of worker W2 \(attempt 2\)/);
    assert.doesNotMatch(
      result.events.map((e) => e.text).join("\n"),
      /undefined/
    );
  });

  test("a child is quiet when neither its transcript nor its run directory changed", async () => {
    setup([unit("01")], { "01": { child: child("01", 50 * MIN) } });
    const shipDir = join(dir, "units", "01");
    write(join(shipDir, "ship.json"), { phases: ["build"], phase_status: {} });
    const old = (clock.t - 50 * MIN) / 1000;
    utimesSync(join(shipDir, "ship.json"), old, old);
    utimesSync(shipDir, old, old);

    io.sessions = [{ id: "c0ffee01", state: "working" }];
    io.transcriptChange = () => clock.t - 10 * MIN;
    assert.equal(
      (await wait({ timeoutMinutes: 2, quietMinutes: 45 }).promise).status,
      "heartbeat"
    );

    io.transcriptChange = () => clock.t - 46 * MIN;
    const quiet = await wait({ quietMinutes: 45 }).promise;
    assert.deepEqual(
      quiet.events.map((e) => e.type),
      ["quiet"]
    );
    assert.match(quiet.events[0].text, /changed nothing for 46 minutes/);
    markDone(dir, ["EV-1"]);

    // A change in the run directory wakes it up again.
    writeFileSync(join(shipDir, "state.json"), "{}");
    const busy = await wait({ timeoutMinutes: 2, quietMinutes: 45 }).promise;
    assert.equal(busy.status, "heartbeat");
  });

  test("an ended check wait and a usage limit that reset", async () => {
    setup([unit("01"), unit("c1", "check")], { c1: { status: "waiting" } });
    const stateFile = join(dir, "waits", "c1.json");
    write(stateFile, { status: "waiting", ended_at: null });
    updateState(dir, (s) => {
      s.waits.c1 = {
        kind: "command",
        status: "started",
        state_file: stateFile
      };
      s.usage_limit = { until: iso(clock.t + 25_000) };
    });
    const result = await wait({
      at: {
        20: () => write(stateFile, { status: "done", ended_at: iso(clock.t) })
      }
    }).promise;
    assert.deepEqual(
      result.events.map((e) => [e.type, e.unit]),
      [
        ["wait-done", "c1"],
        ["limit-reset", null]
      ]
    );
    assert.match(result.events[0].text, /wait record c1/);
  });

  test("the output of any event stays under 1,500 characters", async () => {
    setup([unit("01"), unit("02")], { "01": { child: child("01") } });
    report("01", "x".repeat(5000));
    queueAdd("02", "y".repeat(190));
    const result = await wait().promise;
    assert.equal(result.events.length, 2);
    for (const line of result.text.split("\n"))
      assert.ok(line.length < 1500, `${line.length} characters`);
    for (const e of readEvents(dir)) assert.ok(e.text.length <= 400);
    assert.ok(result.text.length < 1500);
  });
});

describe("wait command", () => {
  test("bare wait returns the unhandled events; wait start stays the unit wait", async () => {
    setup([unit("01")]);
    saveEvents(dir, [
      { key: "a", type: "queue", unit: "01", text: "AO-1 bug: flour" }
    ]);
    const out = run(["wait", "--run-dir", dir, "--timeout-minutes", "1"]);
    const text = await out.output;
    assert.match(text, /EV-1 queue 01: AO-1 bug: flour/);
    await assert.rejects(
      run(["wait", "--run-dir", dir, "--timeout-minutes", "200"]).output,
      /at most 119/
    );
    assert.throws(
      () => run(["wait", "poll", "c", "--run-dir", dir]),
      /wait needs a command/
    );
    const watch = JSON.parse(
      readFileSync(join(dir, "event-wait.json"), "utf8")
    );
    assert.ok(watch.ended_at);
  });
});
