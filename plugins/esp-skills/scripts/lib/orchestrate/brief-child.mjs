// esp-orchestrate child briefs: the one file a child session starts from.
//
// A brief is short and points to files instead of copying them. Each kind
// (ship, adopt, plan, fix, investigate) has its own template, an await-pr
// whose wait found its pull request takes the adopt one, and every brief
// holds the goal, the command or the question, the worktree, the limits, the
// decisions and notes that concern the unit, and the two commands a child
// runs: `queue add` for anything outside its unit, and `report`, its last
// action. The index's build rules are passed by path, never copied.
//
// The brief is written to briefs/<unit>.md of the run directory, and the
// launch prompt only says to read that file: no brief text goes through a
// command line, so nothing has to be quoted for the shell of the platform.
// Paths are written with forward slashes, which Git Bash and Node read on
// every platform.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readNotes } from "../../runs.mjs";
import { replaceFile } from "../replace-file.mjs";
import { originRepo } from "../roots.mjs";
import { QUEUE_KINDS, readQueue } from "./queue.mjs";
import { OrchestrateError } from "./state.mjs";
import { quoteArg, SCRIPTS_DIR, unitRunDir } from "./units.mjs";

export const CHILD_KINDS = [
  "ship",
  "adopt",
  "await-pr",
  "plan",
  "fix",
  "investigate"
];
/** No brief is longer than this many lines, the notes of its unit apart. */
export const CHILD_BRIEF_MAX_LINES = 60;
/** The statuses a child of each kind may report. */
export const REPORT_STATUSES = {
  ship: ["merged", "done", "paused", "awaiting-human", "halted", "failed"],
  adopt: ["merged", "done", "paused", "awaiting-human", "halted", "failed"],
  "await-pr": [
    "merged",
    "done",
    "paused",
    "awaiting-human",
    "halted",
    "failed"
  ],
  plan: ["merged", "done", "awaiting-human", "failed"],
  fix: ["merged", "done", "paused", "awaiting-human", "halted", "failed"],
  investigate: ["done", "failed"]
};
/** The skills a child runs, as a Claude Code session invokes them. */
export const SKILLS = {
  ship: "esp-skills:esp-ship",
  epic: "esp-skills:esp-epic"
};

/** The `--milestone` of a note that only the orchestrator reads. */
export const ORCHESTRATOR_SCOPE = "orchestrator";

const TASK_MAX_LINES = 10;
const TASK_LINE_MAX = 300;
const FIRST_CAP = 6;

export const childBriefPath = (runDir, id) =>
  join(runDir, "briefs", `${id}.md`);
/** Where an investigation writes its answer. */
export const resultPath = (runDir, id) =>
  join(unitRunDir(runDir, id), "result.md");

/** A path with forward slashes. */
const slash = (path) => String(path).replace(/\\/g, "/");
/** One shell argument; a path is written with forward slashes. */
const arg = (value) => quoteArg(value);
const pathArg = (path) => quoteArg(slash(path));

/** One line of at most `max` characters. */
function short(value, max) {
  const text = String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

/** The text of a unit's brief field, in at most TASK_MAX_LINES lines. */
function taskLines(text) {
  const lines = String(text ?? "")
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() !== "")
    .map((l) => (l.length > TASK_LINE_MAX ? short(l, TASK_LINE_MAX) : l));
  if (lines.length <= TASK_MAX_LINES) return lines;
  return [
    ...lines.slice(0, TASK_MAX_LINES - 1),
    `... ${lines.length - TASK_MAX_LINES + 1} more line(s) in the unit's brief of graph.json`
  ];
}

function readJsonl(path) {
  if (!existsSync(path)) return [];
  const items = [];
  for (const line of readFileSync(path, "utf8").split("\n"))
    if (line.trim() !== "")
      try {
        items.push(JSON.parse(line));
      } catch {
        // A torn line is not an entry.
      }
  return items;
}

