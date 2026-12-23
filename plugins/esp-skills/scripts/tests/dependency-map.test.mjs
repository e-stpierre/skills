import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { dependencyMap } from "../lib/dependency-map.mjs";
import { parseEpic } from "../lib/orchestrate/epic.mjs";
import { run as orchestrate } from "../orchestrate.mjs";
import { parseTaskList, run as plan } from "../plan.mjs";

let tmp;
let index;

const node = (id, ...depends_on) => ({ id, title: `Do ${id}`, depends_on });
const free = { apart: () => null };

/** Write an epic: rows are [id, needs, files, extra index lines]. */
function writeEpic(rows, { mode = "auto", resources = [], after = [] } = {}) {
  for (const [id, , files] of rows)
    if (files !== null)
      writeFileSync(
        join(tmp, `${id}_m.md`),
        `# ${id} M\n\n**Branch**: \`feature/m${id}\`\n\n## Tasks\n\n- [ ] T1 One\n\n### T1 One\n\n**Goal**: g\n**Effort**: S\n**Files**: ${files}\n`
      );
  writeFileSync(
    index,
    [
      "# Epic",
      "",
      "## Milestones",
      "",
      ...rows.map(([id, needs, files]) =>
        files === null
          ? `- [ ] **Approve the launch** (needs ${needs})`
          : `- [ ] ${id} Milestone ${id}: \`${id}_m.md\`${needs ? ` (needs ${needs})` : ""}`
      ),
      ...after,
      "",
      "## Parallel Work",
      "",
      `**Mode**: \`${mode}\``,
      "",
      ...resources,
      ""
    ].join("\n")
  );
}

const map = (...args) => orchestrate(["map", "--epic", index, ...args]);

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "esp-map-"));
  index = join(tmp, "00_epic.md");
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe("dependencyMap", () => {
  test("groups items by dependency and highlights what runs together", () => {
    const out = dependencyMap(
      [node("A"), node("B", "A"), node("C", "A"), node("D", "B", "C")],
      free
    );
    assert.deepEqual(
      out.steps.map((s) => s.items),
      [["A"], ["B", "C"], ["D"]]
    );
    assert.match(out.mermaid, /subgraph S2\["Step 2: parallel"\]/);
    assert.match(out.mermaid, /NA --> NB/);
    assert.match(out.mermaid, /class NB,NC parallel/);
  });

  test("a chain has no parallel item", () => {
    const out = dependencyMap([node("A"), node("B", "A")], free);
    assert.equal(out.parallel, false);
    assert.doesNotMatch(out.mermaid, /classDef/);
  });

  test("a dotted line says what keeps two items of a step apart", () => {
    const out = dependencyMap([node("A"), node("B"), node("C")], {
      apart: (a, b) => (a.id === "A" && b.id === "B" ? "shares x.ts" : null)
    });
    assert.match(out.mermaid, /NA -\.-\|"shares x\.ts"\| NB/);
    assert.match(out.mermaid, /Step 1: up to 2 at once/);
  });

  test("labels cannot break the graph, and a cycle does not hang it", () => {
    const out = dependencyMap(
      [
        { id: "A", title: 'Say "hi" to `<b>`', depends_on: ["B"] },
        node("B", "A")
      ],
      free
    );
    assert.match(out.mermaid, /NA\["A Say 'hi' to b"\]/);
  });
});

