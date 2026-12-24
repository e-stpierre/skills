import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  completedFromState,
  diffPlans,
  importTaskList,
  filesOverlap,
  parsePlan,
  parseTaskList,
  planBatches,
  renderPlan,
  synthesizePlan
} from "../plan.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, "..", "plan.mjs");
const RUNS = join(HERE, "..", "runs.mjs");
const REFERENCE = join(HERE, "..", "..", "references", "plan-format.md");

/** The example plan at the end of references/plan-format.md. */
function referenceExample() {
  const text = readFileSync(REFERENCE, "utf8");
  const example = text.slice(text.indexOf("## Example"));
  const m = /```markdown\r?\n([\s\S]*?)\r?\n```\s*$/.exec(example);
  assert.ok(m, "plan-format.md has an example plan");
  return `${m[1]}\n`;
}

const EXAMPLE = referenceExample();

function cli(args, script = SCRIPT, env = {}) {
  const r = spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env }
  });
  return {
    code: r.status,
    stdout: r.stdout,
    stderr: r.stderr,
    json: () => JSON.parse(r.stdout)
  };
}

const errorsOf = (text, opts) => parsePlan(text, opts).errors;

describe("parsePlan", () => {
  test("the reference example parses without errors", () => {
    const { plan, errors, warnings } = parsePlan(EXAMPLE);
    assert.deepEqual(errors, []);
    assert.deepEqual(warnings, []);
    assert.equal(plan.title, "Add OAuth login");
    assert.equal(plan.type, "feature");
    assert.equal(plan.version, 1);
    assert.equal(plan.created, "2026-11-08");
    assert.deepEqual(
      plan.context.map((c) => c.title),
      ["Architecture"]
    );
    assert.deepEqual(plan.open_questions, []);
    assert.deepEqual(plan.out_of_scope, ["Other OAuth providers"]);
    assert.equal(plan.milestones.length, 2);
    assert.deepEqual(plan.milestones[1], {
      id: "M2",
      title: "Add the login route",
      goal: "Users sign in with Google from the login page",
      complexity: "low",
      depends: ["M1"],
      files: ["src/routes/login.ts", "src/views/login.html"],
      tasks: [
        "Add `/auth/google` and `/auth/google/callback`",
        'Add the "Sign in with Google" button'
      ],
      acceptance: [
        "A successful callback creates a session and redirects to `/`"
      ],
      validation: ["pnpm test", "pnpm lint"]
    });
    assert.deepEqual(plan.milestones[0].depends, []);
  });

  test("ignores HTML comments and joins continuation lines", () => {
    const text = EXAMPLE.replace(
      "1. Add `src/auth/google.ts` with `authorizeUrl()` and `exchangeCode()`",
      "<!-- a comment -->\n1. Add `src/auth/google.ts`\n   with two functions"
    ).replace(
      "- **Goal**: The app can complete a Google OAuth flow and read the user profile",
      "- **Goal**: The app can complete a Google OAuth flow\n  and read the user profile"
    );
    const { plan, errors } = parsePlan(text);
    assert.deepEqual(errors, []);
    assert.equal(
      plan.milestones[0].tasks[0],
      "Add `src/auth/google.ts`\n   with two functions"
    );
    assert.equal(
      plan.milestones[0].goal,
      "The app can complete a Google OAuth flow and read the user profile"
    );
  });

  test("ignores headings inside code fences", () => {
    const text = EXAMPLE.replace(
      "2. Add unit tests with a mocked token endpoint",
      "2. Add unit tests:\n\n   ```text\n   ## Not a section\n   ### M9: not a milestone\n   ```"
    );
    const { plan, errors } = parsePlan(text);
    assert.deepEqual(errors, []);
    assert.equal(plan.milestones.length, 2);
  });

  test("accepts a byte order mark and CRLF line endings", () => {
    const text = String.fromCharCode(0xfeff) + EXAMPLE.replace(/\n/g, "\r\n");
    const { plan, errors } = parsePlan(text);
    assert.deepEqual(errors, []);
    assert.equal(plan.milestones.length, 2);
    assert.deepEqual(plan.milestones[1].validation, ["pnpm test", "pnpm lint"]);
  });

  test("warns on open questions", () => {
    const text = EXAMPLE.replace(
      "## Open Questions\n\n- None",
      "## Open Questions\n\n- Which scopes?"
    );
    const { plan, errors, warnings } = parsePlan(text);
    assert.deepEqual(errors, []);
    assert.deepEqual(plan.open_questions, ["Which scopes?"]);
    assert.match(warnings[0], /open question/);
  });

  const invalid = [
    [
      "missing frontmatter",
      (t) => t.replace(/^---[\s\S]*?---\n/, ""),
      /frontmatter: missing/
    ],
    [
      "wrong plan_format",
      (t) => t.replace("plan_format: 1", "plan_format: 2"),
      /plan_format must be 1/
    ],
    [
      "unknown frontmatter key",
      (t) => t.replace("version: 1", "version: 1\nmodel: opus"),
      /unknown key "model"/
    ],
    [
      "bad type",
      (t) => t.replace("type: feature", "type: epic"),
      /type must be one of/
    ],
    [
      "missing section",
      (t) =>
        t.replace(
          "## Risks\n\n- The provider rate-limits token exchanges during tests: the tests mock the endpoint\n\n",
          ""
        ),
      /missing section "## Risks"/
    ],
    [
      "empty list section",
      (t) =>
        t.replace(
          "## Out of Scope\n\n- Other OAuth providers",
          "## Out of Scope\n"
        ),
      /"## Out of Scope" needs list items/
    ],
    [
      "context after milestones",
      (t) => t.replace("## Risks", "## Notes\n\nlate\n\n## Risks"),
      /"## Notes" must come before/
    ],
    [
      "sections out of order",
      (t) =>
        t
          .replace("## Open Questions\n\n- None\n\n", "")
          .replace("## Risks", "## Open Questions\n\n- None\n\n## Risks"),
      /out of order/
    ],
    [
      "bad milestone heading",
      (t) =>
        t.replace(
          "### M2: Add the login route",
          "### Step 2: Add the login route"
        ),
      /heading must be/
    ],
    [
      "duplicate ID",
      (t) =>
        t
          .replace("### M2:", "### M1:")
          .replace("**Depends**: M1", "**Depends**: none"),
      /duplicate ID/
    ],
    [
      "missing field",
      (t) => t.replace("- **Complexity**: low\n", ""),
      /missing field "\*\*Complexity\*\*"/
    ],
    [
      "unknown field",
      (t) =>
        t.replace(
          "- **Complexity**: low",
          "- **Complexity**: low\n- **Model**: opus"
        ),
      /unknown field "Model"/
    ],
    [
      "bad complexity",
      (t) => t.replace("**Complexity**: low", "**Complexity**: extreme"),
      /complexity must be one of/
    ],
    [
      "unknown dependency",
      (t) => t.replace("**Depends**: M1", "**Depends**: M7"),
      /unknown milestone M7/
    ],
    [
      "forward dependency",
      (t) => t.replace("**Depends**: none", "**Depends**: M2"),
      /comes later/
    ],
    [
      "missing subsection",
      (t) =>
        t.replace(
          "#### Acceptance Criteria\n\n- A successful callback creates a session and redirects to `/`\n\n",
          ""
        ),
      /missing subsection "#### Acceptance Criteria"/
    ],
    [
      "unknown subsection",
      (t) => t.replace("#### Tasks", "#### Steps"),
      /unknown subsection "#### Steps"/
    ],
    [
      "validation without command",
      (t) => t.replace("- `pnpm lint`", "- run the linter"),
      /must start with a command in backticks/
    ],
    [
      "no milestones",
      (t) =>
        t.replace(
          /## Milestones[\s\S]*?## Risks/,
          "## Milestones\n\nTBD\n\n## Risks"
        ),
      /has no "### M<n>/
    ]
  ];
  for (const [name, mutate, pattern] of invalid) {
    test(`rejects: ${name}`, () => {
      const errors = errorsOf(mutate(EXAMPLE));
      assert.ok(
        errors.some((e) => pattern.test(e)),
        `expected ${pattern} in ${JSON.stringify(errors)}`
      );
    });
  }

  test("checks the version against the file name", () => {
    assert.deepEqual(errorsOf(EXAMPLE, { file: "/x/plan.md" }), []);
    assert.match(
      errorsOf(EXAMPLE, { file: "/x/plan.v2.md" })[0],
      /does not match the file name/
    );
    const v3 = EXAMPLE.replace("version: 1", "version: 3");
    assert.deepEqual(errorsOf(v3, { file: "/x/plan.v3.md" }), []);
  });
});

