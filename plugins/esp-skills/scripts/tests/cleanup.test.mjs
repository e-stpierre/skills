import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../cleanup.mjs", import.meta.url));
const NOW = "2026-11-30T12:00:00.000Z";
const daysAgo = (n) => new Date(Date.parse(NOW) - n * 86_400_000).toISOString();

let tmp;
let esp;
let cwd;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "esp-cleanup-"));
  esp = join(tmp, ".esp-skills");
  cwd = join(tmp, "work");
  mkdirSync(cwd, { recursive: true });
});

afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function write(path, text = "x") {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

/** A run with base files and heavy ones; `age` is in days since its end. */
function makeRun(dir, age, { status = "merged", ...fields } = {}) {
  write(
    join(dir, "run.json"),
    JSON.stringify({
      id: dir.split(/[\\/]/).at(-1),
      type: "skill",
      status,
      started_at: daysAgo(age + 1),
      updated_at: daysAgo(age),
      ended_at: ["merged", "done", "partial"].includes(status)
        ? daysAgo(age)
        : null,
      ...fields
    })
  );
  for (const name of ["plan.md", "plan.v2.md", "decisions.jsonl", "ship.json"])
    write(join(dir, name));
  for (const name of ["summary.md", "review-1.json", "review-1.md"])
    write(join(dir, name));
  for (const name of ["review-1.diff", "gate-test.log", "scratch/deep/a.png"])
    write(join(dir, name), "0123456789");
  return dir;
}

const BASE = [
  "decisions.jsonl",
  "plan.md",
  "plan.v2.md",
  "review-1.json",
  "review-1.md",
  "run.json",
  "ship.json",
  "summary.md"
];
const runDir = (repo, name) => join(esp, repo, "runs", name);
const files = (dir) => readdirSync(dir).sort();
const isWhole = (dir) => existsSync(join(dir, "scratch", "deep", "a.png"));

function cli(...args) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      HOME: tmp,
      USERPROFILE: tmp,
      ESP_SKILLS_HOME: esp,
      ESP_RUNS_NOW: NOW
    }
  });
  return {
    code: r.status,
    stderr: r.stderr,
    stdout: r.stdout,
    out: r.stdout.startsWith("{") ? JSON.parse(r.stdout) : null
  };
}

const settings = (runs) =>
  write(join(esp, "config.json"), JSON.stringify({ version: 1, runs }));

