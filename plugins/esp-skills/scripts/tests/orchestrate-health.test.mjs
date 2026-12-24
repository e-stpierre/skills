import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { cmdHealth, healthPath } from "../lib/orchestrate/health.mjs";
import { newUnitEntry, writeNewState } from "../lib/orchestrate/state.mjs";
import { run } from "../orchestrate.mjs";

const T0 = Date.parse("2026-03-02T09:00:00.000Z");
const MIN = 60_000;
const iso = (ms) => new Date(ms).toISOString();

let home;
let dir;
let saved;

const write = (name, data) =>
  writeFileSync(join(dir, name), JSON.stringify(data));

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "esp-health-"));
  saved = process.env.ESP_SKILLS_HOME;
  process.env.ESP_SKILLS_HOME = home;
  const root = join(home, "runs");
  writeFileSync(join(home, "config.json"), JSON.stringify({ runs: { root } }));
  dir = join(root, "2026-03-02-bakery");
  mkdirSync(dir, { recursive: true });
  write("run.json", {
    id: "2026-03-02-bakery",
    type: "skill",
    workflow: "esp-orchestrate",
    title: "Bakery",
    status: "running",
    started_at: iso(T0)
  });
  writeNewState(
    dir,
    {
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
      units: { "01": newUnitEntry() },
      waits: {},
      config_snapshot: null
    },
    { ESP_RUNS_NOW: iso(T0) }
  );
  write("orchestrator-lock.json", { session_id: "S1", renewed_at: iso(T0) });
});

afterEach(() => {
  if (saved === undefined) delete process.env.ESP_SKILLS_HOME;
  else process.env.ESP_SKILLS_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

const health = (minutes, sessions, { alive = true, ...options } = {}) =>
  cmdHealth(
    { "project-dir": home, ...options },
    { ESP_RUNS_NOW: iso(T0 + minutes * MIN) },
    {
      alive: () => alive,
      listSessions: () => {
        if (sessions instanceof Error) throw sessions;
        return sessions;
      }
    }
  ).runs[0];
const session = (status) => [{ sessionId: "S1", kind: "interactive", status }];
const pending = (minutes) =>
  cmdHealth(
    { "project-dir": home },
    { ...process.env, ESP_RUNS_NOW: iso(T0 + minutes * MIN) },
    { alive: () => true, listSessions: () => session("busy") }
  ).runs[0];
const sleeping = () =>
  write("event-wait.json", {
    token: "t",
    pid: 4242,
    started_at: iso(T0),
    deadline: iso(T0 + 110 * MIN)
  });

describe("health", () => {
  test("a session at work, or asleep on a live wait, is ok", () => {
    assert.equal(health(60, session("busy")).status, "ok");
    sleeping();
    assert.equal(health(60, session("idle")).status, "ok");
  });

  test("an idle session with no wait stalls, after the delay", () => {
    assert.equal(health(10, session("idle")).status, "ok");
    const out = health(60, session("idle"));
    assert.equal(out.status, "stalled");
    assert.match(out.reason, /no wait will wake it/);
    assert.match(out.resume, /--resume --run-dir .*2026-03-02-bakery/);
    sleeping();
    assert.equal(
      health(60, session("idle"), { alive: false }).status,
      "stalled"
    );
    assert.equal(health(120, session("idle")).status, "stalled");
  });

  test("a gone session stalls even with a wait left behind, and so does a permission prompt", () => {
    sleeping();
    assert.match(health(60, []).reason, /session is gone/);
    assert.match(
      health(60, session("waiting_for_permission")).reason,
      /permission prompt/
    );
  });

  test("a call pending over ten minutes stalls a busy session, once per call", () => {
    const old = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(home, "claude");
    const projects = join(home, "claude", "projects", "any");
    mkdirSync(projects, { recursive: true });
    const say = (...entries) =>
      writeFileSync(
        join(projects, "S1.jsonl"),
        entries.map((e) => JSON.stringify(e)).join("\n")
      );
    const uses = (id, min, message = id) => ({
      type: "assistant",
      timestamp: iso(T0 + min * MIN),
      message: {
        id: message,
        content: [{ type: "tool_use", id, name: "SendMessage", input: {} }]
      }
    });
    const result = (id) => ({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: id }] }
    });
    try {
      say(uses("a", 0), result("a"), uses("b", 20));
      assert.equal(pending(29).status, "ok");
      const out = pending(31);
      assert.equal(out.status, "stalled");
      assert.equal(out.new, true);
      assert.match(out.reason, /SendMessage call is pending/);
      assert.match(out.open, /--desktop --resume S1/);
      assert.equal(pending(40).new, false);
      // An answer, or a later message, ends the wait.
      say(uses("a", 0), uses("b", 20), result("b"));
      assert.equal(pending(60).status, "ok");
    } finally {
      if (old === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = old;
    }
  });

  test("each stall is new once, and again after the orchestrator worked", () => {
    assert.equal(health(60, []).new, true);
    assert.equal(health(120, []).new, false);
    assert.equal(health(130, session("busy")).status, "ok");
    assert.equal(existsSync(healthPath(dir)), false);
    assert.equal(health(180, []).new, true);
  });

  test("a run left for over a week is abandoned, with no alert", () => {
    const out = health(8 * 24 * 60, []);
    assert.equal(out.status, "abandoned");
    assert.equal(out.new, false);
  });

  test("sessions that cannot be listed are unknown, never stalled", () => {
    const out = health(60, new Error("claude not found"));
    assert.equal(out.status, "unknown");
    assert.match(out.reason, /claude not found/);
    assert.equal(out.new, false);
  });

  test("the command runs without a run directory, and a finished run is left out", () => {
    write("run.json", {
      id: "2026-03-02-bakery",
      type: "skill",
      workflow: "esp-orchestrate",
      status: "merged",
      started_at: iso(T0)
    });
    const out = run(["health", "--project-dir", home], process.env).output;
    assert.deepEqual(out.runs, []);
    assert.deepEqual(out.roots, [join(home, "runs")]);
    assert.throws(
      () => run(["health", "--stale-minutes", "soon"], process.env),
      /--stale-minutes/
    );
  });

  test("a {repo} root covers the runs of every repository and the old location", () => {
    const user = join(home, "user");
    const places = [
      join(home, "all", "shop", "runs"),
      join(home, "all", "lib", "runs"),
      join(user, ".esp-skills", "runs")
    ].map((root) => join(root, "2026-03-02-bakery"));
    for (const place of places) cpSync(dir, place, { recursive: true });
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({ runs: { root: join(home, "all", "{repo}", "runs") } })
    );
    const before = { HOME: process.env.HOME, USER: process.env.USERPROFILE };
    process.env.HOME = process.env.USERPROFILE = user;
    try {
      const out = cmdHealth(
        { "project-dir": home },
        { ESP_RUNS_NOW: iso(T0) },
        { listSessions: () => session("busy") }
      );
      assert.deepEqual(
        out.runs.map((r) => r.run_dir).sort(),
        places.toSorted()
      );
      assert.equal(out.ok, 3);
      assert.ok(out.roots.includes(join(user, ".esp-skills", "runs")));
    } finally {
      for (const [key, value] of [
        ["HOME", before.HOME],
        ["USERPROFILE", before.USER]
      ])
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
  });
});