describe("diffPlans", () => {
  const v1 = parsePlan(EXAMPLE).plan;
  const amendedText = EXAMPLE.replace("version: 1", "version: 2")
    .replace("**Complexity**: low", "**Complexity**: medium")
    .replace(
      "## Risks",
      "### M3: Add logout\n\n- **Goal**: Users can sign out\n- **Complexity**: low\n- **Depends**: M2\n- **Files**: `src/routes/logout.ts`\n\n#### Tasks\n\n1. Add `/logout`\n\n#### Acceptance Criteria\n\n- The session is destroyed\n\n#### Validation\n\n- `pnpm test`\n\n## Risks"
    );
  const v2 = parsePlan(amendedText).plan;

  test("reports changed and added milestones", () => {
    const report = diffPlans(v1, v2, ["M1"]);
    assert.equal(report.valid, true, JSON.stringify(report.errors));
    assert.deepEqual(report.unchanged, ["M1"]);
    assert.deepEqual(report.changed, ["M2"]);
    assert.deepEqual(report.added, ["M3"]);
    assert.deepEqual(report.removed, []);
    assert.deepEqual(report.affects, ["M2", "M3"]);
  });

  test("rejects a change to a completed milestone", () => {
    const report = diffPlans(v1, v2, ["M1", "M2"]);
    assert.equal(report.valid, false);
    assert.match(report.errors[0], /completed milestone M2 was changed/);
  });

  test("rejects removing a completed milestone and skipping a version", () => {
    const text = EXAMPLE.replace("version: 1", "version: 3")
      .replace(/### M1:[\s\S]*?### M2/, "### M2")
      .replace("**Depends**: M1", "**Depends**: none");
    const report = diffPlans(v1, parsePlan(text).plan, ["M1"]);
    assert.equal(report.valid, false);
    assert.ok(report.errors.some((e) => /must be 2, got 3/.test(e)));
    assert.ok(report.errors.some((e) => /M1 was removed/.test(e)));
    assert.deepEqual(report.removed, ["M1"]);
  });
});

describe("CLI", () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "esp-plan-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("parse prints JSON and lint passes on a valid plan", () => {
    const file = join(dir, "plan.md");
    writeFileSync(file, EXAMPLE);
    const parsed = cli(["parse", file]);
    assert.equal(parsed.code, 0, parsed.stderr);
    assert.deepEqual(
      parsed.json().milestones.map((m) => m.id),
      ["M1", "M2"]
    );
    const lint = cli(["lint", file]);
    assert.equal(lint.code, 0);
    assert.deepEqual(lint.json(), {
      file,
      valid: true,
      version: 1,
      milestones: ["M1", "M2"],
      errors: [],
      warnings: []
    });
  });

  test("parse and lint exit 1 on an invalid plan, 2 on usage errors", () => {
    const file = join(dir, "plan.md");
    writeFileSync(
      file,
      EXAMPLE.replace("**Complexity**: low", "**Complexity**: huge")
    );
    assert.equal(cli(["parse", file]).code, 1);
    const lint = cli(["lint", file]);
    assert.equal(lint.code, 1);
    assert.equal(lint.json().valid, false);
    assert.equal(cli(["lint"]).code, 2);
    assert.equal(cli(["nope"]).code, 2);
    assert.equal(cli(["lint", join(dir, "missing.md")]).code, 1);
  });

  test("lint --max-milestones warns when the plan exceeds the budget", () => {
    const file = join(dir, "plan.md");
    writeFileSync(file, EXAMPLE);
    const within = cli(["lint", file, "--max-milestones", "2"]);
    assert.equal(within.code, 0, within.stderr);
    assert.deepEqual(within.json().warnings, []);
    const over = cli(["lint", file, "--max-milestones=1"]);
    assert.equal(over.code, 0, over.stderr);
    assert.equal(over.json().valid, true);
    assert.deepEqual(over.json().warnings, [
      "plan has 2 milestones, more than the budget of 1: combine milestones"
    ]);
    assert.equal(cli(["lint", file, "--max-milestones", "0"]).code, 2);
  });

  test("amendment flow: diff reads state.json, then one decision logs it", () => {
    const home = join(dir, "home");
    const env = {
      ESP_SKILLS_HOME: home,
      ESP_RUNS_NOW: "2026-11-08T10:00:00.000Z"
    };
    const created = cli(
      ["create", "oauth", "--root", join(dir, "runs"), "--project-dir", dir],
      RUNS,
      env
    );
    assert.equal(created.code, 0, created.stderr);
    const runDir = created.json().run_dir;
    writeFileSync(join(runDir, "plan.md"), EXAMPLE);
    writeFileSync(
      join(runDir, "state.json"),
      JSON.stringify({
        milestones: { M1: { status: "done" }, M2: { status: "pending" } }
      })
    );
    assert.deepEqual(completedFromState(runDir), ["M1"]);

    // Changing the completed milestone fails.
    writeFileSync(
      join(runDir, "plan.v2.md"),
      EXAMPLE.replace("version: 1", "version: 2").replace(
        "**Complexity**: medium",
        "**Complexity**: high"
      )
    );
    const bad = cli([
      "diff",
      join(runDir, "plan.md"),
      join(runDir, "plan.v2.md"),
      "--run-dir",
      runDir
    ]);
    assert.equal(bad.code, 1);
    assert.match(
      bad.json().errors.join("\n"),
      /completed milestone M1 was changed/
    );

    // Changing only the remaining milestone passes.
    writeFileSync(
      join(runDir, "plan.v2.md"),
      EXAMPLE.replace("version: 1", "version: 2").replace(
        "**Complexity**: low",
        "**Complexity**: medium"
      )
    );
    const good = cli([
      "diff",
      join(runDir, "plan.md"),
      join(runDir, "plan.v2.md"),
      "--run-dir",
      runDir
    ]);
    assert.equal(good.code, 0, good.stdout);
    assert.deepEqual(good.json().affects, ["M2"]);

    const amended = cli(
      [
        "decision",
        "--run-dir",
        runDir,
        "--json",
        JSON.stringify({
          phase: "plan",
          source: "operator",
          risk: "medium",
          decision: "Plan amended as version 2",
          rationale: "M2 needs a session check",
          refs: ["plan.v2.md", ...good.json().affects]
        })
      ],
      RUNS,
      env
    );
    assert.equal(amended.code, 0, amended.stderr);
    const decisions = readFileSync(join(runDir, "decisions.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.deepEqual(decisions.at(-1).refs, ["plan.v2.md", "M2"]);
    assert.deepEqual(
      readdirSync(runDir).filter((f) => f.endsWith(".jsonl")),
      ["decisions.jsonl"]
    );
  });
});

