import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { readEpic, untickedRows } from "../lib/orchestrate/epic.mjs";
import { nextUnit, validateGraph } from "../lib/orchestrate/graph.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, "..", "orchestrate.mjs");
const RUNS = join(HERE, "..", "runs.mjs");
const BAKERY = join(HERE, "fixtures", "epics", "2026-03-02_bakery-orders");

let tmp;
let home;
let shop;
let pulls;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "esp-epic-"));
  home = join(tmp, "home");
  shop = join(tmp, "shop");
  pulls = join(tmp, "pulls.json");
  mkdirSync(home);
  mkdirSync(shop);
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({ version: 1, runs: { root: join(tmp, "runs") } })
  );
  for (const args of [
    ["init", "-q", "-b", "main"],
    ["remote", "add", "origin", "https://github.com/o/shop.git"]
  ])
    assert.equal(spawnSync("git", args, { cwd: shop }).status, 0);
  writeFileSync(pulls, "[]");
  // Answers `gh pr list` from pulls.json, and records each call.
  writeFileSync(
    join(tmp, "gh.mjs"),
    `import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(join(tmp, "calls"))}, args.join(" ") + "\\n");
const value = (name) => args[args.indexOf(name) + 1];
let list = JSON.parse(readFileSync(${JSON.stringify(pulls)}, "utf8"));
if (list.error) {
  process.stderr.write(list.error);
  process.exit(1);
}
if (args.includes("--head")) list = list.filter((p) => p.headRefName === value("--head"));
process.stdout.write(JSON.stringify(list.slice(0, Number(value("--limit")))));
`
  );
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function cli(script, ...args) {
  const r = spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      ESP_SKILLS_HOME: home,
      ESP_GH_CMD: JSON.stringify([process.execPath, join(tmp, "gh.mjs")])
    }
  });
  return { code: r.status, stderr: r.stderr, stdout: r.stdout };
}

function intake(index, ...args) {
  const r = cli(SCRIPT, "intake", "--epic", index, ...args);
  assert.equal(r.code, 0, r.stderr);
  return JSON.parse(r.stdout);
}

function refused(index, ...args) {
  const r = cli(SCRIPT, "intake", "--epic", index, ...args);
  assert.notEqual(r.code, 0);
  assert.equal(r.stdout, "");
  return r.stderr;
}

const planText = (branch, files) =>
  `# Plan\n\n**Branch**: \`${branch}\`\n\n## Tasks\n\n${files
    .map((_, i) => `- [ ] T${i + 1} Step\n`)
    .join("")}${files
    .map(
      (f, i) =>
        `\n### T${i + 1} Step\n\n**Goal**: A step.\n${f ? `**Files**: ${f}\n` : ""}`
    )
    .join("")}`;

/** An epic in the shop checkout: its rows, its plans by file name. */
function epic(body, plans = {}) {
  const dir = join(shop, "tasks", "2026-04-01_tea-room");
  mkdirSync(dir, { recursive: true });
  const index = join(dir, "00_tea-room.md");
  writeFileSync(index, `# Tea Room\n\n## Milestones\n\n${body}`);
  for (const [name, text] of Object.entries(plans))
    writeFileSync(join(dir, name), text);
  return index;
}

/** Plans `01_a.md`, `02_b.md`, ... each with its own branch and file. */
const simplePlans = (...names) =>
  Object.fromEntries(
    names.map((n) => [
      `${n}.md`,
      planText(`feature/${n.replace("_", "-")}`, [`src/${n}.js`])
    ])
  );

/** The bakery fixture with one generated plan per linked document. */
function bakery({ openGate = false } = {}) {
  const dir = join(shop, "tasks", basename(BAKERY));
  cpSync(BAKERY, dir, { recursive: true });
  const index = join(dir, "00_bakery-orders.md");
  let text = readFileSync(index, "utf8");
  if (openGate) {
    text = text.replace("- [ ] **Owner gate**", "- [x] **Owner gate**");
    writeFileSync(index, text);
  }
  for (const [, name, slug] of text.matchAll(/\((\d+[a-z]?_([a-z-]+)\.md)\)/g))
    writeFileSync(
      join(dir, name),
      planText(`feature/${slug}`, [`src/${slug}/a.js`, `src/${slug}/b.js`])
    );
  return index;
}

