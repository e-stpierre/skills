// esp-orchestrate epic reader: the index of an epic (see loop-plan.md) becomes
// a task graph, with no model involved.
//
// Three steps, so a later command can take only what it needs:
// - parseEpic reads the index and the plans it links, and nothing else
// - epicGraph turns them into a graph (see graph.mjs): one `ship` unit per
//   checklist row with a plan, one `gate` unit per row without one
// - unitStates gives the state of each unit, from GitHub and from the fixed
//   run directory of the milestone. A ticked row never means merged: only a
//   gate, which the owner ticks, is read from the checklist
// readEpic runs the three. Nothing here writes, except cmdIntakeEpic with
// --record.
//
// A row of `## Milestones` is `- [ ] [05 Title](05_slug.md) (needs 01, 03)` or
// `- [ ] 05 Title: \`05_slug.md\` (needs all)`. Every row that cannot be read
// is an error with its line: a milestone is never skipped in silence.
//
// The optional `## Parallel Work` section holds the mode and the exclusive
// resources of each milestone:
//
//   **Mode**: `auto`
//
//   - 03: gpu
//   - 05, 06: shared database, port 5173
//
// The optional `## Repositories` section gives the milestones of other
// repositories; one it does not list belongs to the repository of the index:
//
//   - `acme/kitchen-lib`: 01, 02
//
// When a milestone needs one of another repository that sets `release` in its
// config, a `release` unit (release.mjs) goes between the two.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { expandHome, findRepoRoot, loadConfig } from "../../config.mjs";
import { parseTaskList } from "../../plan.mjs";
import { now, slugify } from "../../runs.mjs";
import { runsRootOf } from "../roots.mjs";
import { configOf, runDirOf, stringOption } from "../ship/state.mjs";
import {
  GRAPH_MODES,
  isAway,
  nextUnit,
  normalizeUnit,
  originOf,
  recordGraph,
  REPO_PATTERN,
  resolveRepos,
  topoOrder,
  validateGraph
} from "./graph.mjs";
import { MERGE_POLICIES, OrchestrateError, readState } from "./state.mjs";

/** The state of a `ship` unit, of a `gate`, then of a `release` no unit needs. */
export const UNIT_STATES = [
  "merged",
  "open-pr",
  "resumable",
  "not-started",
  "opened",
  "closed",
  "used"
];
const LANDED_STATES = new Set(["merged", "opened", "used"]);
export const isLanded = (state) => LANDED_STATES.has(state);

const PR_FIELDS =
  "number,url,state,headRefName,baseRefName,mergedAt,mergeCommit,isCrossRepository";
/** Pull requests read at once; past it, the missing branches are read one by one. */
const PR_LIMIT = 500;

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

const FRONTMATTER = /^---\r?\n[\s\S]*?\r?\n---\r?(?:\n|$)/;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/;
const ROW = /^(?:[-*+]|\d+[.)])\s+\[([ xX~/-])\]\s+(\S.*)$/;
/** Anything that looks like a checkbox, well formed or not. */
const CHECKBOX_LIKE =
  /^\s*(?:(?:[-*+]|\d+[.)])\s*)?\[[ xX~/-]{0,3}\](?![(\[:])/;
/** A numbered plan document, as a link target or in backticks. */
const PLAN_REF =
  /(?:\]\(|`)((?:[^()`\s]*\/)?\d{1,3}[a-z]?[_-][^()`\s/]*\.md(?:#[^()`\s]*)?)[)`]/;
const LEADING_LINK = /^\[((?:[^[\]]|\[[^\]]*\])*)\]\(([^()\s]+)\)/;
const LEADING_ID = /^M?(\d{1,3}[a-z]?)(?=[\s:.)-]|$)/;
const ID_TOKEN = /^M?(\d{1,3}[a-z]?)$/;
const FILE_ID = /^(\d{1,3}[a-z]?)[_-]/;

/** Lines of a document, without its frontmatter, comments and code fences. */
function readLines(text) {
  const blank = (m) => m.replace(/[^\n]/g, "");
  let fence = false;
  return text
    .replace(/^\uFEFF/, "")
    .replace(FRONTMATTER, blank)
    .replace(/<!--[\s\S]*?-->/g, blank)
    .split(/\r?\n/)
    .map((raw, i) => {
      const toggles = /^\s*(?:```|~~~)/.test(raw);
      if (toggles) fence = !fence;
      const value = fence || toggles ? "" : raw;
      const h = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(value);
      return {
        text: value,
        line: i + 1,
        level: h ? h[1].length : 0,
        heading: h ? h[2] : null
      };
    });
}