const TASK_LIST = `# Backlog

Two packages remain.

- [x] BKL-1: Data model
- [ ] BKL-2: API
- [ ] BKL-3: UI
- [ ] Some unrelated chore

### BKL-1: Data model

- **Goal**: Store the items
- **Files**: \`src/model.ts\`

### BKL-3: UI

- **Goal**: Show the items
- **Complexity**: low
- **Depends**: BKL-2, BKL-1
- **Files**: \`src/ui.ts\` (new)

#### Tasks

- [ ] Add the list view

#### Acceptance Criteria

- The list shows every item

#### Validation

- \`npm test ui\`

### BKL-2: API

- **Goal**: Serve the items
- **Complexity**: High
- **Depends**: BKL-1
- **Files**: \`src/api.ts\`, \`test/api.test.ts\`

**Tasks**:

1. Add \`GET /items\`

**Acceptance Criteria**:

- \`GET /items\` returns the list

**Validation**:

- \`npm test api\`
`;

describe("task lists", () => {
  test("parseTaskList reads the packages, their state and their fields", () => {
    const list = parseTaskList(TASK_LIST);
    assert.equal(list.title, "Backlog");
    assert.equal(list.intro, "Two packages remain.");
    assert.deepEqual(
      list.packages.map((p) => [p.id, p.checked]),
      [
        ["BKL-1", true],
        ["BKL-2", false],
        ["BKL-3", false]
      ]
    );
    const ui = list.packages[2];
    assert.deepEqual(ui.depends, ["BKL-2", "BKL-1"]);
    assert.deepEqual(ui.files, ["src/ui.ts"]);
    assert.deepEqual(ui.tasks, ["Add the list view"]);
    assert.deepEqual(ui.validation, ["`npm test ui`"]);
    const api = list.packages[1];
    assert.deepEqual(api.tasks, ["Add `GET /items`"]);
    assert.deepEqual(api.acceptance, ["`GET /items` returns the list"]);
  });

  test("in-progress and section-less open items stay open", () => {
    const text = TASK_LIST.replace("- [ ] BKL-2: API", "- [~] BKL-2: API")
      .replace("- [ ] BKL-3: UI", "- [x] BKL-3: UI")
      .replace("- [ ] Some unrelated chore", "- [ ] BKL-4: Docs");
    const list = parseTaskList(text);
    assert.deepEqual(
      list.packages.map((p) => [p.id, p.checked]),
      [
        ["BKL-1", true],
        ["BKL-2", false],
        ["BKL-3", true],
        ["BKL-4", false]
      ]
    );
    assert.deepEqual(list.unmatched, ["BKL-4"]);
    const draft = importTaskList(text);
    assert.deepEqual(draft.mapping, { "BKL-2": "M1", "BKL-4": "M2" });
  });

  test("import keeps the first command of a validation item and drops prose", () => {
    const text = TASK_LIST.replace(
      "- `npm test ui`",
      "- Run `npm test ui` and read the output\n- Manual check in the browser"
    );
    const { plan } = parsePlan(importTaskList(text).markdown);
    assert.deepEqual(plan.milestones[1].validation, ["npm test ui"]);
  });

  test("import and parse keep the heavy mark of a validation command", () => {
    const text = TASK_LIST.replace(
      "- `npm test ui`",
      "- `npm test ui`\n- `npm run e2e` (heavy): the checkout"
    );
    const [, m2] = parsePlan(importTaskList(text).markdown).plan.milestones;
    assert.deepEqual(m2.validation, ["npm test ui", "npm run e2e"]);
    assert.deepEqual(m2.heavy, ["npm run e2e"]);
  });

  test("short IDs, Requirements and Effort sizes import as packages", () => {
    const text = `# Milestone 01

Rebuild the stats.

## Technical decisions

- Seven attributes

### Progress tracking

- [x] T1 Add the attributes
- [ ] T2 Add hit resolution
- [ ] T3 Add attack speed tiers

## Tasks

### T1 Add the attributes

**Status**: Completed
**Effort**: M

**Requirements**:

- \`luk\` added

### T2 Add hit resolution

**Status**: Not Started
**Effort**: L
**Depends on**: T1

**Requirements**:

- A pure \`resolveHit\`

**Acceptance criteria**:

- [ ] A seeded test gives a 90% hit rate

### T3 Add attack speed tiers

**Status**: Not Started
**Effort**: S
**Depends on**: T1, T2

**Requirements**:

- \`ATTACK_SPEED_TIERS\`
`;
    const list = parseTaskList(text);
    assert.deepEqual(
      list.packages.map((p) => [p.id, p.checked, p.depends]),
      [
        ["T1", true, []],
        ["T2", false, ["T1"]],
        ["T3", false, ["T1", "T2"]]
      ]
    );
    assert.deepEqual(list.packages[1].tasks, ["A pure `resolveHit`"]);
    assert.deepEqual(list.packages[1].acceptance, [
      "A seeded test gives a 90% hit rate"
    ]);
    const draft = importTaskList(text, { source: "/r/01_stats.md" });
    const { plan } = parsePlan(draft.markdown);
    assert.deepEqual(
      plan.milestones.map((m) => [m.id, m.title, m.complexity, m.depends]),
      [
        ["M1", "T2 Add hit resolution", "high", []],
        ["M2", "T3 Add attack speed tiers", "low", ["M1"]]
      ]
    );
    assert.match(draft.markdown, /## Source Document\n\n`\/r\/01_stats\.md`/);
  });

  test("an XS task imports as trivial and the tier validates", () => {
    const text = `# Backlog

- [ ] T1: Rename the flag
- [ ] T2: Add the table

#### T1: Rename the flag

**Effort**: XS

**Requirements**:

- Rename it

#### T2: Add the table

**Complexity**: trivial

**Requirements**:

- Add it
`;
    const draft = importTaskList(text, { source: "/r/b.md" });
    const { plan } = parsePlan(draft.markdown);
    assert.deepEqual(
      plan.milestones.map((m) => m.complexity),
      ["trivial", "trivial"]
    );
  });

  test("Tasks and Requirements of one package are combined", () => {
    const text = `# Backlog

- [ ] BKL-1: API

### BKL-1: API

#### Tasks

- Add the route

#### Requirements

- Return JSON
`;
    assert.deepEqual(parseTaskList(text).packages[0].tasks, [
      "Add the route",
      "Return JSON"
    ]);
  });

  test("a file without matching package headings has no packages", () => {
    assert.deepEqual(parseTaskList("# Notes\n\n- [ ] buy milk\n").packages, []);
    assert.deepEqual(parseTaskList(EXAMPLE).packages, []);
  });

  test("importTaskList writes one milestone per open package, in dependency order", () => {
    const draft = importTaskList(TASK_LIST, { source: "/r/backlog.md" });
    const { plan, errors } = parsePlan(draft.markdown);
    assert.deepEqual(errors, []);
    assert.deepEqual(draft.mapping, { "BKL-2": "M1", "BKL-3": "M2" });
    assert.deepEqual(draft.dropped, ["BKL-1"]);
    assert.equal(plan.source, "/r/backlog.md");
    assert.equal(plan.title, "Backlog");
    assert.deepEqual(
      plan.milestones.map((m) => [m.id, m.title, m.complexity, m.depends]),
      [
        ["M1", "BKL-2 API", "high", []],
        ["M2", "BKL-3 UI", "low", ["M1"]]
      ]
    );
    assert.deepEqual(plan.milestones[0].validation, ["npm test api"]);
    assert.deepEqual(plan.out_of_scope, ["BKL-1: Data model (already done)"]);
  });

  test("missing fields stay empty so plan-lint names them", () => {
    const text = TASK_LIST.replace(
      /\*\*Validation\*\*:\n\n- `npm test api`\n/,
      ""
    );
    const { errors } = parsePlan(importTaskList(text).markdown);
    assert.equal(errors.length, 1);
    assert.match(
      errors[0],
      /milestone M1 .*"#### Validation" has no list items/
    );
    assert.throws(
      () => importTaskList(TASK_LIST.replace(/- \[ \]/g, "- [x]")),
      /every package/
    );
    assert.throws(() => importTaskList("# Notes\n"), /Not a task list/);
  });

  test("synthesizePlan writes a valid one-milestone plan", () => {
    const { plan, errors } = parsePlan(
      synthesizePlan({
        title: "Rename the config keys",
        goal: "Every config key uses the new prefix",
        validation: ["pnpm test"]
      })
    );
    assert.deepEqual(errors, []);
    assert.equal(plan.milestones.length, 1);
    assert.deepEqual(plan.milestones[0].files, ["."]);
    assert.equal(plan.milestones[0].complexity, "medium");
    assert.throws(
      () => synthesizePlan({ title: "t", goal: "g" }),
      /--validation/
    );
  });
});

describe("CLI import and synthesize", () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "esp-plan-write-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("import writes plan.md in the run directory and never overwrites it", () => {
    const source = join(dir, "backlog.md");
    writeFileSync(source, TASK_LIST);
    writeFileSync(join(dir, "run.json"), "{}");
    const r = cli(["import", source, "--run-dir", dir, "--type", "chore"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json().valid, true);
    assert.deepEqual(r.json().milestones, ["M1", "M2"]);
    assert.match(readFileSync(join(dir, "plan.md"), "utf8"), /type: chore/);
    const again = cli(["import", source, "--run-dir", dir]);
    assert.equal(again.code, 1);
    assert.match(again.stderr, /already exists/);
  });

  test("synthesize takes repeated options and prints the plan without --out", () => {
    const r = cli([
      "synthesize",
      "--title",
      "Split the module",
      "--goal",
      "The module is split in two",
      "--files",
      "src/a.ts,src/b.ts",
      "--validation",
      "pnpm test",
      "--validation",
      "pnpm lint",
      "--complexity",
      "high"
    ]);
    assert.equal(r.code, 0, r.stderr);
    const { plan, errors } = parsePlan(r.stdout);
    assert.deepEqual(errors, []);
    assert.deepEqual(plan.milestones[0].files, ["src/a.ts", "src/b.ts"]);
    assert.deepEqual(plan.milestones[0].validation, ["pnpm test", "pnpm lint"]);
    assert.equal(plan.milestones[0].complexity, "high");
    const usage = cli(["synthesize", "--title", "t", "--goal", "g"]);
    assert.equal(usage.code, 2);
  });
});