const pull = (headRefName, state = "MERGED", extra = {}) => ({
  number: 1,
  url: `https://github.com/o/shop/pull/${headRefName.length}`,
  state,
  headRefName,
  baseRefName: "main",
  mergeCommit: state === "MERGED" ? { oid: "abc1234" } : null,
  isCrossRepository: false,
  ...extra
});
const setPulls = (list) => writeFileSync(pulls, JSON.stringify(list));
const unit = (out, id) => out.units.find((u) => u.id === id);

describe("a long sequential epic", () => {
  test("gives its milestones, its gate, its dependencies and its mode", () => {
    const out = intake(bakery());
    const ships = out.units.filter((u) => u.kind === "ship");
    const gates = out.units.filter((u) => u.kind === "gate");
    assert.equal(ships.length, 42);
    assert.deepEqual(
      gates.map((g) => g.id),
      ["owner-gate"]
    );
    assert.equal(out.mode, "sequential");
    assert.deepEqual(
      out.order,
      out.units.map((u) => u.id)
    );
    const deps = (id) => unit(out, id).depends_on;
    assert.deepEqual(deps("01"), []);
    assert.deepEqual(deps("07"), ["02", "04", "06"]);
    assert.deepEqual(deps("17b"), ["17a"]);
    assert.equal(deps("owner-gate").length, 19);
    assert.deepEqual(deps("18"), ["17", "owner-gate"]);
    assert.deepEqual(deps("30"), ["23", "27c", "28", "29", "owner-gate"]);
    assert.equal(deps("37").length, 42);
    const at = out.units.findIndex((u) => u.kind === "gate");
    for (const u of out.units.slice(at + 1))
      assert.ok(u.depends_on.includes("owner-gate"), u.id);
    const u = unit(out, "27c");
    assert.equal(u.title, "Crate Tracking");
    assert.equal(u.branch, "feature/crate-tracking");
    assert.deepEqual(u.files, [
      "src/crate-tracking/a.js",
      "src/crate-tracking/b.js"
    ]);
    assert.equal(u.run_dir, join(tmp, "runs", "bakery-orders-27c"));
    assert.deepEqual(out.next, {
      id: "01",
      kind: "ship",
      state: "not-started"
    });
  });

  const mergeFirst = (index, count) => {
    const ships = intake(index).units.filter((u) => u.kind === "ship");
    setPulls(ships.slice(0, count).map((u) => pull(u.branch)));
    return ships;
  };

  test("milestones up to number 24 merged and an opened gate: 25 is next", () => {
    const index = bakery({ openGate: true });
    const ships = mergeFirst(index, 26);
    assert.equal(ships[25].id, "24");
    const out = intake(index);
    assert.equal(unit(out, "owner-gate").state, "opened");
    assert.equal(unit(out, "24").merge_commit, "abc1234");
    assert.equal(out.next.id, "25");
  });

  test("24 merged pull requests and an opened gate: the 25th milestone is next", () => {
    const index = bakery({ openGate: true });
    const ships = mergeFirst(index, 24);
    assert.equal(intake(index).next.id, ships[24].id);
  });

  test("a closed gate is what comes next once every row above it merged", () => {
    const index = bakery();
    mergeFirst(index, 19);
    assert.deepEqual(intake(index).next, {
      id: "owner-gate",
      kind: "gate",
      state: "closed"
    });
  });
});

