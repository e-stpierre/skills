// esp-orchestrate queue: what the units and the orchestrator raise outside
// their own work (a question, a bug, a risk), in one place.
//
// queue.jsonl holds one item per line, in its current state, and
// ask-orchestrator.md is the same queue for a reader, regenerated on each
// change. Several child sessions write at the same time, so every change reads,
// edits and replaces both files under the queue.jsonl lock. An item is never
// removed and its option letters never change meaning, so an ID or a letter
// given to the owner stays valid.
//
// Item statuses: open (the orchestrator has to look at it), waiting (the owner
// was asked), deferred and resolved.

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withLock } from "../lock.mjs";
import { now } from "../../runs.mjs";
import { runDirOf, stringOption } from "../ship/state.mjs";
import { OrchestrateError, readGraph, readState } from "./state.mjs";

export const QUEUE_COMMANDS = ["add", "list", "resolve", "defer"];
export const QUEUE_KINDS = [
  "question",
  "bug",
  "conflict",
  "failure",
  "risk",
  "research",
  "idea"
];
/** In reading order: what needs the owner first. */
export const QUEUE_STATUSES = ["waiting", "open", "deferred", "resolved"];
/** Who raises or answers an item, besides the units of the graph. */
export const ORCHESTRATOR = "orchestrator";
export const OWNER = "owner";

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const ITEM_ID = /^AO-([1-9]\d*)$/;
const LETTERS = "abcdefghijklmnopqrstuvwxyz";
const TITLE_MAX = 200;
const DETAIL_MAX = 1000;

export const queuePath = (dir) => join(dir, "queue.jsonl");
export const askPath = (dir) => join(dir, "ask-orchestrator.md");

const usage = (message) => new OrchestrateError(message, 2);
const numberOf = (item) => Number(ITEM_ID.exec(item.id)[1]);

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

/** The items of the queue, in the order they were raised. */
export function readQueue(dir) {
  const path = queuePath(dir);
  if (!existsSync(path)) return [];
  const items = [];
  for (const [i, line] of readFileSync(path, "utf8").split("\n").entries()) {
    if (line.trim() === "") continue;
    let item;
    try {
      item = JSON.parse(line);
    } catch (err) {
      throw new OrchestrateError(
        `${path}:${i + 1}: invalid JSON (${err.message})`
      );
    }
    if (!ITEM_ID.test(item?.id) || !QUEUE_STATUSES.includes(item.status))
      throw new OrchestrateError(`${path}:${i + 1}: not a queue item`);
    items.push(item);
  }
  return items;
}

/**
 * Change the queue under its lock and regenerate ask-orchestrator.md.
 * `fn(items, at)` edits the list in place; returns its result.
 */
export function updateQueue(dir, fn, env = process.env) {
  const path = queuePath(dir);
  return withLock(path, () => {
    const items = readQueue(dir);
    const result = fn(items, now(env).toISOString());
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(
      tmp,
      items.map((item) => `${JSON.stringify(item)}\n`).join(""),
      "utf8"
    );
    renameSync(tmp, path);
    writeFileSync(askPath(dir), renderQueue(items), "utf8");
    return result;
  });
}

/** Change one item under the queue lock; `fn(item, at)` edits it in place. */
export function updateItem(dir, id, fn, env = process.env) {
  return updateQueue(
    dir,
    (items, at) => {
      const item = items.find((i) => i.id === id);
      if (!item) throw new OrchestrateError(`No item ${id} in the queue`);
      fn(item, at);
      item.updated_at = at;
      return item;
    },
    env
  );
}

/** Waiting for the owner first, then open, deferred and resolved. */
export const inReadingOrder = (items) =>
  [...items].sort(
    (a, b) =>
      QUEUE_STATUSES.indexOf(a.status) - QUEUE_STATUSES.indexOf(b.status) ||
      numberOf(a) - numberOf(b)
  );