describe("cleanup", () => {
  test("trims runs past 14 days and deletes those past 365, in every repository", () => {
    const fresh = makeRun(runDir("shop", "2026-11-17-fresh"), 13);
    const old = makeRun(runDir("shop", "2026-11-14-old"), 15);
    const epic = makeRun(runDir("api", "epic-01"), 364);
    const gone = makeRun(runDir("api", "2025-11-28-gone"), 366);
    const legacy = makeRun(join(esp, "runs", "2026-10-01-legacy"), 60);
    const { code, out, stderr } = cli();
    assert.equal(code, 0, stderr);
    assert.ok(isWhole(fresh));
    for (const dir of [old, epic, legacy]) assert.deepEqual(files(dir), BASE);
    assert.ok(!existsSync(gone));
    assert.deepEqual(
      out.deleted.map((r) => r.path),
      [gone]
    );
    assert.deepEqual(
      out.trimmed.map((r) => [r.files, r.bytes]),
      [
        [3, 30],
        [3, 30],
        [3, 30]
      ]
    );
    assert.equal(out.kept, 1);
    // A second cleanup has nothing left to do.
    assert.equal(cli().out.freed_bytes, 0);
  });

  test("a dry run reports the same and deletes nothing", () => {
    const old = makeRun(runDir("shop", "2026-11-01-old"), 20);
    const gone = makeRun(runDir("shop", "2025-01-01-gone"), 400);
    const dry = cli("--dry-run").out;
    assert.ok(isWhole(old) && isWhole(gone));
    const real = cli().out;
    assert.equal(dry.dry_run, true);
    for (const key of ["trimmed", "deleted", "freed_bytes", "kept"])
      assert.deepEqual(dry[key], real[key], key);
  });

  test("the user config sets both ages, 0 keeps forever, a project config is ignored", () => {
    const old = makeRun(runDir("shop", "2026-11-20-old"), 10);
    const ancient = makeRun(runDir("shop", "2020-01-01-ancient"), 2000);
    mkdirSync(join(cwd, ".git"));
    write(
      join(cwd, ".esp-skills", "config.json"),
      JSON.stringify({
        version: 1,
        runs: { heavy_retention_days: 1, retention_days: 1 }
      })
    );
    settings({ heavy_retention_days: 0, retention_days: 0 });
    assert.equal(cli().out.kept, 2);
    settings({ heavy_retention_days: 7, retention_days: 0 });
    cli();
    assert.deepEqual(files(old), BASE);
    assert.deepEqual(files(ancient), BASE);
    settings({ retention_days: 9 });
    cli();
    assert.ok(!existsSync(old) && !existsSync(ancient));
  });

  test("keeps a run that is not finished, and lists it once old", () => {
    for (const status of ["running", "paused", "awaiting-human"])
      assert.ok(makeRun(runDir("shop", status), 500, { status }));
    makeRun(runDir("shop", "recent"), 2, { status: "running" });
    const { out } = cli();
    assert.equal(out.kept, 4);
    assert.deepEqual(out.unfinished.map((r) => r.status).sort(), [
      "awaiting-human",
      "paused",
      "running"
    ]);
    assert.ok(isWhole(runDir("shop", "paused")));
  });

  test("child runs: trimmed with their parent, kept while either is not finished", () => {
    const parent = makeRun(runDir("shop", "2026-10-01-done"), 50, {
      status: "partial"
    });
    const unit = makeRun(join(parent, "units", "u1"), 50);
    write(join(parent, "units", "u2", "result.md"));
    write(join(parent, "units", "u2", "shot.png"));
    const waiting = makeRun(runDir("shop", "2026-10-01-waiting"), 50);
    makeRun(join(waiting, "units", "u1"), 50, { status: "awaiting-human" });
    const epicUnit = makeRun(runDir("shop", "epic-01"), 50);
    makeRun(runDir("shop", "2026-10-02-epic"), 1, {
      status: "running",
      children: [{ id: "epic-01", path: epicUnit }]
    });
    cli();
    assert.deepEqual(files(parent), [...BASE, "units"]);
    assert.deepEqual(files(unit), BASE);
    assert.deepEqual(files(join(parent, "units", "u2")), ["result.md"]);
    assert.ok(isWhole(waiting));
    assert.ok(isWhole(epicUnit));
  });

  test("a finished parent waits for the children outside its directory", () => {
    const child = (name, age, fields) => {
      const path = makeRun(runDir("shop", name), age, fields);
      return { children: [{ id: name, path }], status: "partial" };
    };
    const running = child("epic-01", 400, { status: "running" });
    const parent = makeRun(runDir("shop", "a-running"), 400, running);
    // Through a child that is finished itself.
    const middle = child("epic-02", 400, running);
    const top = makeRun(runDir("shop", "a-top"), 400, middle);
    // A later end of the child counts for the parent.
    const recent = child("epic-03", 5);
    const late = makeRun(runDir("shop", "a-late"), 400, recent);
    const done = child("epic-04", 400);
    const over = makeRun(runDir("shop", "a-over"), 400, done);
    // Two runs that list each other end the walk.
    const loop = runDir("shop", "a-loop");
    makeRun(
      loop,
      400,
      child("epic-05", 400, { children: [{ id: "a-loop", path: loop }] })
    );
    const { code, stderr } = cli();
    assert.equal(code, 0, stderr);
    for (const dir of [parent, top, late]) assert.ok(isWhole(dir), dir);
    for (const dir of [over, loop]) assert.ok(!existsSync(dir), dir);
  });

  test("a child whose run.json is broken keeps its parent", () => {
    const path = runDir("shop", "epic-01");
    write(join(path, "run.json"), "{");
    const children = [{ id: "epic-01", path }];
    const parent = makeRun(runDir("shop", "a-parent"), 400, { children });
    assert.equal(cli().code, 1);
    assert.ok(isWhole(parent));
  });

  test("removes a link without following it, and a read-only file", () => {
    const outside = join(tmp, "outside");
    write(join(outside, "keep.txt"));
    const old = makeRun(runDir("shop", "2026-11-01-old"), 20);
    symlinkSync(outside, join(old, "scratch", "link"), "junction");
    chmodSync(join(old, "scratch", "deep", "a.png"), 0o444);
    // A run directory that is itself a link is not a run.
    const elsewhere = makeRun(join(tmp, "elsewhere"), 400);
    symlinkSync(elsewhere, runDir("shop", "linked"), "junction");
    const { code, out } = cli();
    assert.equal(code, 0, JSON.stringify(out.errors));
    assert.deepEqual(files(old), BASE);
    assert.ok(existsSync(join(outside, "keep.txt")));
    assert.ok(isWhole(elsewhere));
  });

  test("leaves what is not a run, reports a broken run.json, and never reads an archive root", () => {
    write(join(esp, "runs", "notes", "a.txt"));
    write(join(esp, "runs", ".locks", "epic-a.json"));
    write(join(runDir("shop", "broken"), "run.json"), "{");
    const archived = makeRun(join(tmp, "archive", "2020-01-01-a"), 2000);
    write(
      join(esp, "config.json"),
      JSON.stringify({ version: 1, recap: { roots: [join(tmp, "archive")] } })
    );
    const { code, out } = cli();
    assert.equal(code, 1);
    assert.deepEqual(
      out.errors.map((e) => e.path),
      [runDir("shop", "broken")]
    );
    assert.ok(existsSync(join(esp, "runs", "notes", "a.txt")));
    assert.ok(existsSync(join(esp, "runs", ".locks", "epic-a.json")));
    assert.ok(isWhole(archived));
  });

  test("refuses an unknown option or argument before deleting", () => {
    const old = makeRun(runDir("shop", "2026-11-01-old"), 20);
    for (const args of [["--dry"], ["--dry-run=true"], ["shop"]])
      assert.equal(cli(...args).code, 2, args[0]);
    assert.ok(isWhole(old));
    assert.match(cli("--help").stdout, /Usage: node cleanup\.mjs/);
  });
});