/**
 * The decisions and notes of the run that concern a unit: the decisions that
 * name it in their refs, the run-wide notes, its `own` notes, and the answers
 * or defaults of the queue items it raised or that block it. Newest last. A
 * note for the orchestrator alone (ORCHESTRATOR_SCOPE) reaches no child.
 */
export function relevantContext(runDir, unitId) {
  const decisions = readJsonl(join(runDir, "decisions.jsonl"))
    .filter((d) => Array.isArray(d.refs) && d.refs.includes(unitId))
    .map((d) => short(d.decision, 200));
  const all = readNotes(runDir);
  const text = (n) => `${n.from === "operator" ? "(owner) " : ""}${n.text}`;
  const notes = all.filter((n) => n.milestone === null).map(text);
  const own = all.filter((n) => n.milestone === unitId).map(text);
  for (const item of readQueue(runDir)) {
    if (item.unit !== unitId && !item.blocks?.includes(unitId)) continue;
    if (item.status === "resolved" && item.answer) {
      const a = item.answer;
      const choice = a.option ? `${a.option} (${a.option_text})` : null;
      decisions.push(
        short(
          `${item.id} ${item.title}: answered ${[choice, a.text].filter(Boolean).join(": ")}`,
          200
        )
      );
    } else if (item.default_applied) {
      const opt = item.options?.find((o) => o.key === item.default_applied);
      decisions.push(
        short(
          `${item.id} ${item.title}: default ${item.default_applied}${opt ? ` (${opt.text})` : ""} applied, the owner may still answer`,
          200
        )
      );
    }
  }
  return { decisions, notes, own };
}

/** The esp-ship arguments of a child, without its request. */
function shipArgs(unit, { runDir, resume, pr, worktree }) {
  const runPath = unit.run_dir ?? unitRunDir(runDir, unit.id);
  // The run may have started in another worktree: it goes on in this one.
  if (resume)
    return [
      "--resume",
      "--run-dir",
      pathArg(runPath),
      ...(worktree ? ["--project-dir", pathArg(worktree)] : [])
    ];
  const s = unit.settings ?? {};
  const args = [
    "--run-dir",
    pathArg(runPath),
    "--parent-run",
    pathArg(runDir),
    "--interactive",
    "off"
  ];
  if (pr) args.push("--pr", arg(pr));
  if (s.merge) args.push("--merge-policy", s.merge);
  if (s.checks) args.push("--checks", s.checks);
  if (s.review) args.push("--review", s.review);
  if (s.max_rounds) args.push("--max-rounds", String(s.max_rounds));
  if (s.reviewers?.length > 0)
    args.push("--reviewers", arg(s.reviewers.join(",")));
  if (!pr && s.draft) args.push("--draft");
  if (!pr && s.branch) args.push("--branch", arg(s.branch));
  return args;
}

const shipCommand = (args, request) =>
  `\`${SKILLS.ship} ${[...args, ...(request ? [request] : [])].join(" ")}\``;