// ---------------------------------------------------------------------------
// ask-orchestrator.md
// ---------------------------------------------------------------------------

const SECTIONS = {
  waiting: "Waiting for the Owner",
  open: "Open",
  deferred: "Deferred",
  resolved: "Resolved"
};

const answerText = ({ option, option_text: chosen, text, by, at }) => {
  const choice = option ? `${option} (${chosen})` : null;
  return `${[choice, text].filter(Boolean).join(": ")} - ${by}, ${at}`;
};

function renderItem(item) {
  const lines = [`### ${item.id}: ${item.title}`, ""];
  const add = (name, value) => value && lines.push(`- **${name}**: ${value}`);
  add("Kind", item.kind);
  add(
    "Raised by",
    `${item.unit}, ${item.raised_at}${item.count > 1 ? ` (${item.count} times)` : ""}`
  );
  add("Blocks", item.blocks.join(", "));
  add("Detail", item.detail);
  if (item.evidence.length > 0) {
    lines.push("- **Evidence**:");
    for (const ref of item.evidence) lines.push(`  - ${ref}`);
  }
  if (item.options.length > 0) {
    lines.push("- **Options**:");
    for (const { key, text } of item.options) {
      const marks = [
        key === item.recommended && "recommended",
        key === item.default_applied && "applied by default"
      ].filter(Boolean);
      lines.push(
        `  - ${key}: ${text}${marks.length > 0 ? ` (${marks.join(", ")})` : ""}`
      );
    }
  }
  if (item.decided)
    add("Decision", `${item.decided.importance}, ${item.decided.action}`);
  if (item.status === "waiting" && item.options.length > 0)
    add(
      "Answer with",
      `${item.id}: ${item.options.map((o) => o.key).join(", ")}`
    );
  if (item.deferred)
    add(
      "Deferred",
      `${item.deferred.reason} - ${item.deferred.by}, ${item.deferred.at}`
    );
  for (const answer of item.earlier_answers)
    add("Earlier answer", answerText(answer));
  if (item.answer)
    add(
      item.status === "resolved" ? "Answer" : "Earlier answer",
      answerText(item.answer)
    );
  return lines.join("\n");
}

/** The readable queue (ask-orchestrator.md). */
export function renderQueue(items) {
  const parts = [
    "# Ask Orchestrator",
    "Generated from `queue.jsonl` on each change: edits here are lost."
  ];
  const ordered = inReadingOrder(items);
  for (const status of QUEUE_STATUSES) {
    const group = ordered.filter((item) => item.status === status);
    parts.push(`## ${SECTIONS[status]} (${group.length})`);
    parts.push(...(group.length > 0 ? group.map(renderItem) : ["None."]));
  }
  return `${parts.join("\n\n")}\n`;
}

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

const oneLine = (value) =>
  (stringOption(value) ?? "").replace(/\s+/g, " ").trim();

export function textOf(options, name, max) {
  const text = oneLine(options[name]);
  if (max && text.length > max)
    throw usage(
      `--${name} holds at most ${max} characters (got ${text.length}): put the rest in a file and give its path as --evidence`
    );
  return text || null;
}

export function required(options, name, command, max) {
  const text = textOf(options, name, max);
  if (!text) throw usage(`${command} needs --${name}`);
  return text;
}

/** An item ID given as `name`; fails on anything else. */
export function itemIdOf(value, name) {
  const id = oneLine(value);
  if (!ITEM_ID.test(id)) throw usage(`${name} expects an item ID (AO-<n>)`);
  return id;
}

/** The non-empty values of a repeatable option, without repeats. */
const listOf = (value) => [
  ...new Set([value ?? []].flat().map(oneLine).filter(Boolean))
];

const union = (a, b) => [...new Set([...a, ...b])];

/** Titles that differ only in case, spacing or final punctuation are equal. */
const sameText = (a, b) => {
  const plain = (s) => s.toLowerCase().replace(/[\s.!?]+$/, "");
  return plain(a) === plain(b);
};

