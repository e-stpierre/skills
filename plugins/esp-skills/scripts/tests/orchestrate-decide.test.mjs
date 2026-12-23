import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
  actionFor,
  IMPORTANT_KINDS,
  NEVER_DEFAULT
} from "../lib/orchestrate/decide.mjs";
import { readQueue } from "../lib/orchestrate/queue.mjs";
import { writeGraph, writeNewState } from "../lib/orchestrate/state.mjs";
import { checkDecision } from "../lib/run-files.mjs";
import { run } from "../orchestrate.mjs";

const AT = "2026-03-02T08:00:00.000Z";

let dir;

/** A run at an autonomy level, with units in the given statuses. */
function setup({ statuses = {}, settings = {}, ...orchestrate } = {}) {
  const snapshot = join(dir, "config.snapshot.json");
  writeFileSync(snapshot, JSON.stringify({ orchestrate }));
  const ids = ["01", "02", "03", "04"];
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
      wait: { timeout_minutes: 60, interval_seconds: 30 },
      ...settings
    },
    units: Object.fromEntries(
      ids.map((id) => [id, { status: statuses[id] ?? "pending" }])
    ),
    waits: {},
    config_snapshot: snapshot
  });
  writeGraph(dir, {
    units: ids.map((id) => ({ id, kind: id === "04" ? "gate" : "ship" }))
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "esp-decide-"));
  writeFileSync(
    join(dir, "run.json"),
    JSON.stringify({
      id: "bakery",
      type: "skill",
      status: "running",
      started_at: AT
    })
  );
  setup();
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const orchestrate = (...args) =>
  run([...args, "--run-dir", dir], { ESP_RUNS_NOW: AT }).output;
const raise = (extra = [], unit = "01") =>
  orchestrate(
    ...["queue", "add", "--unit", unit, "--kind", "question"],
    ...["--title", "Keep rye?", "--choice", "Keep it", "--choice", "Drop it"],
    ...["--recommended", "a", ...extra]
  ).item;
const decide = (importance, ...extra) =>
  orchestrate("decide", "--item", "AO-1", "--importance", importance, ...extra);