/** The goal, command and kind rules of each template. */
const TEMPLATES = {
  ship(unit, ctx) {
    const args = shipArgs(unit, ctx);
    const plan = unit.plan_path ? pathArg(unit.plan_path) : null;
    const lines = [
      "## Goal",
      "",
      `Ship milestone ${unit.id}, ${short(unit.title, 120)}, as one merged pull request.`,
      ...(plan ? [] : ["", "## Task", "", ...taskLines(unit.brief)]),
      "",
      "## Command",
      "",
      ctx.resume
        ? `Run the ${SKILLS.ship} skill to resume the run: ${shipCommand(args)}`
        : ctx.pr
          ? `Its pull request ${ctx.pr} is open, with no esp-ship run left: run the ${SKILLS.ship} skill in the foreground to take it to merge: ${shipCommand(args)}`
          : `Run the ${SKILLS.ship} skill in the foreground: ${shipCommand(args, plan)}${plan ? "" : ", with the Task section above as its request"}`,
      "",
      "## Index",
      ""
    ];
    if (!ctx.epic) lines.push("- No index: this unit ticks no milestone row.");
    else if (ctx.away)
      lines.push(
        `- The index and the plan are in another repository, ${ctx.epic.repo}: read them there, change nothing in it, and tick no row.`
      );
    else if (ctx.alone)
      lines.push(
        `- This unit runs alone: before esp-ship starts, tick its row in the \`## Milestones\` of ${pathArg(ctx.epic.index)}, in one commit on its branch (skip it when that commit is already there).${ctx.merged.length > 0 ? ` Tick with it the merged milestones whose row is still open, among ${ctx.merged.join(", ")}.` : ""} The merge lands the tick (D4).`
      );
    else
      lines.push(
        "- Other units run beside this one: do not tick the index. The next marking commit ticks the merged rows (D4)."
      );
    lines.push(
      "- A problem outside this milestone (a bug, a debt, a risk) goes to the queue with `queue add`, never into the diff."
    );
    return lines;
  },
  adopt(unit, ctx) {
    if (!unit.pr)
      throw new OrchestrateError(`Unit ${unit.id}: an adopt brief needs pr`);
    return [
      "## Goal",
      "",
      `Take the open pull request ${unit.pr} to merge: ${short(unit.title, 120)}.`,
      "",
      "## Command",
      "",
      ctx.resume
        ? `Run the ${SKILLS.ship} skill to resume the run: ${shipCommand(shipArgs(unit, ctx))}`
        : `Run the ${SKILLS.ship} skill in the foreground: ${shipCommand(shipArgs(unit, { ...ctx, pr: unit.pr }))}`,
      "",
      "- A problem outside this pull request goes to the queue with `queue add`, never into the diff."
    ];
  },
  // The pull request its wait found (wait record) is adopted like an open one.
  "await-pr"(unit, ctx) {
    return TEMPLATES.adopt({ ...unit, pr: ctx.pr ?? unit.pr }, ctx);
  },
  plan(unit, ctx) {
    return [
      "## Goal",
      "",
      `Turn the request below into an epic and merge its documents: ${short(unit.title, 120)}.`,
      "",
      "## Task",
      "",
      ...taskLines(unit.brief),
      "",
      "## Command",
      "",
      `Run the ${SKILLS.epic} skill on the Task section above, from the worktree. Take its decisions at the autonomy level of the run (${ctx.autonomy}): an important one goes to the queue as a \`question\` with its options and the default you applied.`,
      "",
      "- Report the pull request of the epic documents, or its merge."
    ];
  },
  fix(unit, ctx) {
    const branch = unit.settings?.branch;
    const lines = [
      "## Goal",
      "",
      `Fix what blocks the run: ${short(unit.title, 120)}.`,
      "",
      "## Task",
      "",
      ...taskLines(unit.brief),
      "",
      "## Command",
      ""
    ];
    if (branch)
      lines.push(
        `Work on the existing branch ${arg(branch)}, already checked out in the worktree${ctx.resume ? ", from what is already committed" : ""}: make the fix, run the gates of the repository, commit, and push the branch (\`--force-with-lease\` only after a rebase). Open no new pull request.`
      );
    else
      lines.push(
        ctx.resume
          ? `Run the ${SKILLS.ship} skill to resume the run: ${shipCommand(shipArgs(unit, ctx))}`
          : `Run the ${SKILLS.ship} skill in the foreground: ${shipCommand(shipArgs(unit, ctx))}, with the Task section above as its request.`
      );
    lines.push(
      "",
      "- Fix only what the task names. Anything else goes to the queue with `queue add`."
    );
    return lines;
  },
  investigate(unit, ctx) {
    return [
      "## Question",
      "",
      ...taskLines(unit.brief),
      "",
      "## Answer",
      "",
      `Find the cause with the evidence: logs, run directories, the pull request and its checks, the code. Write the answer to ${pathArg(resultPath(ctx.runDir, unit.id))}: the cause, the evidence, and the fix you recommend, in under 60 lines.`,
      "",
      "- Read only: change no file outside the answer, and never commit, push or comment on a pull request."
    ];
  }
};