/** Fails on a name that is neither a unit of the graph nor one of `others`. */
function checkNames(graph, names, option, others = []) {
  const units = graph?.units.map((u) => u.id);
  for (const name of names) {
    if (others.includes(name)) continue;
    if (units ? units.includes(name) : ID_PATTERN.test(name)) continue;
    const expected = [...others, units ? "a unit of the graph" : "a unit ID"];
    throw usage(`--${option} ${name}: expected ${expected.join(", ")}`);
  }
}

/** The choice with the given letter, or null when none is given. */
export function keyIn(choices, given, name) {
  if (given === null) return null;
  const found = choices.find((c) => c.key === given.toLowerCase());
  if (!found)
    throw usage(
      choices.length > 0
        ? `--${name} must be one of ${choices.map((c) => c.key).join(", ")}`
        : `--${name} needs an item with options (--choice)`
    );
  return found;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/** Read and check the `queue add` options before anything is written. */
function draftOf(options, graph) {
  const kind = required(options, "kind", "queue add");
  if (!QUEUE_KINDS.includes(kind))
    throw usage(`--kind must be one of ${QUEUE_KINDS.join(", ")}`);
  const unit = required(options, "unit", "queue add");
  checkNames(graph, [unit], "unit", [ORCHESTRATOR]);
  const blocks = listOf([options.blocks ?? []].flat().join(",").split(","));
  checkNames(graph, blocks, "blocks");
  const choices = listOf(options.choice);
  if (choices.length > LETTERS.length)
    throw usage(`An item holds at most ${LETTERS.length} options`);
  return {
    unit,
    kind,
    title: required(options, "title", "queue add", TITLE_MAX),
    detail: textOf(options, "detail", DETAIL_MAX),
    blocks,
    evidence: listOf(options.evidence),
    choices: choices.map((text, i) => ({ key: LETTERS[i], text })),
    recommended: textOf(options, "recommended"),
    applied: textOf(options, "default")
  };
}

/**
 * Add the choices of a draft to an item. Known options keep their letter and
 * new ones take the next letters. The letters of the draft count in its own
 * choices, or in those of the item when it gives none.
 */
function mergeOptions(item, draft) {
  const own = draft.choices.length > 0 ? draft.choices : item.options;
  const recommended = keyIn(own, draft.recommended, "recommended");
  const applied = keyIn(own, draft.applied, "default");
  for (const { text } of draft.choices) {
    if (item.options.some((o) => sameText(o.text, text))) continue;
    if (item.options.length === LETTERS.length)
      throw usage(`An item holds at most ${LETTERS.length} options`);
    item.options.push({ key: LETTERS[item.options.length], text });
  }
  const keyOf = (choice) =>
    item.options.find((o) => sameText(o.text, choice.text)).key;
  if (recommended) item.recommended = keyOf(recommended);
  if (applied) item.default_applied = keyOf(applied);
  if (item.options.length > 0 && !item.recommended)
    throw usage("--choice needs --recommended <letter>: a for the first one");
}

/**
 * queue add: raise an item. The same problem (same unit and title) updates its
 * item. It opens a resolved item again, since the problem came back, and a
 * deferred one when it now blocks another unit.
 */
export function addItem(dir, draft, env = process.env) {
  return updateQueue(
    dir,
    (items, at) => {
      let item = items.find(
        (i) => i.unit === draft.unit && sameText(i.title, draft.title)
      );
      let action = "updated";
      if (!item) {
        action = "added";
        item = {
          id: `AO-${Math.max(0, ...items.map(numberOf)) + 1}`,
          unit: draft.unit,
          kind: draft.kind,
          title: draft.title,
          detail: null,
          status: "open",
          blocks: [],
          evidence: [],
          options: [],
          recommended: null,
          default_applied: null,
          count: 0,
          raised_at: at,
          updated_at: at,
          deferred: null,
          answer: null,
          earlier_answers: []
        };
        items.push(item);
      }
      const blocks = union(item.blocks, draft.blocks);
      if (
        item.status === "resolved" ||
        (item.status === "deferred" && blocks.length > item.blocks.length)
      ) {
        action = "reopened";
        // The answer replaced the default, so only a new default counts.
        if (item.status === "resolved") item.default_applied = null;
        item.status = "open";
        item.deferred = null;
      }
      item.kind = draft.kind;
      item.detail = draft.detail ?? item.detail;
      item.blocks = blocks;
      item.evidence = union(item.evidence, draft.evidence);
      mergeOptions(item, draft);
      item.count += 1;
      item.updated_at = at;
      return { action, item };
    },
    env
  );
}

/** Resolve an item in place with an answer; an earlier answer is kept. */
export function recordAnswer(item, { choice, text, by, at }) {
  if (item.answer) item.earlier_answers.push(item.answer);
  item.status = "resolved";
  item.answer = {
    option: choice?.key ?? null,
    option_text: choice?.text ?? null,
    text,
    by,
    at
  };
}

/** Resolve an item; a resolved one is refused, so its answer is kept. */
export function resolveItem(dir, id, { option, text, by }, env = process.env) {
  return updateItem(
    dir,
    id,
    (item, at) => {
      refuseResolved(item);
      const choice = keyIn(item.options, option, "option");
      recordAnswer(item, { choice, text, by, at });
    },
    env
  );
}

export function refuseResolved(item) {
  if (item.status === "resolved")
    throw new OrchestrateError(
      `${item.id} is already resolved: ${answerText(item.answer)}`
    );
}

function listQueue(dir, options) {
  const status = textOf(options, "status");
  if (status && !QUEUE_STATUSES.includes(status))
    throw usage(`--status must be one of ${QUEUE_STATUSES.join(", ")}`);
  const unit = textOf(options, "unit");
  // A read under the lock never meets a file that is being replaced.
  const all = withLock(queuePath(dir), () => readQueue(dir));
  return {
    path: askPath(dir),
    counts: Object.fromEntries(
      QUEUE_STATUSES.map((s) => [s, all.filter((i) => i.status === s).length])
    ),
    items: inReadingOrder(all).filter(
      (i) => (!status || i.status === status) && (!unit || i.unit === unit)
    )
  };
}

/** queue add | list | resolve <id> | defer <id> --run-dir <path>. */
export function cmdQueue(args, options, env = process.env) {
  const [command] = args;
  if (!QUEUE_COMMANDS.includes(command))
    throw usage(`queue expects one of ${QUEUE_COMMANDS.join(", ")}`);
  const dir = runDirOf(options);
  // Also refuses the run directory of a unit, where nobody reads a queue.
  readState(dir);
  if (command === "list") return listQueue(dir, options);
  const graph = readGraph(dir);
  if (command === "add") return addItem(dir, draftOf(options, graph), env);

  const id = itemIdOf(args[1], `queue ${command}`);
  const by =
    textOf(options, "by") ?? (command === "defer" ? ORCHESTRATOR : null);
  if (!by)
    throw usage("queue resolve needs --by: owner, orchestrator or a unit");
  checkNames(graph, [by], "by", [OWNER, ORCHESTRATOR]);
  if (command === "defer") {
    const reason = required(options, "reason", "queue defer");
    const item = updateItem(
      dir,
      id,
      (target, at) => {
        refuseResolved(target);
        target.status = "deferred";
        target.deferred = { reason, by, at };
      },
      env
    );
    return { action: "deferred", item };
  }
  const option = textOf(options, "option");
  const text = textOf(options, "answer");
  if (!option && !text)
    throw usage("queue resolve needs --option <letter> or --answer <text>");
  return {
    action: "resolved",
    item: resolveItem(dir, id, { option, text, by }, env)
  };
}
