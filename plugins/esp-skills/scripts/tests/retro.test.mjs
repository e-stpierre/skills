import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { flagsOf } from "../retro.mjs";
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

describe("compactions", () => {
  const compacted = (at) => ({
    type: "system",
    subtype: "compact_boundary",
    timestamp: at
  });
  const records = [
    user("2026-11-01T10:00:00Z", "Build M1"),
    assistant("2026-11-01T10:01:00Z", "k1", usage(10000, 0, 0)),
    assistant("2026-11-01T10:02:00Z", "k2", usage(350000, 0, 0)),
    compacted("2026-11-01T10:03:00Z"),
    {
      ...user("2026-11-01T10:03:01Z", "This session is being continued"),
      isCompactSummary: true
    },
    assistant("2026-11-01T10:04:00Z", "k3", usage(50000, 0, 0)),
    user(
      "2026-11-01T10:05:00Z",
      "<task-notification>\n<status>completed</status>"
    ),
    assistant("2026-11-01T10:06:00Z", "k4", usage(70000, 0, 0))
  ];

  test("the dropped context counts, and a summary or a notice is no new work", () => {
    const path = join(tmp, "compacted.jsonl");
    jsonl(path, records);
    const u = transcriptUsage(path, { subagent: true });
    assert.equal(u.compactions, 1);
    assert.equal(u.dropped_tokens, 300000);
    assert.deepEqual(u.continuations, []);
  });

  test("only a second compaction is flagged", () => {
    const agent = (compactions) => ({
      session_id: "s",
      peak_context: 1,
      minutes: 5,
      compactions,
      dropped_tokens: 9,
      subagents: []
    });
    const kinds = (n) =>
      flagsOf([agent(n)], [], 300000, 400000).map((f) => f.kind);
    assert.deepEqual(kinds(1), []);
    assert.deepEqual(kinds(2), ["compacted_again"]);
  });
});