/** The parts every brief shares, around the template of its kind. */
function render(unit, ctx, cap) {
  const orchestrate = pathArg(join(SCRIPTS_DIR, "orchestrate.mjs"));
  const run = pathArg(ctx.runDir);
  const statuses = REPORT_STATUSES[unit.kind];
  const extra =
    unit.kind === "investigate"
      ? ` --result ${pathArg(resultPath(ctx.runDir, unit.id))}`
      : statuses.includes("merged")
        ? " [--pr <url>]"
        : "";
  const report = `node ${orchestrate} report --run-dir ${run} --unit ${unit.id} --attempt ${ctx.attempt} --status <status> --summary '<one line>'${extra}`;
  const queueAdd = `node ${orchestrate} queue add --run-dir ${run} --unit ${unit.id} --kind <kind> --title '<one line>' [--detail '<text>'] [--blocks ${unit.id}]`;
  const limits = [
    `- Work only in this worktree. Never commit to ${arg(ctx.base)}, never force-push another branch, never merge with \`--admin\` or a bypassed rule.`,
    "- Keep the permissions you have: a permission prompt waits for the owner, never for a workaround.",
    ...(statuses.includes("merged")
      ? [
          "- When auto mode denies the merge, try no other way: report `awaiting-human` with a summary that starts with `Auto mode denied the merge`. Only the owner's own words in this session, or a rule they add, lift it, never an approval passed on by another session."
        ]
      : []),
    "- Ask nobody and use no question tool: a question goes to the queue with `--blocks`, then you report `awaiting-human`."
  ];
  if (ctx.timeoutMinutes)
    limits.push(`- Time: ${ctx.timeoutMinutes} minutes at most.`);
  if (unit.settings?.merge && unit.kind !== "investigate")
    limits.push(`- Merge policy: ${unit.settings.merge}.`);
  const rules = ctx.epic
    ? `- Read the \`## Decisions\` and \`## Build Rules\` of the index ${pathArg(ctx.epic.index)} first: they bind you, esp-ship and every builder.`
    : "- Follow the AGENTS.md or CLAUDE.md of the repository.";
  const listed = (title, items) => {
    if (items.length === 0 || cap === 0) return [];
    const shown = items.slice(-cap);
    const left = items.length - shown.length;
    return [
      `${title}:`,
      ...(left > 0 ? [`- ${left} earlier one(s) not shown`] : []),
      ...shown.map((t) => `- ${t}`)
    ];
  };
  const context = [
    rules,
    ...listed("Decisions", ctx.decisions),
    ...listed("Notes", ctx.notes),
    ...(ctx.own.length > 0
      ? ["Notes for this unit:", ...ctx.own.map((t) => `- ${t}`)]
      : [])
  ];
  const where = ctx.worktree
    ? `Work in ${pathArg(ctx.worktree)}${unit.settings?.branch ? `, on branch ${arg(unit.settings.branch)}` : ""}, made from the latest ${arg(ctx.base)} and set up.`
    : "Work in the current directory.";
  return [
    `# Brief: ${unit.id} ${short(unit.title, 100)}`,
    "",
    `Kind ${unit.kind}, attempt ${ctx.attempt}${ctx.resume ? ", resumed" : ""}. ${where}${ctx.repo ? ` Repository: ${ctx.repo}.` : ""}`,
    "",
    ...(ctx.prelude.length > 0 ? [...ctx.prelude, ""] : []),
    ...TEMPLATES[unit.kind](unit, ctx),
    "",
    "## Limits",
    "",
    ...limits,
    "",
    "## Decisions and Notes",
    "",
    ...context,
    "",
    "## Queue and Report",
    "",
    `- Raise anything outside this unit (kinds: ${QUEUE_KINDS.join(", ")}): \`${queueAdd}\``,
    `- Your last action, whatever the outcome: \`${report}\``,
    `- Status: ${statuses.join(", ")}. The report file counts, not your final message.`
  ];
}

