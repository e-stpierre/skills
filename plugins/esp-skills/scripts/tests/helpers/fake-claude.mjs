#!/usr/bin/env node
// Fake Claude Code CLI for the orchestrator launcher tests, used through
// ESP_CLAUDE_CMD='["node", "<this file>"]'.
//
// ESP_FAKE_CLAUDE (a JSON file path) scripts the behavior:
//   {
//     "record": "path",          // append { argv, cwd } per call (JSON lines)
//     "sessions": "path",        // JSON list kept by the fake: what
//                                // `agents --json --all` prints. --bg adds a
//                                // working session, stop marks it done
//     "start": {
//       "id": "a1b2c3d4",        // the short ID --bg prints
//       "untrusted": false,      // refuse like a folder nobody trusted
//       "exit_code": 0,
//       "stderr": "text"
//     },
//     "agents": { "exit_code": 0, "stdout": "text" },  // replaces the list
//     "auto_mode": { "exit_code": 0, "stdout": "text" },  // auto-mode config
//     "stop": { "exit_code": 0, "stderr": "text" }
//   }

import {
  appendFileSync,
  existsSync,
  readFileSync,
  writeFileSync
} from "node:fs";

const scenario = process.env.ESP_FAKE_CLAUDE
  ? JSON.parse(readFileSync(process.env.ESP_FAKE_CLAUDE, "utf8"))
  : {};
const argv = process.argv.slice(2);

if (scenario.record)
  appendFileSync(
    scenario.record,
    `${JSON.stringify({ argv, cwd: process.cwd() })}\n`
  );

const readSessions = () =>
  scenario.sessions && existsSync(scenario.sessions)
    ? JSON.parse(readFileSync(scenario.sessions, "utf8"))
    : [];
const writeSessions = (list) => {
  if (scenario.sessions)
    writeFileSync(scenario.sessions, JSON.stringify(list, null, 2));
};

function flag(name) {
  const i = argv.indexOf(name);
  return i === -1 ? undefined : argv[i + 1];
}

if (argv[0] === "agents") {
  const agents = scenario.agents ?? {};
  if (agents.stdout !== undefined) process.stdout.write(agents.stdout);
  else process.stdout.write(JSON.stringify(readSessions(), null, 2));
  process.exit(agents.exit_code ?? 0);
}

if (argv[0] === "auto-mode") {
  process.stdout.write(scenario.auto_mode?.stdout ?? "");
  process.exit(scenario.auto_mode?.exit_code ?? 0);
}

if (argv[0] === "stop" || argv[0] === "kill") {
  const stop = scenario.stop ?? {};
  if (stop.exit_code) {
    process.stderr.write(`${stop.stderr ?? "stop failed"}\n`);
    process.exit(stop.exit_code);
  }
  const list = readSessions();
  const session = list.find((s) => s.id === argv[1]);
  if (!session) {
    process.stderr.write(`No session found: ${argv[1]}\n`);
    process.exit(1);
  }
  session.state = "done";
  delete session.status;
  writeSessions(list);
  process.stdout.write(`Stopped ${argv[1]}\n`);
  process.exit(0);
}

if (argv.includes("--bg")) {
  const start = scenario.start ?? {};
  if (start.untrusted) {
    process.stderr.write(
      `Error: Workspace not trusted. Run \`claude\` in ${process.cwd()} once and accept the trust prompt.\n`
    );
    process.exit(1);
  }
  if (start.exit_code) {
    process.stderr.write(`${start.stderr ?? "failed"}\n`);
    process.exit(start.exit_code);
  }
  const id = start.id ?? "a1b2c3d4";
  const list = readSessions();
  list.push({
    id,
    cwd: process.cwd(),
    kind: "background",
    startedAt: 1,
    sessionId: `${id}-0000-4000-8000-000000000000`,
    name: flag("--name") ?? null,
    state: "working"
  });
  writeSessions(list);
  process.stdout.write(`Started background session ${id}\n`);
  process.exit(0);
}

process.stderr.write(`fake claude: unsupported command ${argv.join(" ")}\n`);
process.exit(2);