describe("orchestrate map", () => {
  test("ten independent milestones are one parallel step", () => {
    const ids = Array.from({ length: 10 }, (_, i) =>
      String(i + 1).padStart(2, "0")
    );
    writeEpic(ids.map((id) => [id, "", `src/${id}.ts`]));
    const { steps, largest } = map().output;
    assert.equal(steps.length, 1);
    assert.deepEqual(steps[0].together, ids);
    assert.equal(largest.length, 10);
  });

  test("--write adds the map after the checklist, and the epic still parses", () => {
    writeEpic(
      [
        ["01", "", "a.ts"],
        ["02", "01", "b.ts"],
        ["03", "01", "c.ts"],
        ["gate", "03", null],
        ["04", "", "d.ts"]
      ],
      { after: ["", "The order is free after 01."] }
    );
    const before = parseEpic(index).milestones;
    assert.equal(map("--verify").exitCode, 1);
    assert.equal(map().output.status, "missing");
    assert.equal(map("--write").output.status, "written");
    const text = readFileSync(index, "utf8");
    const order = [
      "- [ ] 04",
      "The order is free",
      "### Milestone Map",
      "```mermaid",
      "## Parallel Work"
    ].map((s) => text.indexOf(s));
    assert.deepEqual(
      order,
      [...order].sort((a, b) => a - b)
    );
    assert.ok(!order.includes(-1));
    assert.match(text, /\{\{".*Approve the launch"\}\}/);
    assert.deepEqual(parseEpic(index).milestones, before);
    // Writing again changes nothing.
    assert.equal(map("--write").output.status, "current");
    assert.equal(readFileSync(index, "utf8"), text);
    assert.equal(map("--verify").exitCode, 0);
  });

  test("a changed dependency makes the map stale, and --write replaces it", () => {
    writeEpic([
      ["01", "", "a.ts"],
      ["02", "", "b.ts"]
    ]);
    map("--write");
    writeFileSync(
      index,
      readFileSync(index, "utf8").replace("`02_m.md`", "`02_m.md` (needs 01)")
    );
    const stale = map("--verify");
    assert.equal(stale.exitCode, 1);
    assert.equal(stale.output.status, "stale");
    map("--write");
    const text = readFileSync(index, "utf8");
    assert.equal(text.match(/### Milestone Map/g).length, 1);
    assert.match(text, /N01 --> N02/);
    assert.match(text, /## Parallel Work/);
  });

  test("shared files, resources and a sequential mode stop parallel work", () => {
    const rows = [
      ["01", "", "src/a.ts"],
      ["02", "", "src/a.ts"],
      ["03", "", "src/c.ts"]
    ];
    writeEpic(rows, { resources: ["- 01, 03: gpu"] });
    const { mermaid, largest } = {
      ...map().output,
      mermaid: map().output.markdown
    };
    assert.match(mermaid, /N01 -\.-\|"shares src\/a\.ts"\| N02/);
    assert.match(mermaid, /N01 -\.-\|"shares gpu"\| N03/);
    assert.deepEqual(largest, ["02", "03"]);
    writeEpic(rows, { mode: "sequential" });
    assert.equal(map().output.parallel, false);
  });

  test("usage errors", () => {
    assert.throws(() => orchestrate(["map"]), { exitCode: 2 });
    writeEpic([["01", "", "a.ts"]]);
    assert.throws(() => map("--write", "--verify"), { exitCode: 2 });
  });
});

describe("plan map", () => {
  const TASKS = `# 01 M

**Branch**: \`feature/m\`

## Tasks

- [ ] T1 Types
- [ ] T2 Client
- [ ] T3 Server

### T1 Types

**Goal**: g
**Files**: src/types.ts

### T2 Client

**Goal**: g
**Depends**: T1
**Files**: src/client.ts

### T3 Server

**Goal**: g
**Depends**: T1
**Files**: src/server.ts
`;

  test("--write puts the Task Map between the checklist and the tasks", () => {
    const file = join(tmp, "01.md");
    writeFileSync(file, TASKS);
    const { output } = plan(["map", file, "--write"]);
    assert.equal(output.status, "written");
    assert.deepEqual(output.largest, ["T2", "T3"]);
    const text = readFileSync(file, "utf8");
    assert.ok(text.indexOf("### Task Map") < text.indexOf("### T1 Types"));
    assert.ok(text.indexOf("- [ ] T3") < text.indexOf("### Task Map"));
    const strip = (t) =>
      parseTaskList(t).packages.map((p) => ({ ...p, line: 0 }));
    assert.deepEqual(strip(text), strip(TASKS));
    assert.equal(plan(["map", file, "--verify"]).exitCode, 0);
  });

  test("a task without files runs alone", () => {
    const file = join(tmp, "01.md");
    writeFileSync(file, TASKS.replace("**Files**: src/server.ts\n", ""));
    const { output } = plan(["map", file]);
    assert.equal(output.parallel, false);
    assert.match(output.markdown, /no file list in T3/);
  });
});