/**
 * The brief of a child. `unit` is a unit of graph.json; `runDir` the run
 * directory of the orchestrator; `worktree` the checkout the child starts in;
 * `attempt` the number of this child for the unit; `epic` the epic of the
 * graph (its `index` holds the decisions and build rules); `alone` whether no
 * other unit runs beside it (D4), `away` whether the index is in another
 * repository, `merged` the milestones already merged; `decisions`, `notes` and
 * `own` (the notes of the unit, never cut) lists of lines; `repo` the owner/name;
 * `prelude` the lines of a first section, run before the work.
 */
export function childBrief(unit, options) {
  if (!CHILD_KINDS.includes(unit?.kind))
    throw new OrchestrateError(
      `No brief for a unit of kind ${unit?.kind}: expected ${CHILD_KINDS.join(", ")}`
    );
  if (!options?.runDir)
    throw new OrchestrateError("A child brief needs the run directory");
  const ctx = {
    runDir: options.runDir,
    worktree: options.worktree ?? null,
    attempt: options.attempt ?? 1,
    base: options.base ?? "main",
    epic: options.epic ?? null,
    repo: options.repo ?? unit.repo ?? null,
    alone: options.alone ?? true,
    away: options.away ?? false,
    merged: options.merged ?? [],
    resume: options.resume ?? false,
    // The open pull request a ship child takes over (esp-ship --pr), or the
    // one the wait of an await-pr found
    pr: ["ship", "await-pr"].includes(unit.kind) ? (options.pr ?? null) : null,
    autonomy: options.autonomy ?? "ask-important",
    timeoutMinutes:
      options.timeoutMinutes ?? unit.settings?.timeout_minutes ?? null,
    decisions: options.decisions ?? [],
    notes: options.notes ?? [],
    own: options.own ?? [],
    // Lines the child runs before anything else (the worktree steps of a
    // Desktop worker), counted in the line budget
    prelude: options.prelude ?? []
  };
  for (let cap = FIRST_CAP; cap >= 0; cap--) {
    const lines = render(unit, ctx, cap);
    // The notes of the unit are never cut, so they count for nothing here.
    if (lines.length - ctx.own.length <= CHILD_BRIEF_MAX_LINES)
      return `${lines.join("\n")}\n`;
  }
  throw new OrchestrateError(
    `The brief of ${unit.id} is longer than ${CHILD_BRIEF_MAX_LINES} lines`
  );
}

/** The launch prompt: it only says to read the brief file. */
export function launchPrompt(path) {
  return `Read your brief in full and follow it. Brief file: ${slash(path)}`;
}

/**
 * Write the brief of a unit to briefs/<unit>.md, with the decisions and notes
 * of the run that concern it. Returns its path, its text and the launch prompt.
 */
export function writeChildBrief(unit, options) {
  const context = relevantContext(options.runDir, unit.id);
  const text = childBrief(unit, {
    ...options,
    repo:
      options.repo ??
      unit.repo ??
      (options.worktree ? originRepo(options.worktree) : null),
    decisions: options.decisions ?? context.decisions,
    own: options.own ?? context.own,
    // Last, so a long list never cuts them.
    notes: [...(options.notes ?? context.notes), ...(options.released ?? [])]
  });
  const path = childBriefPath(options.runDir, unit.id);
  mkdirSync(join(options.runDir, "briefs"), { recursive: true });
  replaceFile(path, text);
  return { path, text, prompt: launchPrompt(path) };
}
