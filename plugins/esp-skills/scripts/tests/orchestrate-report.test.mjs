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
import { reportOf } from "../lib/orchestrate/report.mjs";
import {
  newUnitEntry,
  readGraph,
  readState,
  writeGraph,
  writeNewState
} from "../lib/orchestrate/state.mjs";
import { run } from "../orchestrate.mjs";

const PR = "https://github.com/o/shop/pull/7";
let dir;

const write = (path, data) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, typeof data === "string" ? data : JSON.stringify(data));
};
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

function setup(units) {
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
      units.map((u) => [u.id, { ...newUnitEntry(), status: "running" }])
    ),
    waits: {},
    stop: null,
    config_snapshot: join(dir, "config.snapshot.json")
  });
  writeGraph(dir, { units });
}
const report = (...args) => run(["report", "--run-dir", dir, ...args]).output;
const file = (id) =>
  JSON.parse(readFileSync(join(dir, "reports", `${id}.json`), "utf8"));
const brief = (id, attempt) =>
  write(
    join(dir, "briefs", `${id}.md`),
    `# Brief: ${id}\n\nKind ship, attempt ${attempt}. Work.\n`
  );
const ship = (id, data) => write(join(dir, "units", id, "ship.json"), data);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "report-"));
  write(join(dir, "run.json"), { id: "r", type: "skill", status: "running" });
  write(join(dir, "config.snapshot.json"), { orchestrate: {} });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("report", () => {
  test("writes the report of a child with its pull request", () => {
    setup([unit("01")]);
    brief("01", 1);
    const out = report(
      "--unit",
      "01",
      "--attempt",
      "1",
      "--status",
      "merged",
      "--summary",
      "All done",
      "--pr",
      PR
    );
    assert.equal(out.recorded, true);
    const r = file("01");
    assert.deepEqual(
      [r.unit, r.attempt, r.status, r.summary, r.pr],
      ["01", 1, "merged", "All done", PR]
    );
  });

  test("refuses a report of an older attempt, and keeps the newer one", () => {
    setup([unit("01")]);
    brief("01", 2);
    assert.throws(
      () =>
        report(
          "--unit",
          "01",
          "--attempt",
          "1",
          "--status",
          "failed",
          "--summary",
          "old"
        ),
      /attempt 1 .*attempt 2 is the current/
    );
    report(
      "--unit",
      "01",
      "--attempt",
      "2",
      "--status",
      "paused",
      "--summary",
      "new"
    );
    assert.throws(
      () =>
        report(
          "--unit",
          "01",
          "--attempt",
          "1",
          "--status",
          "done",
          "--summary",
          "late"
        ),
      /Refused/
    );
    assert.equal(file("01").status, "paused");
  });

  test("rejects a status the kind does not report, and a bad pull request", () => {
    setup([unit("01"), unit("02", "investigate")]);
    assert.throws(
      () => report("--unit", "02", "--status", "merged", "--summary", "x"),
      /investigate unit reports/
    );
    assert.throws(
      () =>
        report(
          "--unit",
          "01",
          "--status",
          "done",
          "--summary",
          "x",
          "--pr",
          "nope"
        ),
      /Not a pull request/
    );
    assert.throws(
      () => report("--unit", "01", "--status", "done"),
      /--summary/
    );
  });

  test("an investigation reports the path of an existing result.md", () => {
    setup([unit("02", "investigate")]);
    assert.throws(
      () => report("--unit", "02", "--status", "done", "--summary", "found"),
      /--result/
    );
    const result = join(dir, "units", "02", "result.md");
    assert.throws(
      () =>
        report(
          "--unit",
          "02",
          "--status",
          "done",
          "--summary",
          "found",
          "--result",
          result
        ),
      /does not exist/
    );
    write(result, "# Answer");
    report(
      "--unit",
      "02",
      "--status",
      "done",
      "--summary",
      "found",
      "--result",
      result
    );
    assert.equal(file("02").result, result);
  });
});

describe("ship.json as the report", () => {
  const ended = {
    phases: ["build", "merge"],
    phase_status: { build: "done", merge: "done" },
    pr: PR
  };

  test("a ship run that ended gives the status without a report", () => {
    setup([unit("01")]);
    ship("01", ended);
    const found = reportOf(dir, readGraph(dir).units[0], readState(dir));
    assert.equal(found.status, "merged");
    assert.equal(found.pr, PR);
    assert.equal(found.source, "ship.json");
  });

  test("a halted or stopped run gives its status and reason", () => {
    setup([unit("01"), unit("02")]);
    ship("01", {
      phases: ["build"],
      phase_status: { build: "running" },
      halt: { key: "budget", reason: "Out of time", at: "2026-01-01T00:00:00Z" }
    });
    ship("02", {
      phases: ["build"],
      phase_status: {},
      stop: {
        status: "awaiting-human",
        reason: "Which API?",
        at: "2026-01-01T00:00:00Z"
      }
    });
    const [a, b] = readGraph(dir).units.map((u) =>
      reportOf(dir, u, readState(dir))
    );
    assert.deepEqual([a.status, a.summary], ["halted", "Out of time"]);
    assert.deepEqual([b.status, b.summary], ["awaiting-human", "Which API?"]);
  });

  test("a run still going gives nothing, and the file wins over ship.json", () => {
    setup([unit("01")]);
    ship("01", { phases: ["build", "merge"], phase_status: { build: "done" } });
    const u = readGraph(dir).units[0];
    assert.equal(reportOf(dir, u, readState(dir)), null);
    assert.throws(() => report("--unit", "01"), /has not ended/);
    ship("01", ended);
    report("--unit", "01", "--status", "failed", "--summary", "mine");
    assert.equal(reportOf(dir, u, readState(dir)).status, "failed");
  });

  test("report with no status writes it from ship.json", () => {
    setup([unit("01")]);
    ship("01", ended);
    report("--unit", "01");
    const r = file("01");
    assert.deepEqual([r.status, r.source, r.pr], ["merged", "ship.json", PR]);
  });
});
