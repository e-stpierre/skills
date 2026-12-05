import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { projectSlug, transcriptUsage } from "../lib/transcript.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, "..", "retro.mjs");

let tmp;
let project;
let sessions;
let runDir;

const usage = (input, read, output) => ({
  input_tokens: input,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: read,
  output_tokens: output
});
const assistant = (at, id, u, content = [{ type: "text", text: "ok" }]) => ({
  type: "assistant",
  timestamp: at,
  message: { id, model: "model-a", usage: u, content }
});
const user = (at, content) => ({
  type: "user",
  timestamp: at,
  message: { role: "user", content }
});
const toolUse = (id, name) => [{ type: "tool_use", id, name, input: {} }];
const toolResult = (id, error) => [
  { type: "tool_result", tool_use_id: id, is_error: error, content: "boom" }
];

function jsonl(path, records) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

function subagent(session, id, meta, records) {
  const dir = join(sessions, session, "subagents");
  jsonl(join(dir, `agent-${id}.jsonl`), records);
  writeFileSync(join(dir, `agent-${id}.meta.json`), JSON.stringify(meta));
}

function cli(...args) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      CLAUDE_CONFIG_DIR: join(tmp, ".claude"),
      ESP_RUNS_NOW: "2026-11-05T00:00:00.000Z"
    }
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}
const collect = (...args) => {
  const r = cli("collect", "--project-dir", project, ...args);
  assert.equal(r.code, 0, r.stderr);
  return JSON.parse(r.stdout);
};

before(() => {
  tmp = mkdtempSync(join(tmpdir(), "retro-"));
  project = join(tmp, "proj");
  mkdirSync(project);
  sessions = join(tmp, ".claude", "projects", projectSlug(project));

  // s1: a loop iteration in the run window, with a streamed message.
  jsonl(join(sessions, "s1.jsonl"), [
    user("2026-11-01T10:00:00Z", "LOOP-MARK iteration 1"),
    assistant("2026-11-01T10:01:00Z", "m1", usage(10, 1000, 10), [
      { type: "thinking", thinking: "" }
    ]),
    assistant(
      "2026-11-01T10:01:01Z",
      "m1",
      usage(10, 1000, 50),
      toolUse("t1", "Bash")
    ),
    user("2026-11-01T10:02:00Z", toolResult("t1", true)),
    assistant("2026-11-01T10:30:00Z", "m2", usage(5, 120000, 20))
  ]);
  subagent("s1", "a1", { agentType: "builder", finished: true }, [
    user("2026-11-01T10:05:00Z", "Build M1"),
    assistant("2026-11-01T10:06:00Z", "b1", usage(14000, 0, 100)),
    assistant("2026-11-01T10:20:00Z", "b2", usage(10, 200000, 100))
  ]);
  subagent("s1", "a2", { agentType: "verifier" }, [
    user("2026-11-01T10:21:00Z", "Verify M1"),
    assistant(
      "2026-11-01T10:22:00Z",
      "v1",
      usage(10, 20000, 10),
      toolUse("t2", "Bash")
    )
  ]);

  // s2: a short session hit by a usage limit, above the soft threshold.
  jsonl(join(sessions, "s2.jsonl"), [
    user("2026-11-01T12:00:00Z", "something else"),
    assistant("2026-11-01T12:00:10Z", "x1", usage(10, 350000, 10)),
    {
      ...assistant("2026-11-01T12:00:20Z", "x2", {}),
      isApiErrorMessage: true,
      apiError: "429 usage_limit_reached"
    }
  ]);

  // s3: an older session above the hard threshold.
  jsonl(join(sessions, "s3.jsonl"), [
    user("2026-10-20T09:00:00Z", "LOOP-MARK old"),
    assistant("2026-10-20T09:10:00Z", "o1", usage(10, 450000, 10))
  ]);

  runDir = join(tmp, "runs", "2026-11-01-task");
  mkdirSync(runDir, { recursive: true });
  const write = (name, value) =>
    writeFileSync(join(runDir, name), JSON.stringify(value));
  write("run.json", {
    id: "2026-11-01-task",
    type: "skill",
    status: "running",
    repo: "acme/proj",
    started_at: "2026-11-01T10:00:00Z",
    updated_at: "2026-11-01T10:40:00Z",
    budgets_used: { "peak_context.builder": 200110 }
  });
  write("state.json", {
    milestones: {
      M1: {
        complexity: "medium",
        status: "done",
        attempts: 1,
        reuse: { decision: "fresh" },
        usage: { builder: { start_context: 14100, peak_context: 200110 } }
      }
    },
    carried_failures: [{ id: "C1", command: "pnpm test", status: "open" }]
  });
  write("config.snapshot.json", {
    ship: { reuse: { limit_tokens: 250000, cost: { medium: 70000 } } }
  });
  writeFileSync(
    join(runDir, "decisions.jsonl"),
    JSON.stringify({
      id: "D001",
      decision: "Spawn a fresh builder for M1",
      "x-esp-builder-reuse": { agent_id: "a1", used: 0 }
    }) + "\n"
  );
  // esp-ship records the local paths in ship.json; run.json repo is owner/name.
  const worktree = join(tmp, "wt");
  mkdirSync(worktree);
  write("ship.json", { track: "orchestrated", project_dir: project, worktree });
  spawnSync("git", ["init", "-q"], { cwd: project });
  spawnSync("git", ["init", "-q"], { cwd: worktree });
  writeFileSync(join(project, "zz-other.txt"), "not the run's tree");
  writeFileSync(join(worktree, "zz-probe.txt"), "probe");
});