describe("unit states", () => {
  const rows =
    "- [ ] [01 A](01_a.md)\n- [x] [02 B](02_b.md)\n- [ ] [03 C](03_c.md)\n- [ ] [04 D](04_d.md)\n- [ ] [05 E](05_e.md)\n";
  const build = () =>
    epic(rows, simplePlans("01_a", "02_b", "03_c", "04_d", "05_e"));
  const states = (out) => out.units.map((u) => u.state);

  test("come from GitHub, then from the run directory, never from the tick", () => {
    const index = build();
    setPulls([
      pull("feature/01-a", "CLOSED"),
      pull("feature/01-a"),
      pull("feature/03-c", "OPEN"),
      pull("feature/04-d", "CLOSED"),
      pull("feature/05-e", "MERGED", { isCrossRepository: true })
    ]);
    const run = join(tmp, "runs", "tea-room-04");
    mkdirSync(run, { recursive: true });
    writeFileSync(join(run, "ship.json"), "{}");
    const out = intake(index);
    assert.deepEqual(states(out), [
      "merged",
      "not-started",
      "open-pr",
      "resumable",
      "not-started"
    ]);
    assert.equal(out.warnings.length, 1);
    assert.match(out.warnings[0], /^line 6: milestone 02 is ticked/);
  });

  test("a branch past the list limit is read by its name", () => {
    const index = build();
    setPulls([
      ...Array.from({ length: 500 }, (_, i) => pull(`other-${i}`)),
      pull("feature/01-a")
    ]);
    assert.equal(states(intake(index))[0], "merged");
  });

  test("a failing gh stops the command", () => {
    const index = build();
    setPulls({ error: "not logged in" });
    assert.match(refused(index), /gh pr list failed: not logged in/);
  });

  test("a checkout with no origin is refused", () => {
    const index = build();
    spawnSync("git", ["remote", "remove", "origin"], { cwd: shop });
    assert.match(refused(index), /No origin for/);
  });
});

describe("rows and mode", () => {
  test("reads both row forms, wrapped rows and dependencies in a longer note", () => {
    const index = epic(
      "- [ ] 01 Kettle store: `01_a.md`\n- [/] [M2 Cup [small] shelf](./02_b.md#tasks)\n  (owner, needs M1)\n- [ ] [02b Saucers](02b_c.md) (needs 1 and 2)\n- A note about the order\n",
      simplePlans("01_a", "02_b", "02b_c")
    );
    const out = intake(index);
    assert.deepEqual(
      out.units.map((u) => [u.id, u.title, u.depends_on]),
      [
        ["01", "Kettle store", []],
        ["02", "Cup [small] shelf", ["01"]],
        ["02b", "Saucers", ["01", "02"]]
      ]
    );
    assert.equal(out.mode, "auto");
  });

  test("a gate in an auto epic holds only the rows below it", () => {
    const index = epic(
      "- [ ] [01 A](01_a.md)\n- [ ] Owner tastes the tea (needs 01)\n- [ ] [02 B](02_b.md)\n- [ ] **Owner tastes the tea**\n",
      simplePlans("01_a", "02_b")
    );
    setPulls([pull("feature/01-a")]);
    const out = intake(index);
    assert.deepEqual(
      out.units.map((u) => [u.id, u.depends_on]),
      [
        ["01", []],
        ["owner-tastes-the-tea", ["01"]],
        ["02", ["owner-tastes-the-tea"]],
        ["owner-tastes-the-tea-2", ["01", "owner-tastes-the-tea", "02"]]
      ]
    );
    assert.equal(out.next.id, "owner-tastes-the-tea");
  });

  test("a task with no file list leaves the files of its milestone unknown", () => {
    const index = epic("- [ ] [01 A](01_a.md)\n", {
      "01_a.md": planText("feature/a", ["src/a.js", null])
    });
    const [u] = intake(index).units;
    assert.equal(u.files, null);
    assert.deepEqual(u.files_missing, ["T2"]);
  });

  const row = "- [ ] [01 A](01_a.md)\n- [ ] [02 B](02_b.md)\n\n";
  for (const [text, mode] of [
    ["This epic has a strictly\nsequential checklist.", "sequential"],
    ["- No milestone starts before the previous one is merged", "sequential"],
    [
      "Take the milestones by order of number and finish one at a time.",
      "sequential"
    ],
    ["Milestones are not strictly sequential.", "auto"],
    ["Browser tests run one at a time.", "auto"],
    ["```text\nMilestones run strictly in order\n```", "auto"],
    [
      "Milestones run strictly in order.\n\n## Parallel Work\n\n**Mode**: `auto`",
      "auto"
    ],
    ["## Parallel Work\n\n- **Mode**: sequential", "sequential"]
  ])
    test(`${JSON.stringify(text)} is ${mode}`, () => {
      const index = epic(`${row}${text}\n`, simplePlans("01_a", "02_b"));
      assert.equal(intake(index).mode, mode);
    });

  test("Parallel Work gives the exclusive resources of each milestone", () => {
    const index = epic(
      `${row}## Parallel Work\n\n**Mode**: \`auto\`\n\nExclusive resources:\n\n- 01, 02: Oven\n- 2: \`port 5173\`, oven\n`,
      simplePlans("01_a", "02_b")
    );
    assert.deepEqual(
      intake(index).units.map((u) => u.resources),
      [["oven"], ["oven", "port 5173"]]
    );
  });

  test("the example index gives the expected graph", () => {
    const example = readFileSync(
      join(HERE, "..", "..", "references", "examples", "loop-plan-index.md"),
      "utf8"
    );
    const names = [
      "01_local-store",
      "02_sync-protocol",
      "03_conflict-resolution",
      "04_offline-indicator"
    ];
    const index = epic(
      "",
      Object.fromEntries(
        names.map((n) => [
          `${n}.md`,
          planText(`feature/${n.replace("_", "-")}`, [`src/${n}.js`])
        ])
      )
    );
    writeFileSync(index, example);
    const out = intake(index);
    assert.equal(out.mode, "auto");
    assert.deepEqual(
      out.units.map((u) => [u.id, u.depends_on, u.resources]),
      [
        ["01", [], []],
        ["02", ["01"], ["dev server", "port 5173"]],
        ["03", ["02"], []],
        ["04", ["01"], ["dev server", "port 5173"]]
      ]
    );
  });
});

