import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  QUEUE_KINDS,
  readQueue,
  updateItem
} from "../lib/orchestrate/queue.mjs";
import { writeGraph, writeNewState } from "../lib/orchestrate/state.mjs";
import { run } from "../orchestrate.mjs";

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "orchestrate.mjs"
);
const T1 = "2026-03-02T08:00:00.000Z";
const T2 = "2026-03-02T09:00:00.000Z";
const T3 = "2026-03-02T10:00:00.000Z";

let dir;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "esp-queue-"));
  writeFileSync(join(dir, "run.json"), "{}");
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
    units: {},
    waits: {},
    stop: null
  });
  writeGraph(dir, {
    units: ["01", "02", "03"].map((id) => ({ id, kind: "ship" }))
  });
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const queue = (args, at = T1) =>
  run(["queue", ...args, "--run-dir", dir], { ESP_RUNS_NOW: at }).output;
const add = (title, extra = [], at = T1) =>
  queue(
    ["add", "--unit", "01", "--kind", "bug", "--title", title, ...extra],
    at
  );
const ask = () => readFileSync(join(dir, "ask-orchestrator.md"), "utf8");
const CHOICES = ["--choice", "Keep rye", "--choice", "Drop rye"];
const usage = (pattern) => (err) => {
  assert.equal(err.exitCode, 2);
  assert.match(err.message, pattern);
  return true;
};

describe("queue add", () => {
  test("ten processes adding at once give ten items with unique IDs", async () => {
    const codes = await Promise.all(
      Array.from(
        { length: 10 },
        (_, i) =>
          new Promise((done, reject) => {
            const child = spawn(
              process.execPath,
              [
                ...[SCRIPT, "queue", "add", "--run-dir", dir],
                ...["--unit", "02", "--kind", "risk"],
                ...["--title", `Oven ${i} overheats`]
              ],
              { stdio: ["ignore", "ignore", "inherit"] }
            );
            child.on("error", reject);
            child.on("exit", done);
          })
      )
    );
    assert.deepEqual(codes, Array(10).fill(0));
    const items = readQueue(dir);
    assert.deepEqual(
      items.map((i) => i.id),
      Array.from({ length: 10 }, (_, i) => `AO-${i + 1}`)
    );
    assert.equal(new Set(items.map((i) => i.title)).size, 10);
    for (const item of items) assert.ok(ask().includes(item.title));
    assert.deepEqual(
      readdirSync(dir).filter((f) => /\.(lock|tmp)$/.test(f)),
      []
    );
  });

  test("an item keeps every field", () => {
    const { action, item } = queue([
      ...["add", "--unit", "01", "--kind", "question"],
      ...["--title", "Keep the  rye\nrecipe?", "--detail", "Nobody buys it"],
      ...["--blocks", "02,03", "--blocks", "02"],
      ...["--evidence", "reports/sales report.csv"],
      ...["--evidence", "https://example.com/rye"],
      ...[...CHOICES, "--recommended", "b", "--default", "b"]
    ]);
    assert.equal(action, "added");
    assert.deepEqual(item, {
      id: "AO-1",
      unit: "01",
      kind: "question",
      title: "Keep the rye recipe?",
      detail: "Nobody buys it",
      status: "open",
      blocks: ["02", "03"],
      evidence: ["reports/sales report.csv", "https://example.com/rye"],
      options: [
        { key: "a", text: "Keep rye" },
        { key: "b", text: "Drop rye" }
      ],
      recommended: "b",
      default_applied: "b",
      count: 1,
      raised_at: T1,
      updated_at: T1,
      deferred: null,
      answer: null,
      earlier_answers: []
    });
    assert.deepEqual(readQueue(dir), [item]);
    assert.match(ask(), /- b: Drop rye \(recommended, applied by default\)/);
  });

  test("every kind is accepted, and the orchestrator can raise one", () => {
    for (const kind of QUEUE_KINDS)
      queue([
        ...["add", "--unit", "orchestrator"],
        ...["--kind", kind, "--title", `A ${kind}`]
      ]);
    assert.deepEqual(
      readQueue(dir).map((i) => i.kind),
      QUEUE_KINDS
    );
  });

  test("a bad item exits 2 and writes nothing", () => {
    const cases = [
      [["--kind", "rumor"], /--kind must be one of question, bug/],
      [["--unit", "09"], /--unit 09: expected orchestrator, a unit of/],
      [["--blocks", "09"], /--blocks 09: expected a unit of the graph/],
      [["--title", " "], /needs --title/],
      [["--title", "x".repeat(201)], /at most 200 characters/],
      [CHOICES, /needs --recommended/],
      [[...CHOICES, "--recommended", "c"], /--recommended must be one of a, b/],
      [["--default", "a"], /--default needs an item with options/]
    ];
    for (const [extra, pattern] of cases)
      assert.throws(() => add("Flour is late", extra), usage(pattern));
    assert.equal(existsSync(join(dir, "queue.jsonl")), false);
    assert.equal(existsSync(join(dir, "ask-orchestrator.md")), false);
  });

  test("a directory without orchestrate.json is refused", () => {
    rmSync(join(dir, "orchestrate.json"));
    assert.throws(() => add("Flour is late"), /No orchestrate\.json/);
  });
});