/** A plan with one milestone per entry: `[id, files, depends]`. */
function toyPlan(entries) {
  return renderPlan({
    title: "Toy",
    created: "2026-11-12",
    overview: "A toy plan.",
    milestones: entries.map(([id, files, depends = []]) => ({
      id,
      title: `Build ${id}`,
      goal: `${id} works`,
      complexity: "low",
      depends,
      files,
      tasks: [`Implement ${id}`],
      acceptance: [`${id} is tested`],
      validation: ["npm test"]
    }))
  });
}

describe("parallel batches", () => {
  test("filesOverlap compares files, directories, globs and the whole repo", () => {
    assert.equal(filesOverlap(["src\\a.js"], ["./src/a.js"]), true);
    assert.equal(filesOverlap(["src/"], ["src/x/y.js"]), true);
    assert.equal(filesOverlap(["src/ab.js"], ["src/a"]), false);
    assert.equal(filesOverlap(["."], ["docs/x.md"]), true);
    assert.equal(filesOverlap(["src/**/*.js"], ["src/a/b.js"]), true);
    assert.equal(filesOverlap(["src/*.js"], ["docs/a.md"]), false);
    assert.equal(filesOverlap(["*.md"], ["src/a.js"]), true);
  });

  test("waves follow the dependencies and batches keep files disjoint", () => {
    const { plan } = parsePlan(
      toyPlan([
        ["M1", ["src/core.js"]],
        ["M2", ["src/a.js"], ["M1"]],
        ["M3", ["src/b.js"], ["M1"]],
        ["M4", ["src/a.js"], ["M1"]],
        ["M5", ["docs/x.md"], ["M2", "M3"]]
      ])
    );
    const out = planBatches(plan);
    assert.deepEqual(out.waves, [
      { wave: 1, milestones: ["M1"], batches: [["M1"]] },
      {
        wave: 2,
        milestones: ["M2", "M3", "M4"],
        batches: [["M2", "M3"], ["M4"]]
      },
      { wave: 3, milestones: ["M5"], batches: [["M5"]] }
    ]);
    assert.equal(out.max_batch, 2);
    assert.equal(out.parallel, true);
    assert.deepEqual(out.summary, [
      "Wave 1: M1",
      "Wave 2: M2 + M3, then M4",
      "Wave 3: M5"
    ]);
  });

  test("maxParallel caps a batch, and done milestones are left out", () => {
    const { plan } = parsePlan(
      toyPlan([
        ["M1", ["a"]],
        ["M2", ["b"]],
        ["M3", ["c"]],
        ["M4", ["d"], ["M1"]]
      ])
    );
    assert.deepEqual(planBatches(plan, { maxParallel: 2 }).waves[0].batches, [
      ["M1", "M2"],
      ["M3"]
    ]);
    const rest = planBatches(plan, { done: ["M1"] });
    assert.deepEqual(rest.waves, [
      { wave: 1, milestones: ["M2", "M3", "M4"], batches: [["M2", "M3", "M4"]] }
    ]);
  });

  test("a whole-repository milestone runs alone, and a chain is not parallel", () => {
    const { plan } = parsePlan(
      toyPlan([
        ["M1", ["."]],
        ["M2", ["src/a.js"]]
      ])
    );
    assert.deepEqual(planBatches(plan).waves[0].batches, [["M1"], ["M2"]]);
    assert.equal(planBatches(plan).parallel, false);
    const chain = parsePlan(
      toyPlan([
        ["M1", ["a"]],
        ["M2", ["b"], ["M1"]]
      ])
    ).plan;
    assert.equal(planBatches(chain).parallel, false);
    assert.equal(planBatches(chain).max_batch, 1);
  });

  test("lint warns on independent milestones that share files", () => {
    const { errors, warnings } = parsePlan(
      toyPlan([
        ["M1", ["src/a.js"]],
        ["M2", ["src"]],
        ["M3", ["src/a.js"], ["M1"]],
        ["M4", ["src/a.js", "docs/b.md"], ["M3"]]
      ])
    );
    assert.deepEqual(errors, []);
    assert.equal(warnings.length, 3, warnings.join("\n"));
    assert.match(warnings[0], /M1 and M2 share files/);
    assert.match(warnings[1], /M2 and M3 share files/);
    assert.match(warnings[2], /M2 and M4 share files/);
  });

  test("lint warns on a whole-repository milestone only when there are others", () => {
    const multi = parsePlan(
      toyPlan([
        ["M1", ["."]],
        ["M2", ["a"], ["M1"]]
      ])
    );
    assert.equal(multi.warnings.length, 1);
    assert.match(multi.warnings[0], /M1: Files covers the whole repository/);
    assert.deepEqual(parsePlan(toyPlan([["M1", ["."]]])).warnings, []);
  });

  describe("CLI", () => {
    let dir;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "esp-plan-batches-"));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    test("batches prints the waves, with --max-parallel and --completed", () => {
      const file = join(dir, "plan.md");
      writeFileSync(
        file,
        toyPlan([
          ["M1", ["a"]],
          ["M2", ["b"]],
          ["M3", ["c"], ["M1"]]
        ])
      );
      const out = cli(["batches", file]).json();
      assert.deepEqual(out.summary, ["Wave 1: M1 + M2", "Wave 2: M3"]);
      assert.equal(out.parallel, true);
      const capped = cli(["batches", file, "--max-parallel", "1"]).json();
      assert.equal(capped.parallel, false);
      const rest = cli(["batches", file, "--completed", "M1"]).json();
      assert.deepEqual(rest.summary, ["Wave 1: M2 + M3"]);
      writeFileSync(
        join(dir, "state.json"),
        JSON.stringify({ milestones: { M1: { status: "done" } } })
      );
      assert.deepEqual(
        cli(["batches", file, "--run-dir", dir]).json().summary,
        ["Wave 1: M2 + M3"]
      );
    });

    test("batches refuses an invalid plan and a bad --max-parallel", () => {
      const bad = join(dir, "bad.md");
      writeFileSync(bad, "# nothing\n");
      assert.equal(cli(["batches", bad]).code, 1);
      const file = join(dir, "plan.md");
      writeFileSync(file, toyPlan([["M1", ["a"]]]));
      assert.equal(cli(["batches", file, "--max-parallel", "0"]).code, 2);
      assert.equal(cli(["batches"]).code, 2);
    });
  });
});
