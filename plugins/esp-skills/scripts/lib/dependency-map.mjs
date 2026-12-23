// Dependency maps: the Mermaid graph of an epic's milestones or of a
// milestone's tasks, with what can run in parallel. The callers give the same
// dependencies and overlap facts as their runners use, so a map never claims
// more parallel work than a run would start. Pure: nothing here reads
// or writes a file, `placeMap` works on text.

/** Most characters of a title in a node. */
const TITLE_MAX = 60;

const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const FENCE = /^\s*(```|~~~)/;
const CHECKBOX = /^\s*[-*+]\s+\[.\]\s/;

/** Text that is safe inside a quoted Mermaid label. */
function label(text) {
  const plain = String(text ?? "")
    .replace(/`/g, "")
    .replace(/"/g, "'")
    .replace(/[<>]/g, "")
    .replace(/#/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > TITLE_MAX
    ? `${plain.slice(0, TITLE_MAX - 3).trimEnd()}...`
    : plain;
}

const nodeId = (id) => `N${String(id).replace(/[^A-Za-z0-9]/g, "_")}`;

/** Step of each node: 1 + its longest chain of dependencies. */
function levels(nodes) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const level = new Map();
  const visit = (id, path) => {
    if (level.has(id)) return level.get(id);
    // A cycle is the caller's error to report: never recurse into it.
    if (path.has(id)) return 0;
    const deps = byId.get(id).depends_on.filter((d) => byId.has(d));
    const next = new Set([...path, id]);
    const own = 1 + Math.max(0, ...deps.map((d) => visit(d, next)));
    level.set(id, own);
    return own;
  };
  for (const n of nodes) visit(n.id, new Set());
  return level;
}

/** Node ID -> every node it depends on, directly or not. */
function closures(nodes) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const reach = (id, seen = new Set()) => {
    for (const d of byId.get(id)?.depends_on ?? [])
      if (byId.has(d) && !seen.has(d)) {
        seen.add(d);
        reach(d, seen);
      }
    return seen;
  };
  return new Map(nodes.map((n) => [n.id, reach(n.id)]));
}

/** The largest group of `ids` compatible in pairs, first in order on a tie. */
function largestGroup(ids, compatible) {
  let best = [];
  let budget = 20000;
  const grow = (set, rest) => {
    if (set.length > best.length) best = set;
    for (let i = 0; i < rest.length; i++) {
      if (set.length + rest.length - i <= best.length || budget-- <= 0) return;
      grow(
        [...set, rest[i]],
        rest.slice(i + 1).filter((o) => compatible(rest[i], o))
      );
    }
  };
  grow([], ids);
  return best;
}

/**
 * The map of `nodes` (`{ id, title, depends_on, gate }`). `apart(a, b)` says
 * what keeps two independent nodes from running together, or null. A gate (a
 * step of the owner) never runs in parallel. Returns `{ steps: [{ step,
 * items, together }], parallel, largest, mermaid }`: `together` is the largest
 * group of a step that can run at once.
 */