describe("the same problem raised twice", () => {
  test("by one unit, it updates its item", () => {
    add("Flour is late", ["--evidence", "a.log", "--detail", "One day"]);
    const { action, item } = add(
      "flour is  late.",
      ["--evidence", "b.log", "--evidence", "a.log", "--blocks", "02"],
      T2
    );
    assert.equal(action, "updated");
    assert.equal(readQueue(dir).length, 1);
    assert.equal(item.title, "Flour is late");
    assert.equal(item.detail, "One day");
    assert.deepEqual(item.evidence, ["a.log", "b.log"]);
    assert.deepEqual(item.blocks, ["02"]);
    assert.equal(item.count, 2);
    assert.equal(item.raised_at, T1);
    assert.equal(item.updated_at, T2);
  });

  test("by another unit, or with another title, it is a new item", () => {
    add("Flour is late");
    add("Flour is late", ["--unit", "02"]);
    add("Sugar is late");
    assert.deepEqual(
      readQueue(dir).map((i) => i.id),
      ["AO-1", "AO-2", "AO-3"]
    );
  });

  test("option letters keep their meaning when the choices change", () => {
    add("Rye?", [...CHOICES, "--recommended", "a", "--default", "a"]);
    const { item } = add("Rye?", [
      ...["--choice", "Sell rye on Sundays", "--choice", "Drop rye"],
      ...["--recommended", "a"]
    ]);
    assert.deepEqual(
      item.options.map((o) => `${o.key} ${o.text}`),
      ["a Keep rye", "b Drop rye", "c Sell rye on Sundays"]
    );
    assert.equal(item.recommended, "c");
    assert.equal(item.default_applied, "a");
  });

  test("a resolved item opens again and keeps its earlier answer", () => {
    add("Flour is late");
    queue(["resolve", "AO-1", "--answer", "New mill", "--by", "owner"], T2);
    const { action, item } = add("Flour is late", [], T3);
    assert.equal(action, "reopened");
    assert.equal(item.status, "open");
    assert.equal(item.answer.text, "New mill");
    queue(["resolve", "AO-1", "--answer", "Two mills", "--by", "owner"], T3);
    const [last] = readQueue(dir);
    assert.equal(last.answer.text, "Two mills");
    assert.deepEqual(
      last.earlier_answers.map((a) => [a.text, a.at]),
      [["New mill", T2]]
    );
  });

  test("a deferred item opens again only when it blocks another unit", () => {
    add("Flour is late", ["--blocks", "02"]);
    queue(["defer", "AO-1", "--reason", "Stock for a week"]);
    const again = add("Flour is late", ["--blocks", "02"]);
    assert.equal(again.item.status, "deferred");
    const worse = add("Flour is late", ["--blocks", "03"]);
    assert.equal(worse.action, "reopened");
    assert.equal(worse.item.status, "open");
  });
});

