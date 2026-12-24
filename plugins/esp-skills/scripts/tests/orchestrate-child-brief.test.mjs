import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
  CHILD_BRIEF_MAX_LINES,
  CHILD_KINDS,
  childBrief,
  childBriefPath,
  launchPrompt,
  relevantContext,
  REPORT_STATUSES,
  writeChildBrief
} from "../lib/orchestrate/brief-child.mjs";
import { SCRIPTS_DIR } from "../lib/orchestrate/units.mjs";
import { addItem, resolveItem } from "../lib/orchestrate/queue.mjs";

const ENV = { ESP_RUNS_NOW: "2026-03-02T08:00:00.000Z" };
const slash = (p) => p.replace(/\\/g, "/");

let dir;
let index;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "esp child brief-"));
  index = join(dir, "bakery index.md");
  writeFileSync(
    index,
    "# Bakery\n\n## Decisions\n\n- SECRET-DECISION\n\n## Build Rules\n\n- SECRET-RULE\n"
  );
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const settings = (extra = {}) => ({
  merge: "auto",
  review: null,
  reviewers: [],
  max_rounds: 3,
  draft: false,
  branch: null,
  checks: "required",
  timeout_minutes: null,
  ...extra
});

/** One unit of each kind, as graph.json holds them. */
function unitOf(kind, extra = {}) {
  const base = {
    id: `U-${kind}`,
    kind,
    title: `The ${kind} unit of the bakery`,
    repo: "o/bakery",
    repo_dir: "/bakery",
    depends_on: [],
    plan_path: null,
    brief: `Do the ${kind} work.`,
    settings: settings(),
    pr: null,
    files: null,
    run_dir: null
  };
  if (kind === "ship") {
    base.plan_path = join(dir, "plans", "03 ovens.md");
    base.brief = null;
    base.settings = settings({ branch: "feature/ovens" });
    base.run_dir = join(dir, "runs", "bakery-M03");
  }
  if (kind === "adopt") base.pr = "https://github.com/o/bakery/pull/7";
  if (kind === "await-pr") base.match = { head: "bot/version" };
  if (kind === "fix") base.settings = settings({ branch: "feature/ovens" });
  return { ...base, ...extra };
}

const optionsOf = (extra = {}) => ({
  runDir: dir,
  worktree: join(dir, "worktrees", "unit one"),
  attempt: 2,
  epic: { index, slug: "bakery", title: "Bakery" },
  ...extra
});
/** The pull request the wait of an await-pr unit found. */
const FOUND = "https://github.com/o/bakery/pull/9";
/** The options of a kind: an await-pr child starts with the found pull request. */
const optionsFor = (kind, extra = {}) =>
  optionsOf(kind === "await-pr" ? { pr: FOUND, ...extra } : extra);

const linesOf = (text) => text.trimEnd().split("\n");
const reportLine = (text) =>
  linesOf(text).find((l) => l.includes(" report --run-dir "));