after(() => rmSync(tmp, { recursive: true, force: true }));

describe("transcript usage", () => {
  test("a streamed message counts once, with its largest output", () => {
    const u = transcriptUsage(join(sessions, "s1.jsonl"));
    assert.equal(u.turns, 2);
    assert.equal(u.output_tokens, 70);
    assert.equal(u.first_context, 1010);
    assert.equal(u.peak_context, 120025);
    assert.equal(u.tool_errors.length, 1);
    assert.equal(u.ended_with_answer, true);
  });
});

describe("collect", () => {
  test("a run directory selects the sessions of its window", () => {
    const out = collect("--run-dir", runDir);
    assert.deepEqual(
      out.sessions.map((s) => s.session_id),
      ["s1"]
    );
    const [s1] = out.sessions;
    assert.equal(s1.bash_share, 1);
    assert.equal(s1.tool_error_count, 1);
    assert.equal(s1.tool_errors, undefined);
    const byId = Object.fromEntries(s1.subagents.map((a) => [a.agent_id, a]));
    assert.equal(byId.a1.finished, "yes");
    assert.equal(byId.a1.agent_type, "builder");
    assert.equal(byId.a2.finished, "cut");
    const [run] = out.runs;
    assert.equal(run.milestones[0].growth, 186010);
    assert.equal(run.milestones[0].cost, 70000);
    assert.equal(run.reuse_decisions[0].agent_id, "a1");
    assert.equal(run.carried_failures.length, 1);
    assert.deepEqual(run.probes.files, ["zz-probe.txt"]);
    const kinds = out.flags.map((f) => f.kind).sort();
    assert.deepEqual(kinds, [
      "cut_subagent",
      "growth_above_cost",
      "probe_files"
    ]);
  });

  test("--since and --until narrow the window of a run", () => {
    const after = collect("--run-dir", runDir, "--since", "2026-11-02");
    assert.deepEqual(after.sessions, []);
    const before = collect("--run-dir", runDir, "--until", "2026-10-31");
    assert.deepEqual(before.sessions, []);
    const inside = collect(
      "--run-dir",
      runDir,
      "--since",
      "2026-11-01",
      "--until",
      "2026-11-01"
    );
    assert.deepEqual(
      inside.sessions.map((s) => s.session_id),
      ["s1"]
    );
  });

  test("a date range, flags and stats", () => {
    const out = collect(
      "--since",
      "2026-11-01T00:00:00Z",
      "--until",
      "2026-11-02T00:00:00Z",
      "--errors"
    );
    assert.deepEqual(
      out.sessions.map((s) => s.session_id),
      ["s1", "s2"]
    );
    const s2 = out.sessions[1];
    assert.equal(s2.api_errors.length, 1);
    const flags = out.flags.filter((f) => f.session === "s2");
    assert.deepEqual(flags.map((f) => f.kind).sort(), [
      "above_soft",
      "short_session",
      "usage_limit"
    ]);
    assert.equal(out.stats.main.count, 2);
    assert.equal(out.stats.main.above_soft, 1);
    assert.equal(out.stats.main.above_hard, 0);
    assert.equal(out.stats.main.max, 350020);
    assert.equal(out.stats.subagents.count, 2);
    assert.equal(out.stats.by_type.builder.count, 1);
  });

  test("--match keeps sessions whose first prompt holds the text", () => {
    const out = collect(
      "--since",
      "2026-10-01T00:00:00Z",
      "--match",
      "LOOP-MARK"
    );
    assert.deepEqual(
      out.sessions.map((s) => s.session_id),
      ["s3", "s1"]
    );
    assert.equal(out.flags.find((f) => f.session === "s3").kind, "above_hard");
  });

  test("the default scope is the last seven days", () => {
    const out = collect();
    assert.deepEqual(
      out.sessions.map((s) => s.session_id),
      ["s1", "s2"]
    );
  });

  test("--session and the markdown digest", () => {
    const r = cli(
      "collect",
      "--project-dir",
      project,
      "--session",
      "s3",
      "--format",
      "md"
    );
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /## Peak Context/);
    assert.match(r.stdout, /RED above_hard: s3/);
  });

  test("usage errors exit 2", () => {
    assert.equal(cli("collect", "--bogus").code, 2);
    assert.equal(cli("collect", "--soft", "5", "--hard", "4").code, 2);
    assert.equal(cli("nope").code, 2);
    assert.equal(cli("collect", "--session", "missing").code, 1);
  });
});