describe("queue resolve and defer", () => {
  test("a resolved item keeps its answer, who gave it and when", () => {
    add("Rye?", [...CHOICES, "--recommended", "a"]);
    queue(
      [
        ...["resolve", "AO-1", "--option", "b"],
        ...["--answer", "From May", "--by", "owner"]
      ],
      T2
    );
    const answer = {
      option: "b",
      option_text: "Drop rye",
      text: "From May",
      by: "owner",
      at: T2
    };
    assert.equal(readQueue(dir)[0].status, "resolved");
    assert.deepEqual(readQueue(dir)[0].answer, answer);
    for (const command of [
      ["resolve", "AO-1", "--option", "a", "--by", "02"],
      ["defer", "AO-1", "--reason", "Later"]
    ])
      assert.throws(() => queue(command, T3), /AO-1 is already resolved/);
    add("Sugar is late", [], T3);
    assert.deepEqual(readQueue(dir)[0].answer, answer);
    assert.ok(
      ask().includes(`**Answer**: b (Drop rye): From May - owner, ${T2}`)
    );
  });

  test("a deferred item keeps its reason and can still be resolved", () => {
    add("Flour is late");
    const { item } = queue(["defer", "AO-1", "--reason", "Stock left"], T2);
    assert.equal(item.status, "deferred");
    assert.deepEqual(item.deferred, {
      reason: "Stock left",
      by: "orchestrator",
      at: T2
    });
    queue(["resolve", "AO-1", "--answer", "It came", "--by", "01"], T3);
    assert.equal(readQueue(dir)[0].status, "resolved");
  });

  test("bad calls are refused and leave the queue as it was", () => {
    add("Flour is late");
    const before = readFileSync(join(dir, "queue.jsonl"), "utf8");
    const cases = [
      [["resolve", "1", "--answer", "x", "--by", "owner"], /item ID/],
      [["resolve", "AO-1", "--answer", "x"], /needs --by/],
      [["resolve", "AO-1", "--answer", "x", "--by", "me"], /--by me: expected/],
      [["resolve", "AO-1", "--by", "owner"], /--option <letter> or --answer/],
      [["resolve", "AO-1", "--option", "a", "--by", "owner"], /--option needs/],
      [["defer", "AO-1"], /needs --reason/],
      [["drop", "AO-1"], /one of add, list, resolve, defer/]
    ];
    for (const [args, pattern] of cases)
      assert.throws(() => queue(args), usage(pattern));
    assert.throws(
      () => queue(["defer", "AO-7", "--reason", "x"]),
      /No item AO-7/
    );
    assert.equal(readFileSync(join(dir, "queue.jsonl"), "utf8"), before);
  });
});

describe("queue order", () => {
  const ids = (out) => out.items.map((i) => i.id);

  beforeEach(() => {
    for (const title of ["One", "Two", "Three", "Four", "Five"]) add(title);
    queue(["resolve", "AO-1", "--answer", "Done", "--by", "owner"]);
    queue(["defer", "AO-2", "--reason", "Later"]);
    updateItem(dir, "AO-5", (item) => {
      item.status = "waiting";
    });
  });

  test("ask-orchestrator.md lists the waiting items first", () => {
    assert.deepEqual(ask().match(/^##+ .*$/gm), [
      "## Waiting for the Owner (1)",
      "### AO-5: Five",
      "## Open (2)",
      "### AO-3: Three",
      "### AO-4: Four",
      "## Deferred (1)",
      "### AO-2: Two",
      "## Resolved (1)",
      "### AO-1: One"
    ]);
  });

  test("ask-orchestrator.md follows each change", () => {
    queue(["resolve", "AO-5", "--answer", "Yes", "--by", "owner"]);
    assert.match(ask(), /## Waiting for the Owner \(0\)\n\nNone\.\n/);
    assert.match(ask(), /## Resolved \(2\)/);
  });

  test("list uses the same order, with counts and filters", () => {
    const out = queue(["list"]);
    assert.deepEqual(ids(out), ["AO-5", "AO-3", "AO-4", "AO-2", "AO-1"]);
    assert.deepEqual(out.counts, {
      waiting: 1,
      open: 2,
      deferred: 1,
      resolved: 1
    });
    assert.deepEqual(ids(queue(["list", "--status", "deferred"])), ["AO-2"]);
    assert.deepEqual(ids(queue(["list", "--unit", "02"])), []);
    assert.throws(() => queue(["list", "--status", "done"]), usage(/--status/));
  });
});

test("the command line prints JSON and reports a damaged queue", () => {
  const cli = () =>
    spawnSync(process.execPath, [SCRIPT, "queue", "list", "--run-dir", dir], {
      encoding: "utf8"
    });
  assert.deepEqual(JSON.parse(cli().stdout).items, []);
  writeFileSync(join(dir, "queue.jsonl"), "{}\n");
  const broken = cli();
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /queue\.jsonl:1: not a queue item/);
});