describe("subagent transcripts", () => {
  const report = (at, id) => [
    assistant(
      at,
      `h${id}`,
      usage(10, 30000, 10),
      toolUse(id, "SubagentHandback")
    ),
    user(at, [
      { type: "tool_result", tool_use_id: id, content: "Report delivered" }
    ])
  ];
  const handOver = (at) => ({
    ...user(at, "The coordinator sent a message while you were working:\nM2"),
    isMeta: true
  });
  const read = (name, records) => {
    const path = join(tmp, `${name}.jsonl`);
    jsonl(path, records);
    return transcriptUsage(path, { subagent: true });
  };

  test("the time span starts at the first model call", () => {
    // Claude Code stamps the first lines with the start of the session's
    // first subagent, here 75 minutes earlier.
    const records = [
      user("2026-11-01T09:00:00Z", "Build M4"),
      assistant("2026-11-01T10:15:00Z", "c1", usage(14000, 0, 10)),
      ...report("2026-11-01T10:20:00Z", "t1")
    ];
    const u = read("late", records);
    assert.equal(u.start, "2026-11-01T10:15:00Z");
    assert.equal(u.minutes, 5);
    // A main session keeps its first line as its start.
    assert.equal(transcriptUsage(join(tmp, "late.jsonl")).minutes, 80);
  });

  test("a delivered report is a finish", () => {
    const u = read("reported", [
      user("2026-11-01T10:00:00Z", "Build M1"),
      ...report("2026-11-01T10:20:00Z", "t1")
    ]);
    assert.equal(u.last_event, "handback");
    assert.equal(u.ended_with_answer, true);
  });

  test("new work with no report of its own is cut, even on an answer", () => {
    const waiting = assistant(
      "2026-11-01T10:40:00Z",
      "w1",
      usage(10, 40000, 10),
      [{ type: "text", text: "I'll wait for the tests." }]
    );
    const first = [
      user("2026-11-01T10:00:00Z", "Build M1"),
      ...report("2026-11-01T10:20:00Z", "t1")
    ];
    const cut = read("waiting", [
      ...first,
      handOver("2026-11-01T10:30:00Z"),
      waiting
    ]);
    assert.equal(cut.last_event, "answer");
    assert.equal(cut.ended_with_answer, false);
    assert.equal(cut.continuations.length, 1);
    const done = read("second", [
      ...first,
      handOver("2026-11-01T10:30:00Z"),
      waiting,
      ...report("2026-11-01T10:50:00Z", "t2")
    ]);
    assert.equal(done.ended_with_answer, true);
    // Closing words after the report are not new work.
    assert.equal(read("words", [...first, waiting]).ended_with_answer, true);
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

  test("a run keeps the sessions that worked on it, and lists the others apart", () => {
    const prompt = (id, minute, text, content) =>
      jsonl(join(sessions, `${id}.jsonl`), [
        user(`2026-11-02T10:0${minute}:00Z`, text),
        assistant(
          `2026-11-02T10:0${minute}:30Z`,
          `${id}-m`,
          usage(1, 1, 1),
          content
        )
      ]);
    const dir = join(tmp, "runs", "2026-11-02-tea");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "run.json"),
      JSON.stringify({
        id: "2026-11-02-tea",
        type: "skill",
        status: "done",
        started_at: "2026-11-02T10:00:00Z",
        ended_at: "2026-11-02T10:20:00Z"
      })
    );
    prompt("t1", 1, "ship the tea", [
      {
        type: "tool_use",
        id: "x",
        name: "Bash",
        input: { command: `node ship.mjs next --run-dir "${dir}"` }
      }
    ]);
    prompt("t2", 2, "a question about something else");
    prompt("t3", 3, `look at ${dir}-2`);
    const out = collect("--run-dir", dir);
    assert.deepEqual(
      out.sessions.map((s) => s.session_id),
      ["t1"]
    );
    assert.deepEqual(out.other_sessions.map((s) => s.session_id).sort(), [
      "t2",
      "t3"
    ]);
    assert.equal(out.runs[0].sessions_by, "run");
    for (const id of ["t1", "t2", "t3"]) rmSync(join(sessions, `${id}.jsonl`));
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

  test("an esp-orchestrate run splits the orchestrator's tokens from its children's", () => {
    const home = join(tmp, "orch");
    const projectsDir = join(tmp, ".claude", "projects");
    const at = (minute) =>
      `2026-11-03T10:${String(minute).padStart(2, "0")}:00Z`;
    const transcript = (dir, id, prompt, reads, output) =>
      jsonl(join(projectsDir, projectSlug(dir), `${id}.jsonl`), [
        user(at(1), prompt),
        assistant(at(2), `${id}-m`, usage(10, reads, output))
      ]);
    const repo = join(home, "repo");
    const worktree = join(home, "wt-01");
    const workerTree = join(home, "wt-worker");
    for (const dir of [repo, worktree, workerTree])
      mkdirSync(dir, { recursive: true });
    transcript(
      repo,
      "orch-1",
      "/esp-skills:esp-orchestrate the bakery epic",
      50000,
      300
    );
    transcript(repo, "other-1", "an unrelated session", 1000, 1);
    transcript(worktree, "child-1", "Unit 01 brief", 90000, 900);
    jsonl(
      join(
        projectsDir,
        projectSlug(worktree),
        "child-1",
        "subagents",
        "agent-b1.jsonl"
      ),
      [user(at(3), "Build M1"), assistant(at(4), "b1-m", usage(10, 20000, 100))]
    );
    transcript(
      workerTree,
      "worker-1",
      "This session is worker W1 of the pool of an esp-orchestrate run",
      40000,
      400
    );

    const dir = join(home, "runs", "2026-11-03-bakery");
    mkdirSync(dir, { recursive: true });
    const write = (name, value) =>
      writeFileSync(join(dir, name), JSON.stringify(value));
    write("run.json", {
      id: "2026-11-03-bakery",
      type: "workflow",
      workflow: "esp-orchestrate",
      status: "partial",
      repo: null,
      started_at: at(0),
      ended_at: at(30)
    });
    write("orchestrate.json", {
      project_dir: repo,
      units: {
        "01": {
          status: "merged",
          child: { launcher: "background", session_id: "child-1" }
        },
        "02": { status: "awaiting-human", child: null }
      },
      pool: {
        workers: [{ id: "W1", session_id: "worker-1", unit: "02" }]
      }
    });
    const lines = (list) =>
      list.map((x) => JSON.stringify(x)).join("\n") + "\n";
    writeFileSync(
      join(dir, "events.jsonl"),
      lines([
        { id: "EV-1", type: "report", handled: true, handled_at: at(5) },
        { id: "EV-2", type: "queue", handled: true, handled_at: at(5) },
        { id: "EV-3", type: "report", handled: true, handled_at: at(9) },
        { id: "EV-4", type: "quiet", handled: false, handled_at: null }
      ])
    );
    const decision = (id, text, source = "policy") => ({
      id,
      source,
      risk: "low",
      decision: text
    });
    writeFileSync(
      join(dir, "decisions.jsonl"),
      lines([
        decision("D001", "Unit 01 (conflict): fix"),
        decision("D002", "Unit 02 (paused): resume"),
        decision("D003", "Unit 02 (repeated-failure): ask-owner"),
        decision("D004", "Unit 03 (conflict): fix", "agent"),
        decision("D005", "Resume in session orch-0: 1 child(ren) kept")
      ])
    );

    const out = collect("--run-dir", dir);
    const roles = Object.fromEntries(
      out.sessions.map((s) => [s.session_id, s.role])
    );
    assert.deepEqual(roles, {
      "orch-1": "orchestrator",
      "child-1": "child",
      "worker-1": "child"
    });
    assert.deepEqual(
      out.other_sessions.map((s) => s.session_id),
      ["other-1"]
    );
    const [run] = out.runs;
    const o = run.orchestrate;
    assert.equal(run.project, repo);
    assert.deepEqual(o.orchestrator_sessions.sort(), ["orch-0", "orch-1"]);
    assert.deepEqual(o.missing_sessions, ["orch-0"]);
    assert.deepEqual(
      o.child_sessions.map((c) => [c.session_id, c.launcher, c.units]),
      [
        ["child-1", "background", ["01"]],
        ["worker-1", "desktop", ["02"]]
      ]
    );
    assert.deepEqual(
      [o.tokens.orchestrator.sessions, o.tokens.orchestrator.output_tokens],
      [1, 300]
    );
    assert.deepEqual(
      [
        o.tokens.children.sessions,
        o.tokens.children.subagents,
        o.tokens.children.output_tokens,
        o.tokens.children.cache_read_tokens
      ],
      [2, 1, 1400, 150000],
      "a child's subagents count with the child"
    );
    assert.equal(o.wake_ups, 2);
    assert.deepEqual(o.events, {
      total: 4,
      unhandled: 1,
      by_type: { report: 2, queue: 1, quiet: 1 }
    });
    assert.deepEqual(o.recoveries, {
      total: 3,
      counted: 2,
      by_case: { conflict: 1, paused: 1, "repeated-failure": 1 },
      by_unit: { "01": 1, "02": 2 }
    });
    const md = cli(
      "collect",
      "--project-dir",
      project,
      "--run-dir",
      dir,
      "--format",
      "md"
    );
    assert.equal(md.code, 0, md.stderr);
    assert.match(
      md.stdout,
      /- Orchestrator: 1 session\(s\), 0 subagent\(s\), output 0\.3k/
    );
    assert.match(md.stdout, /- Wake-ups: 2, events: 4 \(1 unhandled\)/);
    assert.match(md.stdout, /- Recoveries: 3 \(2 counted\)/);
  });

  test("usage errors exit 2", () => {
    assert.equal(cli("collect", "--bogus").code, 2);
    assert.equal(cli("collect", "--soft", "5", "--hard", "4").code, 2);
    assert.equal(cli("nope").code, 2);
    assert.equal(cli("collect", "--session", "missing").code, 1);
  });
});