const answer = (...args) => orchestrate("answer", "--item", "AO-1", ...args);
const log = () =>
  readFileSync(join(dir, "decisions.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

describe("decide", () => {
  const rows = [
    ["ask-all", "routine", "ask-and-wait"],
    ...IMPORTANT_KINDS.map((kind) => ["ask-all", kind, "ask-and-wait"]),
    ["ask-important", "routine", "apply"],
    // The last attempt of a repeated failure is over: no default is left.
    ...IMPORTANT_KINDS.map((kind) => [
      "ask-important",
      kind,
      kind === "repeated-failure" ? "ask-and-wait" : "ask-and-apply"
    ]),
    ["full-auto", "routine", "apply"],
    ...IMPORTANT_KINDS.map((kind) => ["full-auto", kind, "apply"]),
    ...["ask-all", "ask-important", "full-auto"].flatMap((level) =>
      NEVER_DEFAULT.map((kind) => [level, kind, "ask-and-wait"])
    )
  ];
  const effects = {
    apply: { status: "resolved", applied: "b" },
    "ask-and-apply": { status: "waiting", applied: "b" },
    "ask-and-wait": { status: "waiting", applied: null }
  };
  const HIGH = ["irreversible", ...NEVER_DEFAULT];

  test("the kinds and the cases are those of the design", () => {
    assert.deepEqual(IMPORTANT_KINDS, [
      "scope",
      "product",
      "irreversible",
      "repeated-failure"
    ]);
    assert.deepEqual(NEVER_DEFAULT, [
      "owner-gate",
      "critical-security",
      "force-push",
      "branch-rule",
      "owner-only"
    ]);
  });

  for (const [autonomy, importance, expected] of rows)
    test(`${autonomy}, ${importance}: ${expected}`, () => {
      setup({ autonomy });
      raise();
      const { action, item } = decide(importance, "--default", "b");
      assert.equal(action, expected);
      assert.equal(item.status, effects[expected].status);
      assert.equal(item.default_applied, effects[expected].applied);
      assert.equal(
        item.answer?.by ?? null,
        expected === "apply" ? "orchestrator" : null
      );
      assert.deepEqual(readQueue(dir), [item]);
      const entries = log();
      assert.equal(entries.length, 1);
      assert.deepEqual(checkDecision(entries[0]), []);
      assert.equal(entries[0].source, "agent");
      assert.deepEqual(entries[0].refs, ["AO-1", "01"]);
      assert.equal(entries[0].risk === "high", HIGH.includes(importance));
    });

  test("a kind left out of ask_on is applied without asking", () => {
    const pick = (importance) =>
      actionFor({ autonomy: "ask-important", askOn: ["scope"], importance });
    assert.equal(pick("scope"), "ask-and-apply");
    assert.equal(pick("irreversible"), "apply");
    assert.equal(pick("force-push"), "ask-and-wait");
    setup({ ask_on: ["scope"] });
    raise();
    assert.equal(decide("product").action, "apply");
  });

  test("the level of the run wins over the configuration", () => {
    setup({ autonomy: "ask-all", settings: { autonomy: "full-auto" } });
    raise();
    assert.equal(decide("scope").action, "apply");
  });

  test("an item of a gate unit always waits for the owner", () => {
    setup({ autonomy: "full-auto" });
    raise([], "04");
    const { action, item } = decide("routine");
    assert.equal(action, "ask-and-wait");
    assert.equal(item.decided.importance, "owner-gate");
  });

  test("without --default, the recommended option is applied", () => {
    raise();
    assert.equal(decide("scope").default, "a");
  });

  test("ask-orchestrator.md shows how to answer a waiting item", () => {
    raise();
    decide("scope");
    const text = readFileSync(join(dir, "ask-orchestrator.md"), "utf8");
    assert.match(text, /## Waiting for the Owner \(1\)\n\n### AO-1/);
    assert.match(text, /\*\*Answer with\*\*: AO-1: a, b/);
  });

  test("a waiting item cannot be made less important", () => {
    raise();
    decide("owner-only");
    for (const importance of ["scope", "routine"])
      assert.throws(() => decide(importance), /waits for the owner as owner-/);
    assert.equal(readQueue(dir)[0].status, "waiting");
    assert.equal(log().length, 1);
  });

  test("an item without options can only wait", () => {
    orchestrate(
      ...["queue", "add", "--unit", "01", "--kind", "failure"],
      ...["--title", "The card reader needs a login"]
    );
    assert.throws(() => decide("routine"), /has no options/);
    assert.equal(decide("owner-only").action, "ask-and-wait");
  });

  test("a bad call is refused and logs nothing", () => {
    raise();
    assert.throws(
      () => decide("huge"),
      (err) => err.exitCode === 2 && /must be one of routine/.test(err.message)
    );
    assert.throws(() => decide("scope", "--default", "c"), /one of a, b/);
    assert.throws(
      () => orchestrate("decide", "--item", "1", "--importance", "scope"),
      /--item expects an item ID/
    );
    assert.throws(() => log(), /ENOENT/);
    decide("routine");
    assert.throws(() => decide("scope"), /already resolved/);
  });
});

describe("answer", () => {
  const rows = [
    ["pending", "note"],
    ["blocked", "note"],
    ["awaiting-human", "note"],
    ["failed", "note"],
    ["running", "message"],
    ["merged", "correction"],
    ["done", "correction"]
  ];
  for (const [status, where] of rows)
    test(`another option than the default, ${status} unit: ${where}`, () => {
      setup({ statuses: { "01": status } });
      raise();
      decide("scope");
      const out = answer("--option", "b");
      assert.equal(out.where, where);
      assert.deepEqual(out.units, [{ unit: "01", status, where }]);
      assert.equal(out.item.status, "resolved");
      assert.equal(out.item.answer.by, "owner");
      assert.equal(out.item.answer.at, AT);
    });

  test("the default as answer changes nothing", () => {
    setup({ statuses: { "01": "merged" } });
    raise();
    decide("scope");
    const { where, units } = answer("--option", "a");
    assert.equal(where, "none");
    assert.deepEqual(units, []);
  });

  test("the default with a condition is delivered", () => {
    setup({ statuses: { "01": "merged" } });
    raise();
    decide("scope");
    const out = answer("--option", "a", "--answer", "Only on Sundays");
    assert.equal(out.where, "correction");
  });

  test("with nothing applied, any answer is delivered", () => {
    setup({ autonomy: "ask-all", statuses: { "01": "running" } });
    raise();
    decide("scope");
    assert.equal(answer("--option", "a").where, "message");
  });

  test("each unit the item touches gets its own place", () => {
    setup({ statuses: { "01": "merged", "02": "running" } });
    raise(["--blocks", "02,03"]);
    decide("scope");
    const { where, units } = answer("--option", "b");
    assert.equal(where, "correction");
    assert.deepEqual(
      units.map((u) => [u.unit, u.where]),
      [
        ["01", "correction"],
        ["02", "message"],
        ["03", "note"]
      ]
    );
  });

  test("an item of the orchestrator alone gives a note", () => {
    raise([], "orchestrator");
    decide("scope");
    assert.equal(answer("--option", "b").where, "note");
  });

  test("the owner can overrule what was applied without asking", () => {
    setup({ autonomy: "full-auto", statuses: { "01": "merged" } });
    raise();
    decide("scope");
    const { where, item } = answer("--option", "b");
    assert.equal(where, "correction");
    assert.equal(item.answer.option, "b");
    assert.equal(item.earlier_answers[0].by, "orchestrator");
  });

  test("the same answer again returns the same place", () => {
    setup({ statuses: { "01": "merged" } });
    raise();
    decide("scope");
    const first = answer("--option", "b");
    const again = answer("--option", "b");
    assert.equal(again.where, "correction");
    assert.deepEqual(again.item.answer, first.item.answer);
    assert.deepEqual(again.item.earlier_answers, []);
  });

  test("after an item opens again, its last answer is what is in place", () => {
    setup({ statuses: { "01": "merged" } });
    raise();
    decide("scope");
    answer("--option", "b");
    raise();
    assert.equal(answer("--option", "b").where, "none");
    raise();
    assert.equal(answer("--option", "a").where, "correction");
  });

  test("each call is logged, with a high risk when irreversible", () => {
    raise();
    decide("irreversible");
    answer("--option", "b");
    const entries = log();
    assert.deepEqual(
      entries.map((e) => [e.id, e.source, e.risk]),
      [
        ["D001", "agent", "high"],
        ["D002", "operator", "high"]
      ]
    );
    for (const entry of entries) assert.deepEqual(checkDecision(entry), []);
    assert.match(entries[1].decision, /the owner answered b \(Drop it\)/);
    const { max_risk } = JSON.parse(readFileSync(join(dir, "run.json")));
    assert.equal(max_risk, "high");
  });

  test("a bad answer is refused and logs nothing", () => {
    raise();
    assert.throws(() => answer(), /needs --option <letter> or --answer/);
    assert.throws(() => answer("--option", "c"), /one of a, b/);
    assert.throws(() => log(), /ENOENT/);
    assert.equal(readQueue(dir)[0].status, "open");
  });
});