/** The lines below the first heading matching `name`, its subsections included. */
function sectionOf(lines, name) {
  const start = lines.findIndex((l) => l.level > 0 && name.test(l.heading));
  if (start === -1) return null;
  const { level } = lines[start];
  const length = lines
    .slice(start + 1)
    .findIndex((l) => l.level > 0 && l.level <= level);
  return lines.slice(start + 1, length === -1 ? undefined : start + 1 + length);
}

/** Blocks of text: each paragraph or list item joined on one line. */
function blocksOf(lines) {
  const out = [];
  let block = null;
  for (const l of lines) {
    if (l.level > 0 || l.text.trim() === "") block = null;
    else if (!block || LIST_ITEM.test(l.text) || /^\s*\|/.test(l.text)) {
      block = { line: l.line, text: l.text.trimEnd() };
      out.push(block);
    } else block.text += ` ${l.text.trim()}`;
  }
  return out;
}

/** `05b` and `5b` name the same milestone. */
const idKey = (id) => id.replace(/^0+(?=\d)/, "");

// ---------------------------------------------------------------------------
// Checklist rows
// ---------------------------------------------------------------------------

/** The IDs of a `(needs ...)`, `"all"`, or null when the row has none. */
function parseNeeds(text, isGate, fail) {
  const plain = text
    .replace(/\[(?:[^[\]]|\[[^\]]*\])*\]\([^()\s]+\)/g, "")
    .replace(/`[^`]*`/g, "");
  const ids = [];
  let found = false;
  for (const [, group] of plain.matchAll(/\(([^()]*)\)/g)) {
    const needs = /\bneeds?\b:?\s*(.*)$/i.exec(group);
    if (!needs) {
      if (
        !isGate &&
        /\b(?:after|requires?|depends\s+on|blocked\s+by)\b.*\d/i.test(group)
      )
        fail(`unreadable dependency "(${group})": write (needs <numbers>)`);
      continue;
    }
    found = true;
    const tokens = needs[1].split(/\s*(?:[,;&]|\band\b)\s*/).filter(Boolean);
    if (tokens.length === 0) fail("(needs) names no milestone");
    for (const token of tokens) {
      const m = ID_TOKEN.exec(token);
      if (/^all$/i.test(token)) ids.push("all");
      else if (m) ids.push(m[1]);
      else
        fail(
          `unreadable dependency "${token}": expected milestone numbers or all`
        );
    }
  }
  if (/\bneeds?\s+(?:M?\d|all\b)/i.test(plain.replace(/\([^()]*\)/g, "")))
    fail("dependencies go in parentheses: (needs <numbers>)");
  return found ? ids : null;
}

/**
 * One checklist row: { line, ticked, id, title, plan, needs, text }. `plan` is
 * the link of its document, or null for a gate, whose `id` may be null.
 */
function parseRow({ line, text }, fail) {
  const m = ROW.exec(text);
  if (!m) {
    fail(
      /^\s+/.test(text)
        ? "nested checkbox: every milestone is a top-level row"
        : "unreadable row: expected - [ ] [<number> <title>](<plan>.md)"
    );
    return null;
  }
  const row = { line, ticked: /[xX]/.test(m[1]), text: m[2].trim() };
  const plain = row.text.replace(/^\*\*(.+?)\*\*/, "$1");
  const link = LEADING_LINK.exec(plain);
  const label = (link ? link[1] : plain).trim();
  const id = LEADING_ID.exec(label)?.[1] ?? null;
  const ref = PLAN_REF.exec(plain)?.[1] ?? null;
  const bold = row.text.startsWith("**");
  const target = link ? link[2] : id || !bold ? ref : null;
  const plan = target?.replace(/#.*$/, "") ?? null;
  if (link && !/\.md$/i.test(plan)) {
    fail(`${link[2]} is not a plan document (.md)`);
    return null;
  }
  const fileId = plan ? (FILE_ID.exec(basename(plan))?.[1] ?? null) : null;
  if (plan && !link && !id) {
    fail(`the row links the plan ${plan} but starts with no milestone number`);
    return null;
  }
  if (plan && !id && !fileId) {
    fail("the milestone has no number");
    return null;
  }
  if (id && fileId && idKey(id) !== idKey(fileId)) {
    fail(`milestone ${id} links the plan of ${fileId} (${plan})`);
    return null;
  }
  const bare = id ? label.replace(LEADING_ID, "") : label;
  const title = (
    link
      ? bare
      : plan
        ? bare.slice(0, bare.search(/\[|`|\(/))
        : bold
          ? /^\*\*(.+?)\*\*/.exec(row.text)[1].replace(LEADING_ID, "")
          : bare.replace(/\s*\([^()]*\)\s*$/, "").split(/:\s/)[0]
  )
    .replace(/^[\s:.)-]+|[\s:-]+$/g, "")
    .trim();
  return {
    ...row,
    id: fileId ?? id,
    title: title || fileId || id || row.text,
    plan,
    needs: parseNeeds(row.text, !plan, fail)
  };
}