describe("child briefs", () => {
  for (const kind of CHILD_KINDS)
    test(`the ${kind} brief is short and names its report and queue add commands`, () => {
      const unit = unitOf(kind);
      const text = childBrief(unit, optionsFor(kind));
      assert.ok(
        linesOf(text).length <= CHILD_BRIEF_MAX_LINES,
        `${linesOf(text).length} lines`
      );
      const script = slash(join(SCRIPTS_DIR, "orchestrate.mjs"));
      const report = reportLine(text);
      assert.ok(report, "a report command");
      for (const part of [
        script,
        "report --run-dir",
        slash(dir),
        `--unit ${unit.id}`,
        "--attempt 2",
        "--status <status>",
        "--summary"
      ])
        assert.ok(report.includes(part), `report names ${part}: ${report}`);
      assert.match(
        text,
        new RegExp(`queue add --run-dir .* --unit ${unit.id} --kind <kind>`)
      );
      assert.ok(text.includes(`Status: ${REPORT_STATUSES[kind].join(", ")}`));
      assert.match(text, /^## Goal$|^## Question$/m);
      assert.match(text, /^## Limits$/m);
      assert.match(text, /^## Decisions and Notes$/m);
      assert.ok(text.includes(slash(optionsOf().worktree)), "the worktree");
      assert.ok(!/\\/.test(text), "paths use forward slashes");
    });

  test("the build rules of the index are passed by path, never copied", () => {
    for (const kind of CHILD_KINDS) {
      const text = childBrief(unitOf(kind), optionsFor(kind));
      assert.ok(text.includes(slash(index)), `${kind}: the index path`);
      assert.match(text, /## Build Rules/);
      assert.ok(!text.includes("SECRET-RULE"), `${kind}: no copied rule`);
      assert.ok(!text.includes("SECRET-DECISION"));
    }
    const plain = childBrief(unitOf("fix"), optionsOf({ epic: null }));
    assert.match(plain, /AGENTS\.md/);
  });

  test("a ship brief runs esp-ship on its plan, or resumes its run", () => {
    const unit = unitOf("ship");
    const text = childBrief(unit, optionsOf());
    assert.match(
      text,
      /esp-skills:esp-ship --run-dir '[^']*bakery-M03' --parent-run .* --interactive off .*--branch feature\/ovens '[^']*03 ovens\.md'/
    );
    const resumed = childBrief(unit, optionsOf({ resume: true }));
    assert.match(
      resumed,
      /esp-skills:esp-ship --resume --run-dir '[^']*bakery-M03' --project-dir [^`]+`/
    );
    assert.match(resumed, /attempt 2, resumed/);
  });

  test("a ship brief says when to tick the index (D4)", () => {
    const unit = unitOf("ship");
    const alone = childBrief(unit, optionsOf({ alone: true }));
    assert.match(alone, /runs alone: before esp-ship starts, tick its row/);
    assert.ok(alone.includes(slash(index)));
    const beside = childBrief(unit, optionsOf({ alone: false }));
    assert.match(beside, /do not tick the index/);
    assert.doesNotMatch(beside, /tick its row/);
    for (const text of [alone, beside])
      assert.match(
        text,
        /outside this milestone .* goes to the queue with `queue add`, never into the diff/
      );
  });

  test("a unit of another repository never ticks the index, and a later one ticks for it", () => {
    const unit = unitOf("ship");
    const epic = { index, slug: "bakery", title: "Bakery", repo: "o/shop" };
    const away = childBrief(unit, optionsOf({ epic, away: true }));
    assert.match(away, /in another repository, o\/shop: .* tick no row/);
    assert.doesNotMatch(away, /tick its row/);
    const next = childBrief(unit, optionsOf({ alone: true, merged: ["01"] }));
    assert.match(next, /row is still open, among 01\./);
  });

  test("the brief gives the released versions", () => {
    const line = "acme/kitchen-lib published @acme/kitchen 1.2.0";
    const { path } = writeChildBrief(
      unitOf("ship"),
      optionsOf({ released: [line] })
    );
    assert.ok(readFileSync(path, "utf8").includes(line));
  });

  test("an adopt brief takes over its pull request, and needs one", () => {
    const text = childBrief(unitOf("adopt"), optionsOf());
    assert.match(text, /--pr https:\/\/github\.com\/o\/bakery\/pull\/7/);
    assert.throws(
      () => childBrief(unitOf("adopt", { pr: null }), optionsOf()),
      /needs pr/
    );
  });

  test("an await-pr brief adopts the pull request its wait found, and needs one", () => {
    const text = childBrief(unitOf("await-pr"), optionsFor("await-pr"));
    assert.match(text, /--pr https:\/\/github\.com\/o\/bakery\/pull\/9/);
    assert.match(text, /Take the open pull request .*pull\/9 to merge/);
    assert.throws(
      () => childBrief(unitOf("await-pr"), optionsOf()),
      /needs pr/
    );
  });

  test("a resumed await-pr brief resumes the run of the pull request its wait found", () => {
    const text = childBrief(
      unitOf("await-pr"),
      optionsFor("await-pr", { resume: true })
    );
    assert.match(text, /--resume --run-dir /);
    assert.doesNotMatch(text, /--pr https:/);
  });

  test("a fix brief works on its branch, or ships its own pull request", () => {
    assert.match(
      childBrief(unitOf("fix"), optionsOf()),
      /existing branch feature\/ovens.*Open no new pull request/
    );
    const own = childBrief(
      unitOf("fix", { settings: settings() }),
      optionsOf()
    );
    assert.match(own, /esp-skills:esp-ship .*Task section above/);
    assert.match(own, /Do the fix work\./);
  });

  test("a plan brief runs esp-epic at the autonomy of the run", () => {
    const text = childBrief(
      unitOf("plan"),
      optionsOf({ autonomy: "full-auto" })
    );
    assert.match(text, /esp-skills:esp-epic skill on the Task section/);
    assert.match(text, /\(full-auto\)/);
  });

  test("an investigate brief is read-only and reports its result file", () => {
    const text = childBrief(unitOf("investigate"), optionsOf());
    assert.match(text, /^## Question$/m);
    assert.match(text, /Read only/);
    const result = slash(join(dir, "units", "U-investigate", "result.md"));
    assert.ok(reportLine(text).includes(`--result '${result}'`));
    assert.ok(!reportLine(text).includes("--pr"));
  });

  test("long decisions, notes and tasks are cut to stay under the limit", () => {
    const many = (prefix) =>
      Array.from({ length: 40 }, (_, i) => `${prefix} ${i} ${"x".repeat(150)}`);
    const brief = Array.from({ length: 30 }, (_, i) => `step ${i}`).join("\n");
    for (const kind of CHILD_KINDS) {
      const text = childBrief(
        unitOf(kind, { brief, plan_path: null }),
        optionsFor(kind, {
          decisions: many("decision"),
          notes: many("note"),
          timeoutMinutes: 90
        })
      );
      const lines = linesOf(text);
      assert.ok(
        lines.length <= CHILD_BRIEF_MAX_LINES,
        `${kind}: ${lines.length}`
      );
      assert.ok(reportLine(text), `${kind}: still names its report`);
      assert.match(text, /earlier one\(s\) not shown/);
      assert.match(text, /decision 39/, "the newest decision is kept");
      assert.match(text, /Time: 90 minutes at most/);
    }
    const task = childBrief(unitOf("fix", { brief }), optionsOf());
    assert.match(task, /more line\(s\) in the unit's brief of graph\.json/);
  });

  test("the notes of the unit are never cut, and the repository is named", () => {
    const own = Array.from(
      { length: 20 },
      (_, i) => `fact ${i} ${"y".repeat(450)}`
    );
    const text = childBrief(
      unitOf("ship"),
      optionsFor("ship", { own, repo: "o/shop" })
    );
    for (const note of own) assert.ok(text.includes(`- ${note}\n`), note);
    assert.match(text, /Repository: o\/shop\./);
  });

  test("a unit kind with no child is refused", () => {
    for (const kind of ["gate", "check"])
      assert.throws(
        () => childBrief(unitOf(kind), optionsOf()),
        /No brief for a unit of kind/
      );
  });
});

describe("relevant decisions and notes", () => {
  test("only those of the unit or the whole run, with the answers that concern it", () => {
    writeFileSync(
      join(dir, "decisions.jsonl"),
      [
        { id: "D001", decision: "Bake at night", refs: ["U-ship"] },
        { id: "D002", decision: "Sell rye only", refs: ["U-other"] },
        "{torn",
        { id: "D003", decision: "No refs" }
      ]
        .map((d) => (typeof d === "string" ? d : JSON.stringify(d)))
        .join("\n")
    );
    writeFileSync(
      join(dir, "notes.md"),
      "# Run Notes\n\n- **run**: Ovens run hot\n- **U-ship** (operator): Use the left oven\n- **U-other**: Not this one\n- **orchestrator** (operator): Only 03-05\n"
    );
    const draft = (unit, title, blocks, applied = null) => ({
      unit,
      kind: "question",
      title,
      detail: null,
      evidence: [],
      choices: [
        { key: "a", text: "rye" },
        { key: "b", text: "wheat" }
      ],
      recommended: "a",
      applied,
      blocks
    });
    const { item } = addItem(dir, draft("U-ship", "Which flour?", []), ENV);
    resolveItem(dir, item.id, { option: "b", text: null, by: "owner" }, ENV);
    addItem(dir, draft("orchestrator", "Which oven?", ["U-ship"], "a"), ENV);
    addItem(dir, draft("U-other", "Which shop?", [], "a"), ENV);

    const { decisions, notes, own } = relevantContext(dir, "U-ship");
    assert.deepEqual(notes, ["Ovens run hot"]);
    assert.deepEqual(own, ["(owner) Use the left oven"]);
    assert.equal(decisions[0], "Bake at night");
    assert.match(decisions[1], /AO-1 Which flour\?: answered b \(wheat\)/);
    assert.match(decisions[2], /AO-2 Which oven\?: default a \(rye\) applied/);
    assert.equal(decisions.length, 3);
  });

  test("an empty run directory gives nothing", () => {
    assert.deepEqual(relevantContext(dir, "U-ship"), {
      decisions: [],
      notes: [],
      own: []
    });
  });
});

describe("launch", () => {
  test("the brief is written to briefs/<unit>.md and the prompt only points to it", () => {
    writeFileSync(
      join(dir, "notes.md"),
      "# Run Notes\n\n- **U-ship**: The mixer is slow\n"
    );
    const out = writeChildBrief(unitOf("ship"), optionsOf());
    assert.equal(out.path, childBriefPath(dir, "U-ship"));
    assert.equal(readFileSync(out.path, "utf8"), out.text);
    assert.match(out.text, /The mixer is slow/);
    assert.equal(out.prompt, launchPrompt(out.path));
    assert.equal(out.prompt.split("\n").length, 1);
    assert.ok(out.prompt.endsWith(slash(out.path)));
    assert.doesNotMatch(out.prompt, /["'`$\\]/, "nothing to quote");
    assert.ok(!out.prompt.includes("esp-ship"), "no brief text in the prompt");
  });
});