describe("an unreadable epic", () => {
  const good = "- [ ] [01 A](01_a.md)\n";
  for (const [name, bad, message] of [
    ["no space in the box", "- [] [02 B](02_b.md)", /unreadable row/],
    ["an unknown mark", "- [xx] [02 B](02_b.md)", /unreadable row/],
    ["an empty row", "- [ ]", /unreadable row/],
    ["no checkbox", "- [02 B](02_b.md)", /no checkbox/],
    ["a table row", "| [02 B](02_b.md) |", /no checkbox/],
    ["a nested row", "  - [ ] [02 B](02_b.md)", /nested checkbox/],
    ["a missing plan", "- [ ] [02 B](02_x.md)", /plan not found: 02_x\.md/],
    ["a wrong number", "- [ ] [03 B](02_b.md)", /links the plan of 02/],
    ["a duplicate", "- [ ] [1 B](01_b.md)", /already on line 5/],
    ["a struck row", "- [ ] ~~[02 B](02_b.md)~~", /no milestone number/],
    ["a link to no document", "- [ ] [02 B](#b)", /not a plan document/],
    ["an unknown need", "- [ ] [02 B](02_b.md) (needs 09)", /milestone 09/],
    ["a vague need", "- [ ] [02 B](02_b.md) (needs the oven)", /"the oven"/],
    ["a need of itself", "- [ ] [02 B](02_b.md) (needs 02)", /needs itself/],
    ["a bare need", "- [ ] [02 B](02_b.md) needs 01", /in parentheses/],
    ["another wording", "- [ ] [02 B](02_b.md) (after 01)", /"\(after 01\)"/]
  ])
    test(`${name} is an error with its line`, () => {
      const index = epic(`${good}${bad}\n`, simplePlans("01_a", "02_b"));
      const err = refused(index);
      assert.match(err, /line 6: /);
      assert.match(err, message);
    });

  test("every error is listed, the ones of other sections included", () => {
    const index = epic(
      `${good}- [ ] [02 B](02_b.md)\n\n## Parallel Work\n\n**Mode**: fast\n\n- 07: oven\n- the oven\n\n## Later\n\n- [ ] [03 C](03_c.md)\n`,
      { ...simplePlans("01_a"), "02_b.md": "# B\n" }
    );
    const err = refused(index);
    assert.match(err, /5 errors/);
    assert.match(err, /line 6: 02_b\.md names no branch/);
    assert.match(err, /line 10: the mode must be one of sequential, auto/);
    assert.match(err, /line 12: resources of unknown milestone 07/);
    assert.match(err, /line 13: unreadable resources/);
    assert.match(err, /line 17: milestone row outside/);
  });

  test("a shared branch, a cycle and a missing section are refused", () => {
    const plans = simplePlans("01_a", "02_b");
    assert.match(
      refused(
        epic(`${good}- [ ] [02 B](02_b.md)\n`, {
          ...plans,
          "02_b.md": plans["01_a.md"]
        })
      ),
      /line 6: 02_b\.md has the branch of milestone 01/
    );
    assert.match(
      refused(
        epic(
          "- [ ] [01 A](01_a.md) (needs 02)\n- [ ] [02 B](02_b.md) (needs 01)\n",
          plans
        )
      ),
      /cycle: 01 -> 02 -> 01/
    );
    const index = epic(good, plans);
    writeFileSync(index, "# Tea Room\n");
    assert.match(refused(index), /no ## Milestones section/);
    assert.match(refused(join(tmp, "none.md")), /Epic index not found/);
  });
});

describe("recording", () => {
  const rows = "- [ ] [01 A](01_a.md)\n- [ ] [02 B](02_b.md) (needs 01)\n";

  test("without --record nothing is written", () => {
    const index = epic(rows, simplePlans("01_a", "02_b"));
    const before = readdirSync(tmp, { recursive: true }).sort();
    assert.equal(intake(index).recorded, false);
    assert.equal(existsSync(join(tmp, "runs")), false);
    assert.deepEqual(
      readdirSync(tmp, { recursive: true })
        .filter((p) => p !== "calls")
        .sort(),
      before
    );
    assert.match(refused(index, "--record"), /--run-dir <path> is required/);
  });

  test("--record writes the graph, with the landed units marked, and can run again", () => {
    const index = epic(rows, simplePlans("01_a", "02_b"));
    setPulls([pull("feature/01-a"), pull("feature/02-b", "OPEN")]);
    const run = join(tmp, "run");
    const ok = (r) => assert.equal(r.code, 0, r.stderr);
    ok(cli(RUNS, "create", "tea", "--run-dir", run));
    ok(
      cli(
        SCRIPT,
        ...["init", "--run-dir", run, "--request", "Ship the epic"],
        ...["--project-dir", shop]
      )
    );
    intake(index, "--run-dir", run, "--record");
    const out = intake(index, "--run-dir", run, "--record");
    assert.equal(out.recorded, true);
    const read = (name) => JSON.parse(readFileSync(join(run, name), "utf8"));
    const graph = read("graph.json");
    assert.equal(graph.mode, "auto");
    assert.equal(graph.epic.slug, "tea-room");
    assert.equal(graph.units[1].settings.branch, "feature/02-b");
    assert.deepEqual(graph.units[1].files, ["src/02_b.js"]);
    const { units, phase } = read("orchestrate.json");
    assert.equal(phase, "run");
    assert.equal(units["01"].status, "merged");
    assert.equal(units["01"].merge_commit, "abc1234");
    assert.equal(units["02"].status, "pending");
    assert.match(units["02"].pr, /\/pull\//);
    // A milestone merged before the run is never housekept by it.
    assert.equal(units["01"].housekept, true);
    assert.equal(units["02"].housekept, false);
  });

  test("a milestone with an esp-ship run is offered to a child that resumes it", () => {
    const rows = "- [ ] [01 A](01_a.md)\n- [ ] [02 B](02_b.md)\n";
    const more = "- [ ] [03 C](03_c.md)\n- [ ] [04 D](04_d.md)\n";
    const index = epic(
      rows + more,
      simplePlans("01_a", "02_b", "03_c", "04_d")
    );
    setPulls([pull("feature/03-c", "OPEN"), pull("feature/04-d", "OPEN")]);
    for (const n of ["01", "03"]) {
      const left = join(tmp, "runs", `tea-room-${n}`);
      mkdirSync(left, { recursive: true });
      writeFileSync(join(left, "ship.json"), "{}");
    }
    const run = join(tmp, "run");
    const ok = (...args) => {
      const r = cli(...args);
      assert.equal(r.code, 0, r.stderr);
      return r.stdout;
    };
    ok(RUNS, "create", "tea", "--run-dir", run);
    ok(
      SCRIPT,
      ...["init", "--run-dir", run, "--request", "Ship the epic"],
      ...["--project-dir", shop, "--max-parallel", "4"]
    );
    intake(index, "--run-dir", run, "--record");
    const { start } = JSON.parse(ok(SCRIPT, "schedule", "--run-dir", run));
    assert.deepEqual(
      start.map((u) => [u.id, u.resume ?? false]),
      [
        ["01", true],
        ["02", false],
        ["03", true],
        ["04", false]
      ]
    );
  });

  test("--graph and --epic together are a usage error", () => {
    const r = cli(SCRIPT, "intake", "--epic", "a.md", "--graph", "b.json");
    assert.equal(r.code, 2);
  });
});

describe("the graph of a request", () => {
  test("accepts one ship unit, and every session kind", () => {
    const one = [{ id: "a", kind: "ship", repo: "o/shop", brief: "Add tea" }];
    assert.deepEqual(validateGraph({ units: one }), []);
    assert.deepEqual(
      validateGraph({
        mode: "sequential",
        units: [
          ...one,
          { id: "b", kind: "plan", repo: "o/shop", brief: "Plan it" },
          { id: "c", kind: "fix", repo: "o/shop", brief: "Fix it" },
          { id: "d", kind: "investigate", brief: "Find out" },
          { id: "e", kind: "gate", depends_on: ["a"] }
        ]
      }),
      []
    );
  });

  test("names what a session unit lacks", () => {
    const errors = validateGraph({
      mode: "fast",
      units: [
        { id: "a", kind: "ship", files: "x" },
        { id: "b", kind: "investigate", resources: [1] }
      ]
    }).join("\n");
    for (const message of [
      /mode: expected one of sequential, auto/,
      /unit a\.repo: required/,
      /unit a: a ship unit needs a brief or a plan_path/,
      /unit a\.files: expected a list/,
      /unit b: a unit of kind investigate needs a brief/,
      /unit b\.resources: expected a list/
    ])
      assert.match(errors, message);
  });

  test("nextUnit prefers work over a closed gate, unless sequential", () => {
    const units = [
      { id: "g", kind: "gate" },
      { id: "a", kind: "ship" },
      { id: "b", kind: "ship", depends_on: ["g"] }
    ];
    const none = () => false;
    assert.equal(nextUnit({ units }, none).id, "a");
    assert.equal(nextUnit({ units, mode: "sequential" }, none).id, "g");
    assert.equal(nextUnit({ units }, (id) => id === "a").id, "g");
    assert.equal(
      nextUnit({ units }, () => true),
      null
    );
  });
});

describe("several repositories", () => {
  /** A checkout of `repo` beside the shop, with its own project config. */
  function checkout(name, repo, config = {}) {
    const dir = join(tmp, name);
    mkdirSync(join(dir, ".esp-skills"), { recursive: true });
    for (const args of [
      ["init", "-q", "-b", "main"],
      ["remote", "add", "origin", `https://github.com/${repo}.git`]
    ])
      assert.equal(spawnSync("git", args, { cwd: dir }).status, 0);
    writeFileSync(
      join(dir, ".esp-skills", "config.json"),
      JSON.stringify({ version: 1, ...config })
    );
    return dir;
  }
  const RELEASE = {
    release: { branch: "changeset-release/main", workflow: "release.yml" }
  };
  const graphOf = (index) =>
    readEpic(index, {
      env: {
        ...process.env,
        ESP_SKILLS_HOME: home,
        ESP_GH_CMD: JSON.stringify([process.execPath, join(tmp, "gh.mjs")])
      }
    }).graph;
  const rows = (...lines) => lines.map((l) => `- [ ] ${l}\n`).join("");
  const REPOS = "\n## Repositories\n\n- `acme/kitchen-lib`: 01, 02\n";
  const four = (repos = REPOS, plans = {}) =>
    epic(
      rows(
        "[01 Oven](01_a.md)",
        "[02 Sink](02_b.md)",
        "[03 Menu](03_c.md) (needs 01, 02)",
        "[04 Till](04_d.md)"
      ) + repos,
      { ...simplePlans("01_a", "02_b", "03_c", "04_d"), ...plans }
    );

  test("each milestone gets its repository, its checkout and one release before what needs it", () => {
    const lib = checkout("kitchen-lib", "acme/kitchen-lib", RELEASE);
    const index = four();
    const out = intake(index);
    assert.deepEqual(
      out.units.map((u) => [u.id, u.kind, u.repo]),
      [
        ["01", "ship", "acme/kitchen-lib"],
        ["02", "ship", "acme/kitchen-lib"],
        ["01-release", "release", "acme/kitchen-lib"],
        ["03", "ship", "o/shop"],
        ["04", "ship", "o/shop"]
      ]
    );
    const release = out.units[2];
    assert.deepEqual(release.depends_on, ["01", "02"]);
    assert.deepEqual(unit(out, "03").depends_on, ["01", "02", release.id]);
    assert.deepEqual(unit(out, "04").depends_on, []);
    const graph = graphOf(index);
    const node = graph.units.find((u) => u.id === release.id);
    assert.equal(node.release.workflow, "release.yml");
    assert.equal(basename(node.repo_dir), basename(lib));
    assert.equal(graph.epic.repo, "o/shop");
  });

  test("with a {repo} root, every milestone run is under the repository of the index", () => {
    checkout("kitchen-lib", "acme/kitchen-lib");
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({ runs: { root: join(tmp, "all", "{repo}", "runs") } })
    );
    const out = intake(four());
    assert.deepEqual(
      out.units.map((u) => u.run_dir),
      ["01", "02", "03", "04"].map((id) =>
        join(tmp, "all", "shop", "runs", `tea-room-${id}`)
      )
    );
  });

  test("a repository that declares no release gets no release unit", () => {
    checkout("kitchen-lib", "acme/kitchen-lib");
    const out = intake(four());
    assert.deepEqual(
      out.units.map((u) => u.kind),
      ["ship", "ship", "ship", "ship"]
    );
  });

  test("the run never merges more than the other repository allows", () => {
    checkout("kitchen-lib", "acme/kitchen-lib", {
      ...RELEASE,
      ship: { merge_policy: "human" }
    });
    const graph = graphOf(four());
    const merge = (id) => graph.units.find((u) => u.id === id).settings.merge;
    assert.equal(merge("01"), "human");
    assert.equal(merge("01-release"), "human");
    assert.equal(merge("03"), "auto");
  });

  test("two repositories may use one branch name, one repository may not", () => {
    checkout("kitchen-lib", "acme/kitchen-lib", RELEASE);
    const same = { "03_c.md": planText("feature/01-a", ["src/c.js"]) };
    assert.equal(unit(intake(four(REPOS, same)), "03").kind, "ship");
    assert.match(refused(four("", same)), /has the branch of milestone 01/);
  });

  test("a missing or wrong checkout stops the intake and names the setting", () => {
    assert.match(
      refused(four()),
      /no checkout beside[\s\S]*orchestrate\.repos/
    );
    checkout("kitchen-lib", "acme/other");
    const text = refused(four());
    assert.match(text, /acme\/kitchen-lib/);
    assert.match(text, /orchestrate\.repos/);
  });

  test("an unknown or repeated milestone and a bad name are errors with a line", () => {
    const text = refused(
      four(
        "\n## Repositories\n\n- `acme/kitchen-lib`: 01, 09\n- `acme/other`: 01\n- `kitchen`: 02\n"
      )
    );
    assert.match(text, /repository of unknown milestone 09/);
    assert.match(text, /milestone 01 already has a repository/);
    assert.match(text, /unreadable repository/);
  });

  test("the merged rows that no milestone ticked are found on the default branch", () => {
    checkout("kitchen-lib", "acme/kitchen-lib", RELEASE);
    const index = four();
    const git = (cwd, ...args) => {
      const r = spawnSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
        { cwd, encoding: "utf8" }
      );
      assert.equal(r.status, 0, r.stderr);
    };
    const graph = graphOf(index);
    writeFileSync(
      index,
      readFileSync(index, "utf8").replace("- [ ] [01", "- [x] [01")
    );
    const origin = join(tmp, "origin.git");
    git(tmp, "init", "-q", "--bare", "-b", "main", origin);
    git(shop, "remote", "set-url", "origin", origin);
    git(shop, "add", ".");
    git(shop, "commit", "-q", "-m", "Plan");
    git(shop, "push", "-q", "origin", "main");
    const merged = (id) => id !== "04";
    assert.deepEqual(untickedRows(graph, merged), ["02", "03"]);
    const alone = {
      ...graph,
      units: graph.units.filter((u) => u.repo === "o/shop")
    };
    assert.deepEqual(untickedRows(alone, merged), []);
  });

  test("a release is over once every milestone that needs it is merged", () => {
    checkout("kitchen-lib", "acme/kitchen-lib", RELEASE);
    const release = (out) => out.units.find((u) => u.kind === "release");
    assert.equal(release(intake(four())).state, "not-started");
    setPulls([
      pull("feature/01-a"),
      pull("feature/02-b"),
      pull("feature/03-c")
    ]);
    assert.equal(release(intake(four())).state, "used");
  });
});