export function dependencyMap(nodes, { apart, sequential = false }) {
  const level = levels(nodes);
  const closure = closures(nodes);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const beside = new Map(nodes.map((n) => [n.id, new Set()]));
  const blocked = [];
  nodes.forEach((a, i) => {
    for (const b of nodes.slice(i + 1)) {
      if (sequential || a.gate || b.gate) continue;
      if (closure.get(a.id).has(b.id) || closure.get(b.id).has(a.id)) continue;
      const reason = apart(a, b);
      if (reason) {
        // Two items of different steps meet rarely: their line only adds noise.
        if (level.get(a.id) === level.get(b.id))
          blocked.push({ a: a.id, b: b.id, reason });
        continue;
      }
      beside.get(a.id).add(b.id);
      beside.get(b.id).add(a.id);
    }
  });

  const steps = [];
  for (const n of nodes) {
    const number = level.get(n.id);
    (steps[number - 1] ??= { step: number, items: [] }).items.push(n.id);
  }
  for (const s of steps)
    s.together = largestGroup(s.items, (a, b) => beside.get(a).has(b));

  const lines = ["graph LR"];
  for (const s of steps) {
    const n = s.together.length;
    const note =
      n < 2 ? "" : n === s.items.length ? ": parallel" : `: up to ${n} at once`;
    lines.push(`  subgraph S${s.step}["Step ${s.step}${note}"]`);
    for (const id of s.items) {
      const text = label(`${id} ${byId.get(id).title}`);
      lines.push(
        `    ${nodeId(id)}${byId.get(id).gate ? `{{"${text}"}}` : `["${text}"]`}`
      );
    }
    lines.push("  end");
  }
  for (const n of nodes)
    for (const d of n.depends_on)
      if (byId.has(d)) lines.push(`  ${nodeId(d)} --> ${nodeId(n.id)}`);
  for (const { a, b, reason } of blocked)
    lines.push(`  ${nodeId(a)} -.-|"${label(reason)}"| ${nodeId(b)}`);
  const green = nodes.filter((n) => beside.get(n.id).size > 0);
  if (green.length > 0) {
    lines.push(
      "  classDef parallel fill:#d3f9d8,stroke:#2b8a3e,color:#1b1b1b",
      `  class ${green.map((n) => nodeId(n.id)).join(",")} parallel`
    );
  }
  return {
    steps,
    parallel: green.length > 0,
    largest: largestGroup(
      nodes.map((n) => n.id),
      (a, b) => beside.get(a).has(b)
    ),
    dotted: blocked.length > 0,
    mermaid: lines.join("\n")
  };
}

/** The markdown section of a map. */
export function mapSection(title, map, noun) {
  const legend = [
    `Generated from the dependencies and files of the ${noun}: never edit it by hand.`,
    map.parallel
      ? `An arrow is a dependency, and a green item can run beside another one.`
      : `An arrow is a dependency. Nothing here runs in parallel.`
  ];
  if (map.dotted)
    legend.push(
      "A dotted line joins two independent items that never run together, with what they share."
    );
  return [
    `### ${title}`,
    "",
    legend.join(" "),
    "",
    "```mermaid",
    map.mermaid,
    "```"
  ];
}

/**
 * Put a map section in `text`: in place of the section with its title, else
 * after the checklist, at the end of the block of the `parent` heading that
 * holds it. Returns the new text, or null without a checklist under `parent`.
 */
export function placeMap(text, { title, parent, section }) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  let fence = false;
  const heads = [];
  const boxes = [];
  lines.forEach((line, index) => {
    if (FENCE.test(line)) {
      fence = !fence;
      return;
    }
    if (fence) return;
    const h = HEADING.exec(line);
    if (h) heads.push({ index, level: h[1].length, text: h[2] });
    else if (CHECKBOX.test(line)) boxes.push(index);
  });
  const next = (index, level = 6) =>
    heads.find((h) => h.index > index && h.level <= level)?.index ??
    lines.length;
  const old = heads.find((h) => h.level === 3 && h.text === title);
  let start;
  let end;
  if (old) {
    start = old.index;
    end = next(old.index, 3);
  } else {
    const top = heads.find((h) => h.level === 2 && parent.test(h.text));
    if (!top) return null;
    const limit = next(top.index, 2);
    const last = boxes.filter((i) => i > top.index && i < limit).at(-1);
    if (last === undefined) return null;
    start = next(last);
    end = start;
  }
  const trimEnd = (list) => {
    const out = [...list];
    while (out.length > 0 && out.at(-1).trim() === "") out.pop();
    return out;
  };
  const after = lines.slice(end);
  while (after.length > 0 && after[0].trim() === "") after.shift();
  return [
    ...trimEnd(lines.slice(0, start)),
    "",
    ...section,
    "",
    ...(after.length > 0 ? after : [])
  ].join(eol);
}

/**
 * What a `map` command prints for one file, and the text to write:
 * `status` is `current` when the file already holds this map, `stale` or
 * `missing` otherwise.
 */
export function mapReport(text, { title, parent, map, noun }) {
  const section = mapSection(title, map, noun);
  const placed = placeMap(text, { title, parent, section });
  const has = new RegExp(`^### ${title}\\s*$`, "m").test(text);
  return {
    status: placed === text ? "current" : has ? "stale" : "missing",
    text: placed,
    report: {
      steps: map.steps,
      parallel: map.parallel,
      largest: map.largest,
      markdown: section.join("\n")
    }
  };
}
