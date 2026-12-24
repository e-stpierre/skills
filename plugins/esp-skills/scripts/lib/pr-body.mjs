// Pull request description of a run: the material it is written from, and the
// check of the written text.
//
// The session writes the description (references/pr-description.md). These
// functions never write or rewrite it: they list the recorded decisions and
// follow-ups, and report what the text gets wrong or leaves out by accident.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const BODY_SECTIONS = ["summary", "changes", "decisions", "follow-ups"];
export const COVERAGE_FILE = "pr-coverage.json";
export const ATTRIBUTION =
  "\u{1F916} Generated with [Claude Code](https://claude.com/claude-code)";
export const DECISION_LEVELS = ["Critical", "Major", "Medium"];
export const FOLLOW_UP_GROUPS = [
  "Bugs",
  "Security",
  "Failing checks",
  "Technical debt",
  "Tests",
  "Documentation",
  "Follow-ups",
  "Other"
];
const TITLES = {
  summary: "Summary",
  changes: "Changes",
  decisions: "Decisions",
  "follow-ups": "Follow-ups"
};
// A config frozen before 0.17.0 holds the old section names.
const OLD_SECTIONS = { milestones: "changes" };

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

function readJsonl(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "")
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
}

/**
 * Step records of a run, in the order they were first recorded:
 * [{ step, name, at, result }]. triage.json (written before ship.json exists)
 * comes first, then the `steps` list of ship.json.
 */
export function readStepResults(runDir) {
  const records = [];
  const triage = readJson(join(runDir, "triage.json"));
  if (triage) records.push({ name: "triage", ...triage });
  const ship = readJson(join(runDir, "ship.json"));
  if (Array.isArray(ship?.steps)) records.push(...ship.steps);
  return records
    .filter((r) => r && typeof r.name === "string" && r.status)
    .map(({ name, at, ...result }) => ({
      step: name,
      name,
      at: at ?? null,
      result
    }));
}

/** The recorded facts of a run, read from its directory. */
export function collectRunArtifacts(runDir) {
  return {
    decisions: readJsonl(join(runDir, "decisions.jsonl")),
    steps: readStepResults(runDir),
    build: readJson(join(runDir, "state.json"))
  };
}

/** Sections of pr.body_sections, with the names of older configs mapped. */
export function bodySections(configured = BODY_SECTIONS) {
  const names = configured.map((s) => OLD_SECTIONS[s] ?? s);
  return [...new Set(names)].filter((s) => TITLES[s]);
}

/**
 * What the description is written from: the medium and high risk decisions and
 * the follow-ups, each with the key pr-coverage.json uses. `handled` is true
 * for an item the coverage file already lists or omits.
 */
export function prMaterial(runDir) {
  const { decisions, steps, build } = collectRunArtifacts(runDir);
  const coverage = readJson(join(runDir, COVERAGE_FILE));
  const handled = new Set([
    ...(Array.isArray(coverage?.listed) ? coverage.listed : []),
    ...Object.keys(coverage?.omitted ?? {})
  ]);
  const seen = new Set();
  const followUps = [];
  for (const { step, result } of steps) {
    (result.discovered_items ?? []).forEach((item, index) => {
      const same = `${item.type}:${item.title}`;
      if (seen.has(same)) return;
      seen.add(same);
      const key = `${step}#${index + 1}`;
      followUps.push({ key, handled: handled.has(key), ...item });
    });
  }
  const gates = readJson(join(runDir, "ship.json"))?.gates ?? {};
  return {
    skipped_checks: Object.keys(gates).filter((g) => gates[g] === "skipped"),
    milestones: (build?.order ?? []).map((id) => {
      const m = build.milestones?.[id] ?? {};
      return {
        id,
        title: m.title ?? id,
        status: m.status ?? null,
        commit: m.commit ?? null
      };
    }),
    decisions: decisions
      .filter((d) => d.risk !== "low")
      .map((d) => ({ key: d.id, handled: handled.has(d.id), ...d })),
    follow_ups: followUps
  };
}