/** Give every gate with no number an ID from its title. */
function nameGates(rows) {
  const used = new Set(rows.map((r) => r.id).filter(Boolean));
  for (const row of rows) {
    if (row.id) continue;
    let base = "gate";
    try {
      base = slugify(row.title);
    } catch {
      // A title with no letter or digit keeps the generic name.
    }
    row.id = base;
    for (let n = 2; used.has(row.id); n++) row.id = `${base}-${n}`;
    used.add(row.id);
  }
}

/** The rows of the checklist, in order, with their dependencies as IDs. */
function parseChecklist(lines, failAt) {
  const section = sectionOf(lines, /^milestones\b/i);
  if (!section) {
    failAt(1, "no ## Milestones section");
    return [];
  }
  const inside = new Set(section);
  for (const l of lines)
    if (!inside.has(l) && CHECKBOX_LIKE.test(l.text) && PLAN_REF.test(l.text))
      failAt(l.line, "milestone row outside the ## Milestones section");
  const rows = [];
  for (const block of blocksOf(section)) {
    if (CHECKBOX_LIKE.test(block.text)) {
      const row = parseRow(block, (message) => failAt(block.line, message));
      if (row) rows.push(row);
    } else {
      const item = /^\S/.test(block.text) && LIST_ITEM.exec(block.text);
      if (
        (item && /^(?:\*\*)?(?:\[?M?0\d|\[?M\d)/.test(item[1])) ||
        ((item || /^\s*\|/.test(block.text)) && PLAN_REF.test(block.text))
      )
        failAt(block.line, "milestone row with no checkbox");
    }
  }
  nameGates(rows);
  const byKey = new Map();
  for (const row of rows) {
    const other = byKey.get(idKey(row.id));
    if (other)
      failAt(row.line, `milestone ${row.id} is already on line ${other.line}`);
    else byKey.set(idKey(row.id), row);
  }
  const gates = [];
  rows.forEach((row, i) => {
    const earlier = rows.slice(0, i).map((r) => r.id);
    const needs = [];
    // A gate stops the checklist where it stands, so it waits on every row
    // above it unless it names its own dependencies.
    for (const ref of row.needs ?? (row.plan ? [] : ["all"])) {
      if (ref === "all") {
        needs.push(...earlier);
        continue;
      }
      const target = byKey.get(idKey(ref));
      if (!target) failAt(row.line, `needs unknown milestone ${ref}`);
      else if (target === row)
        failAt(row.line, `milestone ${row.id} needs itself`);
      else needs.push(target.id);
    }
    row.depends_on = [...new Set([...needs, ...gates])];
    if (!row.plan) gates.push(row.id);
  });
  if (rows.length === 0)
    failAt(1, "the ## Milestones section has no checklist row");
  return rows;
}

// ---------------------------------------------------------------------------
// Parallel work
// ---------------------------------------------------------------------------

const NEGATED = /\b(?:not|never|cannot|no longer)\b|n't\b/i;
const ORDER_RULES = [
  /\bstrictly\s+(?:sequential|in\s+(?:\w+\s+)?order|one\s+(?:at\s+a\s+time|after))/i,
  /\bin\s+strict\s+(?:\w+\s+)?order\b/i,
  /\border\b.*\bone\s+at\s+a\s+time\b/i
];
const PREVIOUS_FIRST =
  /\bno\s+milestone\s+starts?\s+(?:before|until)\s+the\s+previous\b/i;

/** The line where the index says its milestones run strictly in order, or null. */
function sequentialLine(lines) {
  for (const block of blocksOf(lines))
    for (const sentence of block.text.split(/(?<=[.!?:;])\s+/)) {
      if (PREVIOUS_FIRST.test(sentence)) return block.line;
      if (!/\b(?:milestones?|epic|loop|checklist)\b/i.test(sentence)) continue;
      for (const rule of ORDER_RULES) {
        const m = rule.exec(sentence);
        if (m && !NEGATED.test(sentence.slice(0, m.index))) return block.line;
      }
    }
  return null;
}

/** { mode, mode_line, resources }: the mode, where it was read (null: default). */
function parseParallelWork(lines, rows, failAt) {
  const resources = new Map();
  const ships = new Map(
    rows.filter((r) => r.plan).map((r) => [idKey(r.id), r.id])
  );
  let mode = null;
  let modeLine = null;
  for (const { line, text } of blocksOf(
    sectionOf(lines, /^parallel work$/i) ?? []
  )) {
    const given = /^\s*(?:[-*+]\s+)?\*\*Mode:?\*\*:?\s*(.*)$/i.exec(text);
    if (given) {
      const value = /^`?([a-z]+)`?(?=[\s.,:;(]|$)/i.exec(given[1])?.[1];
      if (!GRAPH_MODES.includes(value?.toLowerCase()))
        failAt(line, `the mode must be one of ${GRAPH_MODES.join(", ")}`);
      else if (mode) failAt(line, `the mode is already on line ${modeLine}`);
      else {
        mode = value.toLowerCase();
        modeLine = line;
      }
      continue;
    }
    const item = LIST_ITEM.exec(text)?.[1];
    if (item === undefined && !/^\s*\|/.test(text)) continue;
    const m = /^([^:]+):\s*(\S.*)$/.exec((item ?? "").replace(/\*\*/g, ""));
    const ids = m?.[1]
      .split(/\s*(?:[,&]|\band\b)\s*/)
      .filter(Boolean)
      .map((t) => ID_TOKEN.exec(t.trim())?.[1]);
    if (!ids || ids.some((id) => !id)) {
      failAt(line, "unreadable resources: expected - <numbers>: <resources>");
      continue;
    }
    const names = m[2]
      .split(",")
      .map((n) => n.replace(/`/g, "").trim().replace(/\.$/, "").toLowerCase())
      .filter(Boolean);
    for (const id of ids) {
      const ship = ships.get(idKey(id));
      if (!ship) failAt(line, `resources of unknown milestone ${id}`);
      else
        resources.set(ship, [
          ...new Set([...(resources.get(ship) ?? []), ...names])
        ]);
    }
  }
  if (!mode) {
    modeLine = sequentialLine(lines);
    mode = modeLine ? "sequential" : "auto";
  }
  return { mode, mode_line: modeLine, resources };
}

// ---------------------------------------------------------------------------
// Repositories
// ---------------------------------------------------------------------------

/** Milestone ID -> owner/name, for the rows of `## Repositories`. */
function parseRepositories(lines, rows, failAt) {
  const repos = new Map();
  const ships = new Map(
    rows.filter((r) => r.plan).map((r) => [idKey(r.id), r.id])
  );
  for (const { line, text } of blocksOf(
    sectionOf(lines, /^repositories$/i) ?? []
  )) {
    const item = LIST_ITEM.exec(text)?.[1];
    if (item === undefined) continue;
    const m = /^`?([^\s`:]+)`?:\s*(\S.*)$/.exec(item.replace(/\*\*/g, ""));
    const ids = m?.[2]
      .replace(/\.$/, "")
      .split(/\s*(?:[,&]|\band\b)\s*/)
      .filter(Boolean)
      .map((t) => ID_TOKEN.exec(t.trim())?.[1]);
    if (!ids || ids.some((id) => !id) || !REPO_PATTERN.test(m[1])) {
      failAt(
        line,
        "unreadable repository: expected - `<owner>/<name>`: <numbers>"
      );
      continue;
    }
    for (const id of ids) {
      const ship = ships.get(idKey(id));
      if (!ship) failAt(line, `repository of unknown milestone ${id}`);
      else if (repos.has(ship))
        failAt(line, `milestone ${id} already has a repository`);
      else repos.set(ship, m[1]);
    }
  }
  return repos;
}

// ---------------------------------------------------------------------------
// Plans
// ---------------------------------------------------------------------------

/**
 * The branch and files of a milestone document. `files` is null when a task
 * has no `**Files**` list: what the milestone touches is then unknown.
 */
function readPlanFile(path) {
  const text = readFileSync(path, "utf8");
  const branch = readLines(text)
    .map((l) => /^\s*\*\*Branch:?\*\*:?\s*`?([^\s`]+)`?/i.exec(l.text)?.[1])
    .find(Boolean);
  const { packages } = parseTaskList(text);
  const missing = packages.filter((p) => p.files.length === 0).map((p) => p.id);
  return {
    branch: !branch || /^none\.?$/i.test(branch) ? null : branch,
    files:
      packages.length === 0 || missing.length > 0
        ? null
        : [...new Set(packages.flatMap((p) => p.files))],
    files_missing: missing
  };
}

/** The slug of an epic: its folder name, without its date. */
export const epicSlug = (index) =>
  basename(dirname(resolve(index))).replace(/^\d{4}-\d{2}-\d{2}[_-]/, "");

/**
 * The runs root of an epic, which holds its milestone runs and its lock: the
 * one of the repository that holds the index, else (the directory of the index
 * is gone) of `projectDir`.
 */
export function epicRunsRoot(config, index, projectDir) {
  const holder = index ? dirname(resolve(expandHome(String(index)))) : null;
  return runsRootOf(config, holder && existsSync(holder) ? holder : projectDir);
}

/**
 * Read an epic index and the plans it links. Returns { index, slug, title,
 * mode, mode_line, milestones }, or throws every error with its line.
 */
export function parseEpic(file) {
  const index = resolve(expandHome(file));
  if (!existsSync(index))
    throw new OrchestrateError(`Epic index not found: ${index}`);
  const lines = readLines(readFileSync(index, "utf8"));
  const errors = [];
  const failAt = (line, message) => errors.push({ line, message });
  const rows = parseChecklist(lines, failAt);
  const { resources, ...mode } = parseParallelWork(lines, rows, failAt);
  const repos = parseRepositories(lines, rows, failAt);
  const branches = new Map();
  const milestones = rows.map((row) => {
    if (!row.plan) return row;
    let path = resolve(dirname(index), row.plan);
    if (!existsSync(path) && row.plan.includes("%"))
      try {
        path = resolve(dirname(index), decodeURIComponent(row.plan));
      } catch {
        // Not an encoded path: reported as not found below.
      }
    if (!existsSync(path)) {
      failAt(row.line, `plan not found: ${row.plan}`);
      return row;
    }
    const plan = readPlanFile(path);
    const repo = repos.get(row.id) ?? null;
    // Two repositories may use the same branch name.
    const key = `${repo?.toLowerCase() ?? ""} ${plan.branch}`;
    if (!plan.branch)
      failAt(row.line, `${row.plan} names no branch (**Branch**: \`<name>\`)`);
    else if (branches.has(key))
      failAt(
        row.line,
        `${row.plan} has the branch of milestone ${branches.get(key)} (${plan.branch})`
      );
    else branches.set(key, row.id);
    return {
      ...row,
      ...plan,
      plan: path,
      repo,
      resources: resources.get(row.id) ?? []
    };
  });
  if (errors.length > 0)
    throw new OrchestrateError(
      `Invalid epic ${index} (${errors.length} error${errors.length === 1 ? "" : "s"}):\n  ${errors
        .sort((a, b) => a.line - b.line)
        .map((e) => `line ${e.line}: ${e.message}`)
        .join("\n  ")}`
    );
  return {
    index,
    slug: epicSlug(index),
    title: lines.find((l) => l.level === 1)?.heading ?? epicSlug(index),
    ...mode,
    milestones
  };
}

/** The ID of the unit that ticks what no milestone could. */
export const TICKS_UNIT = "index-ticks";

/**
 * The merged milestones whose row is not ticked on the default branch of the
 * home repository, for an epic with milestones in another one: those never
 * tick the index themselves. Empty when Git cannot tell.
 */
export function untickedRows(graph, isMerged) {
  const { epic } = graph;
  if (!epic?.repo || !graph.units.some((u) => isAway(graph, u))) return [];
  const dir = dirname(epic.index);
  const git = (...args) => {
    const r = spawnSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      windowsHide: true
    });
    return r.status === 0 ? r.stdout : null;
  };
  git("fetch", "--quiet", "origin");
  const text =
    git("show", `origin/HEAD:./${basename(epic.index)}`) ??
    git("show", `origin/main:./${basename(epic.index)}`);
  if (text === null) return [];
  const ticked = new Map(
    parseChecklist(readLines(text), () => {}).map((r) => [r.id, r.ticked])
  );
  return graph.units
    .filter((u) => u.kind === "ship" && ticked.get(u.id) === false)
    .map((u) => u.id)
    .filter(isMerged);
}

// ---------------------------------------------------------------------------
// Graph
// ---------------------------------------------------------------------------

const repoKey = (repo) => String(repo ?? "").toLowerCase();

/** The merge policy that leaves the most to a person. */
const strictest = (...policies) =>
  MERGE_POLICIES[
    Math.max(...policies.map((p) => MERGE_POLICIES.indexOf(p ?? "auto")))
  ];

/**
 * Put a `release` unit before each milestone that needs merged work of another
 * repository, when that repository releases it. A gate on the way holds the
 * release too. Two milestones that need the same work share one release.
 */
function withReleases(units, { sequential, releaseOf, limits }) {
  const byId = new Map(units.map((u) => [u.id, u]));
  const releases = new Map();
  const out = [];
  units.forEach((unit, i) => {
    if (unit.kind !== "ship") {
      out.push(unit);
      return;
    }
    // In a strict order, a milestone needs every one before it.
    const direct = sequential
      ? units.slice(0, i).map((u) => u.id)
      : unit.depends_on;
    const needs = new Map();
    const visit = (ids, gates) => {
      for (const id of ids) {
        const dep = byId.get(id);
        if (dep.kind === "gate") {
          visit(dep.depends_on, [...gates, id]);
          continue;
        }
        const release = releaseOf(dep.repo);
        if (!release || repoKey(dep.repo) === repoKey(unit.repo)) continue;
        const key = repoKey(dep.repo);
        const found = needs.get(key) ?? { dep, release, ids: new Set() };
        for (const other of [id, ...gates]) found.ids.add(other);
        needs.set(key, found);
      }
    };
    visit(direct, []);
    const added = [];
    for (const [key, { dep, release, ids }] of needs) {
      const covered = units.map((u) => u.id).filter((id) => ids.has(id));
      const same = `${key} ${covered.join(" ")}`;
      if (!releases.has(same)) {
        let id = `${dep.id}-release`;
        for (let n = 2; byId.has(id); n++) id = `${dep.id}-release-${n}`;
        const node = normalizeUnit(
          {
            id,
            kind: "release",
            title: `Release ${dep.repo} (${covered.filter((c) => byId.get(c).kind === "ship").join(", ")})`,
            repo: dep.repo,
            repo_dir: dep.repo_dir,
            depends_on: covered,
            release,
            settings: { merge: dep.settings.merge, checks: release.checks }
          },
          limits
        );
        byId.set(id, node);
        releases.set(same, id);
        out.push(node);
      }
      added.push(releases.get(same));
    }
    out.push(
      added.length > 0
        ? { ...unit, depends_on: [...unit.depends_on, ...added] }
        : unit
    );
  });
  return out;
}

/**
 * The graph of a parsed epic, its units in checklist order. `others` gives the
 * checkout and the configuration of each other repository of the epic, by its
 * lowercase name: { dir, config }, and `config` the one of the index.
 */
export function epicGraph(
  epic,
  {
    repo,
    projectDir,
    runsRoot,
    mergePolicy,
    maxRounds,
    config = {},
    others = new Map()
  }
) {
  const configOfRepo = (name) =>
    repoKey(name) === repoKey(repo)
      ? config
      : others.get(repoKey(name))?.config;
  const shipped = epic.milestones.map((m) => {
    const other = m.repo ? others.get(repoKey(m.repo)) : null;
    return normalizeUnit(
      m.plan
        ? {
            id: m.id,
            kind: "ship",
            title: m.title,
            repo: other ? m.repo : repo,
            repo_dir: other ? other.dir : projectDir,
            depends_on: m.depends_on,
            plan_path: m.plan,
            settings: {
              branch: m.branch,
              // The run never merges more than the repository allows.
              ...(other
                ? {
                    merge: strictest(
                      mergePolicy,
                      other.config.ship?.merge_policy
                    )
                  }
                : {})
            },
            files: m.files,
            files_missing: m.files_missing,
            resources: m.resources,
            run_dir: join(runsRoot, `${epic.slug}-${m.id}`)
          }
        : {
            id: m.id,
            kind: "gate",
            title: m.title,
            depends_on: m.depends_on,
            brief: m.text
          },
      { mergePolicy, maxRounds }
    );
  });
  const units = withReleases(shipped, {
    sequential: epic.mode === "sequential",
    releaseOf: (name) => {
      const release = configOfRepo(name)?.release;
      return release?.branch && release.workflow ? release : null;
    },
    limits: { mergePolicy, maxRounds }
  });
  const graph = {
    epic: { index: epic.index, slug: epic.slug, title: epic.title, repo },
    mode: epic.mode,
    units
  };
  const errors = validateGraph(graph);
  if (errors.length > 0)
    throw new OrchestrateError(
      `Invalid epic ${epic.index}:\n  ${errors.join("\n  ")}`
    );
  return graph;
}

// ---------------------------------------------------------------------------
// States
// ---------------------------------------------------------------------------

/**
 * The JSON a `gh` command prints, or null when it prints something else.
 * `ESP_GH_CMD` (a JSON array) replaces `gh`.
 */
export function ghJson(args, env) {
  let prefix;
  try {
    prefix = env.ESP_GH_CMD ? JSON.parse(env.ESP_GH_CMD) : ["gh"];
  } catch {
    prefix = null;
  }
  if (!Array.isArray(prefix) || prefix.length === 0)
    throw new OrchestrateError("ESP_GH_CMD must be a JSON array", 2);
  const res = spawnSync(prefix[0], [...prefix.slice(1), ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true
  });
  if (res.error)
    throw new OrchestrateError(`gh could not run: ${res.error.message}`);
  if (res.status !== 0)
    throw new OrchestrateError(
      `gh ${args.slice(0, 2).join(" ")} failed: ${(res.stderr || res.stdout || "").trim()}`
    );
  try {
    return JSON.parse(res.stdout);
  } catch {
    return null;
  }
}

/** `gh pr list` of every state. */
function listPulls(repo, { head, limit }, env) {
  const args = ["pr", "list", "--repo", repo, "--state", "all"];
  if (head) args.push("--head", head);
  args.push("--limit", String(limit), "--json", PR_FIELDS);
  const pulls = ghJson(args, env);
  if (!Array.isArray(pulls))
    throw new OrchestrateError("gh pr list did not print a JSON array");
  return {
    // A fork can use the same branch name: its pull request is another work.
    pulls: pulls.filter((p) => !p.isCrossRepository),
    partial: pulls.length >= limit
  };
}

/** The pull request that speaks for a branch: merged, else open, else none. */
const pullOf = ({ pulls }, branch) => {
  const own = pulls.filter((p) => p.headRefName === branch);
  return (
    own.find((p) => p.state === "MERGED") ??
    own.find((p) => p.state === "OPEN") ??
    null
  );
};

/**
 * The state of every unit of an epic graph: { <id>: { state, pr, base,
 * merge_commit } }, with `state` one of UNIT_STATES. `opened` holds the IDs
 * of the gates the owner ticked.
 */
export function unitStates(graph, { opened = new Set(), env = process.env }) {
  const ships = graph.units.filter((u) => u.kind === "ship");
  const lists = new Map();
  for (const repo of new Set(ships.map((u) => u.repo)))
    lists.set(repo, listPulls(repo, { limit: PR_LIMIT }, env));
  const states = {};
  for (const unit of graph.units) {
    const none = { pr: null, base: null, merge_commit: null };
    if (unit.kind === "release") continue;
    if (unit.kind !== "ship") {
      states[unit.id] = {
        state: opened.has(unit.id) ? "opened" : "closed",
        ...none
      };
      continue;
    }
    const { branch } = unit.settings;
    const listed = lists.get(unit.repo);
    const pull =
      pullOf(listed, branch) ??
      (listed.partial
        ? pullOf(listPulls(unit.repo, { head: branch, limit: 50 }, env), branch)
        : null);
    if (pull)
      states[unit.id] = {
        state: pull.state === "MERGED" ? "merged" : "open-pr",
        pr: pull.url,
        base: pull.baseRefName ?? null,
        merge_commit: pull.mergeCommit?.oid ?? null
      };
    else
      states[unit.id] = {
        state: hasShipRun(unit) ? "resumable" : "not-started",
        ...none
      };
  }
  // A release that every milestone behind it did without is over. Any other
  // one finds by itself what is already published.
  for (const unit of graph.units)
    if (unit.kind === "release")
      states[unit.id] = {
        state: graph.units
          .filter((u) => u.depends_on.includes(unit.id))
          .every((u) => isLanded(states[u.id].state))
          ? "used"
          : "not-started",
        pr: null,
        base: null,
        merge_commit: null
      };
  return states;
}

/**
 * The checkout and configuration of each repository of `## Repositories` other
 * than the one of the index, by its lowercase name. Every one must be on this
 * machine before the run starts.
 */
function otherRepos(epic, { repo, projectDir, repos }) {
  const names = new Map(
    epic.milestones
      .filter((m) => m.repo && repoKey(m.repo) !== repoKey(repo))
      .map((m) => [repoKey(m.repo), m.repo])
  );
  const { units } = resolveRepos(
    { units: [...names.values()].map((name) => ({ id: name, repo: name })) },
    { repos, projectDir }
  );
  const others = new Map();
  const errors = [];
  for (const { repo: name, repo_dir: dir } of units) {
    const found = dir && existsSync(dir) ? originOf(dir) : null;
    if (repoKey(found) !== repoKey(name))
      errors.push(
        dir
          ? `${name}: ${dir} is ${found ? `a checkout of ${found}` : "no checkout of it"}`
          : `${name}: no checkout beside ${projectDir}`
      );
    else
      others.set(repoKey(name), {
        dir,
        config: loadConfig({ projectDir: dir }).config
      });
  }
  if (errors.length > 0)
    throw new OrchestrateError(
      `The epic needs a checkout of each repository:\n  ${errors.join("\n  ")}\nGive its path in orchestrate.repos ({ "<owner>/<name>": "<path>" }) of the user config`
    );
  return others;
}

/**
 * An epic index as { epic, graph, states, config }, read-only. `projectDir` is
 * the checkout of the epic (default: the repository of the index), and
 * `config` the resolved configuration (default: the one of that checkout).
 */
export function readEpic(
  file,
  { projectDir, config, settings, env = process.env } = {}
) {
  const epic = parseEpic(file);
  const dir = projectDir
    ? resolve(expandHome(projectDir))
    : findRepoRoot(dirname(epic.index));
  const repo = dir ? originOf(dir) : null;
  if (!repo)
    throw new OrchestrateError(
      `No origin for ${dir ?? epic.index}: the state of the milestones comes from GitHub, so give its checkout with --project-dir`
    );
  const conf = config ?? loadConfig({ projectDir: dir }).config;
  const graph = epicGraph(epic, {
    repo,
    projectDir: dir,
    runsRoot: epicRunsRoot(conf, epic.index, dir),
    mergePolicy: settings?.merge_policy ?? conf.ship?.merge_policy ?? "auto",
    maxRounds: settings?.max_rounds ?? conf["fix-review"]?.max_rounds ?? 3,
    config: conf,
    others: otherRepos(epic, {
      repo,
      projectDir: dir,
      repos: conf.orchestrate?.repos ?? {}
    })
  });
  const opened = new Set(
    epic.milestones.filter((m) => !m.plan && m.ticked).map((m) => m.id)
  );
  const states = unitStates(graph, { opened, env });
  return { epic, graph, states, config: conf };
}

// ---------------------------------------------------------------------------
// Intake
// ---------------------------------------------------------------------------

/** True when the unit has an esp-ship run that --resume can continue. */
function hasShipRun(unit) {
  return Boolean(unit.run_dir) && existsSync(join(unit.run_dir, "ship.json"));
}

/** The orchestrate.json fields of a unit, from its state at intake. */
function entryOf(unit, { state, pr, merge_commit }, at) {
  const found = { pr, merge_commit, run_dir: unit.run_dir };
  if (!isLanded(state))
    // The first child continues the esp-ship run an earlier session left.
    return hasShipRun(unit) ? { ...found, resume: true } : found;
  return {
    ...found,
    status: state === "merged" ? "merged" : "done",
    housekept: true,
    ended_at: at,
    at_intake: true
  };
}

/**
 * intake --epic <index> [--run-dir <path>] [--record]: the graph of an epic
 * with the state of its units and the next one. With --record, write it to
 * the run, with the units already landed marked so. Without it, nothing is
 * written and no run is needed.
 */
export function cmdIntakeEpic(options, env = process.env) {
  const file = stringOption(options.epic);
  if (!file) throw new OrchestrateError("intake needs --epic <index>", 2);
  if (options.graph !== undefined)
    throw new OrchestrateError("intake takes --graph or --epic, not both", 2);
  const dir = options["run-dir"] || options.record ? runDirOf(options) : null;
  const run = dir ? readState(dir) : null;
  const { epic, graph, states } = readEpic(file, {
    projectDir: stringOption(options["project-dir"]),
    config: run ? configOf(run.config_snapshot) : undefined,
    settings: run?.settings,
    env
  });
  const recorded = options.record
    ? recordGraph(dir, graph, {
        entries: Object.fromEntries(
          graph.units.map((u) => [
            u.id,
            entryOf(u, states[u.id], now(env).toISOString())
          ])
        ),
        env
      })
    : {};
  const next = nextUnit(graph, (id) => isLanded(states[id].state));
  const lineOf = new Map(epic.milestones.map((m) => [m.id, m]));
  return {
    recorded: Boolean(options.record),
    ...recorded,
    epic: graph.epic,
    mode: graph.mode,
    mode_line: epic.mode_line,
    units: graph.units.map((u) => ({
      id: u.id,
      kind: u.kind,
      title: u.title,
      repo: u.repo,
      line: lineOf.get(u.id)?.line ?? null,
      depends_on: u.depends_on,
      branch: u.settings.branch,
      plan_path: u.plan_path,
      run_dir: u.run_dir,
      files: u.files,
      files_missing: u.files_missing,
      resources: u.resources,
      ...states[u.id]
    })),
    order: topoOrder(graph),
    next: next && {
      id: next.id,
      kind: next.kind,
      state: states[next.id].state
    },
    warnings: epic.milestones
      .filter(
        (m) =>
          m.plan &&
          m.ticked &&
          !["merged", "open-pr"].includes(states[m.id].state)
      )
      .map(
        (m) =>
          `line ${m.line}: milestone ${m.id} is ticked, but ${m.branch} has no merged pull request`
      )
  };
}