/** Headings and text of a markdown body, ignoring fenced code. */
function outline(body) {
  const sections = [];
  let fence = null;
  // Text belongs to the last sub-header of the section, else to the section.
  const add = (line) => {
    const section = sections.at(-1);
    if (section) (section.groups.at(-1) ?? section).lines.push(line);
  };
  for (const line of body.split(/\r?\n/)) {
    const mark = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
    if (mark && (!fence || mark.startsWith(fence))) {
      fence = fence ? null : mark;
      add("(code)");
      continue;
    }
    if (fence) continue;
    const heading = line.match(/^(#{2,3})\s+(.+?)\s*$/);
    if (heading?.[1] === "##") {
      sections.push({ title: heading[2], lines: [], groups: [] });
      continue;
    }
    if (heading) sections.at(-1)?.groups.push({ title: heading[2], lines: [] });
    else if (line.trim() && line.trim() !== ATTRIBUTION) add(line);
  }
  return sections;
}

/** Errors when `titles` repeats an entry or departs from the order of `order`. */
function orderErrors(titles, order, where) {
  const ranks = titles.map((t) => order.indexOf(t)).filter((r) => r !== -1);
  return ranks.some((r, i) => i > 0 && r <= ranks[i - 1])
    ? [`${where}: expected each at most once, in the order ${order.join(", ")}`]
    : [];
}

function groupErrors(section, allowed) {
  const where = `## ${section.title}`;
  const errors = orderErrors(
    section.groups.map((g) => g.title),
    allowed,
    where
  );
  if (section.lines.length > 0 || section.groups.length === 0)
    errors.push(`${where}: put every entry under a ### sub-header`);
  for (const g of section.groups) {
    if (!allowed.includes(g.title))
      errors.push(
        `${where}: unknown sub-header "### ${g.title}", expected one of ${allowed.join(", ")}`
      );
    if (g.lines.length === 0)
      errors.push(`${where}: "### ${g.title}" is empty, remove it`);
  }
  return errors;
}

function coverageErrors(coverage, material, { decisions, followUps }) {
  if (
    !coverage ||
    !Array.isArray(coverage.listed) ||
    coverage.omitted === null ||
    typeof coverage.omitted !== "object" ||
    Array.isArray(coverage.omitted)
  )
    return [
      `${COVERAGE_FILE}: expected { "listed": ["<key>"], "omitted": { "<key>": "<reason>" } }`
    ];
  const errors = [];
  const { listed, omitted } = coverage;
  const decisionKeys = new Set(material.allDecisions);
  const followUpKeys = new Set(material.follow_ups.map((f) => f.key));
  for (const key of [...listed, ...Object.keys(omitted)]) {
    if (!decisionKeys.has(key) && !followUpKeys.has(key))
      errors.push(`${COVERAGE_FILE}: unknown key "${key}"`);
  }
  for (const [key, reason] of Object.entries(omitted)) {
    if (typeof reason !== "string" || !reason.trim())
      errors.push(`${COVERAGE_FILE}: "${key}" is omitted without a reason`);
    if (listed.includes(key))
      errors.push(`${COVERAGE_FILE}: "${key}" is both listed and omitted`);
  }
  const done = new Set([...listed, ...Object.keys(omitted)]);
  const required = [
    ...(decisions.enabled
      ? material.decisions
          .filter((d) => d.risk === "high")
          .map((d) => [d.key, `high-risk decision: ${d.decision}`])
      : []),
    ...(followUps.enabled
      ? material.follow_ups.map((f) => [f.key, `${f.type}: ${f.title}`])
      : [])
  ];
  for (const [key, text] of required) {
    if (!done.has(key))
      errors.push(`not listed and not omitted: ${key} (${text})`);
  }
  for (const [keys, { enabled, present, title }] of [
    [decisionKeys, decisions],
    [followUpKeys, followUps]
  ]) {
    const any = listed.some((key) => keys.has(key));
    if (enabled && any && !present)
      errors.push(`${COVERAGE_FILE} lists entries, but ## ${title} is missing`);
  }
  return errors;
}

/**
 * Check a written description against the format and the run. Returns a list
 * of error strings, empty when the description is valid. Extra ## sections are
 * allowed, since a repository can ask for its own.
 */
export function checkPrBody(
  runDir,
  body,
  { sections = BODY_SECTIONS, attribution = true } = {}
) {
  const errors = [];
  const enabled = bodySections(sections);
  const found = outline(body);
  const get = (name) => found.find((s) => s.title === TITLES[name]);
  errors.push(
    ...orderErrors(
      found.map((s) => s.title),
      enabled.map((name) => TITLES[name]),
      "sections"
    )
  );
  for (const name of BODY_SECTIONS) {
    const section = get(name);
    if (!section) continue;
    if (!enabled.includes(name))
      errors.push(`## ${TITLES[name]} is turned off by pr.body_sections`);
    else if (section.lines.length === 0 && section.groups.length === 0)
      errors.push(`## ${TITLES[name]} is empty`);
  }
  const artifacts = collectRunArtifacts(runDir);
  const required = ["summary"];
  if ((artifacts.build?.order ?? []).length > 1) required.push("changes");
  for (const name of required) {
    if (enabled.includes(name) && !get(name))
      errors.push(`## ${TITLES[name]} is missing`);
  }
  if (get("decisions"))
    errors.push(...groupErrors(get("decisions"), DECISION_LEVELS));
  if (get("follow-ups"))
    errors.push(...groupErrors(get("follow-ups"), FOLLOW_UP_GROUPS));
  for (const id of new Set(body.match(/\bD\d{3}\b/g) ?? [])) {
    if (artifacts.decisions.some((d) => d.id === id))
      errors.push(
        `remove the run decision ID ${id}: a reader cannot look it up`
      );
  }
  if (attribution && !body.trimEnd().endsWith(ATTRIBUTION))
    errors.push(`the last line must be the attribution: ${ATTRIBUTION}`);
  if (!attribution && body.includes(ATTRIBUTION))
    errors.push("remove the attribution line: pr.attribution is false");
  errors.push(
    ...coverageErrors(
      readJson(join(runDir, COVERAGE_FILE)),
      {
        ...prMaterial(runDir),
        allDecisions: artifacts.decisions.map((d) => d.id)
      },
      {
        decisions: {
          title: TITLES.decisions,
          enabled: enabled.includes("decisions"),
          present: Boolean(get("decisions"))
        },
        followUps: {
          title: TITLES["follow-ups"],
          enabled: enabled.includes("follow-ups"),
          present: Boolean(get("follow-ups"))
        }
      }
    )
  );
  return errors;
}
