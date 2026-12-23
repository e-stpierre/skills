import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { poolOf, scheduleOf, scopeOf } from "../lib/orchestrate/schedule.mjs";

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), "..");

/** A ship unit with its own file, unless `extra` says otherwise. */
const ship = (id, extra = {}) => ({
  id,
  kind: "ship",
  title: `Unit ${id}`,
  repo: "o/shop",
  repo_dir: "/shop",
  depends_on: [],
  files: [`src/${id}.js`],
  files_missing: [],
  resources: [],
  ...extra
});
const other = (id, kind, extra = {}) =>
  ship(id, { kind, files: null, ...extra });

/** Schedule units; `statuses` gives the units that are not pending. */
function schedule(
  units,
  statuses = {},
  { mode, max = 3, limit, ...opts } = {}
) {
  const state = {
    settings: { max_parallel: max },
    units: Object.fromEntries(
      units.map((u) => [u.id, { status: statuses[u.id] ?? "pending" }])
    ),
    usage_limit: limit
  };
  return scheduleOf(state, { mode, units }, opts);
}
const starts = (out) => out.start.map((u) => u.id);
const holds = (out) => out.held.map((u) => [u.id, u.reason]);

describe("schedule", () => {
  test("units with separate files start together, in checklist order", () => {
    const out = schedule([ship("b"), ship("a")]);
    assert.deepEqual(starts(out), ["b", "a"]);
    assert.deepEqual(out.held, []);
  });

  test("checklist order wins over the order the dependencies landed in", () => {
    const units = [
      ship("x", { depends_on: ["z"], files: ["src/tea.js"] }),
      ship("y", { files: ["src/tea.js"] }),
      ship("z")
    ];
    assert.deepEqual(starts(schedule(units, { z: "merged" })), ["x"]);
  });

  test("a shared file holds the second unit with files", () => {
    const out = schedule([
      ship("a", { files: ["src/tea.js", "src/a.js"] }),
      ship("b", { files: ["src/tea.js"] })
    ]);
    assert.deepEqual(starts(out), ["a"]);
    assert.deepEqual(out.held, [
      {
        id: "b",
        reason: "files",
        with: ["a"],
        files: ["src/tea.js"],
        missing_files: []
      }
    ]);
  });

  test("a directory overlaps its files, but not those of another repository", () => {
    const units = (repo) => [
      ship("a", { files: ["src"] }),
      ship("b", { files: ["src/b.js"], repo })
    ];
    assert.deepEqual(schedule(units("O/shop")).held[0].files, ["src/b.js"]);
    assert.deepEqual(starts(schedule(units("o/stock"))), ["a", "b"]);
  });

  test("a missing or empty file list runs beside no other unit", () => {
    for (const files of [null, []]) {
      const units = [ship("a"), ship("b", { files })];
      const out = schedule(units, { a: "running" });
      assert.deepEqual(holds(out), [["b", "files"]]);
      assert.deepEqual(out.held[0].missing_files, ["b"]);
      assert.deepEqual(starts(schedule(units, { a: "merged" })), ["b"]);
    }
  });

  test("an exclusive resource holds the second unit with resource", () => {
    const out = schedule([
      ship("a", { resources: ["Oven"] }),
      ship("b", { resources: ["oven", "port 5173"] })
    ]);
    assert.deepEqual(out.held, [
      { id: "b", reason: "resource", with: ["a"], resources: ["oven"] }
    ]);
  });

  test("the fourth child waits with limit, until one ends", () => {
    const units = ["a", "b", "c", "d"].map((id) => ship(id));
    const out = schedule(units);
    assert.deepEqual(starts(out), ["a", "b", "c"]);
    assert.deepEqual(out.held, [
      { id: "d", reason: "limit", with: ["a", "b", "c"] }
    ]);
    const running = { a: "running", b: "running", c: "running" };
    assert.deepEqual(holds(schedule(units, running)), [["d", "limit"]]);
    assert.deepEqual(starts(schedule(units, { ...running, b: "merged" })), [
      "d"
    ]);
  });

  test("an investigation conflicts with nothing but takes a slot", () => {
    const units = [
      ship("a", { resources: ["oven"] }),
      other("look", "investigate", { resources: ["oven"] }),
      ship("b")
    ];
    assert.deepEqual(starts(schedule(units)), ["look", "a", "b"]);
    assert.deepEqual(holds(schedule(units, {}, { max: 2 })), [["b", "limit"]]);
    assert.deepEqual(starts(schedule(units, {}, { mode: "sequential" })), [
      "look",
      "a"
    ]);
  });

  test("a check takes no slot and is never held", () => {
    const units = [ship("a"), other("ping", "check"), ship("b")];
    const limit = { until: null };
    assert.deepEqual(starts(schedule(units, {}, { max: 1 })), ["a", "ping"]);
    assert.deepEqual(starts(schedule(units, {}, { limit })), ["ping"]);
    assert.deepEqual(starts(schedule(units, { ping: "waiting" }, { max: 2 })), [
      "a",
      "b"
    ]);
  });

  test("a sequential graph runs one milestone at a time, in order", () => {
    const units = [ship("a"), ship("b"), ship("c")];
    const run = (statuses) => schedule(units, statuses, { mode: "sequential" });
    assert.deepEqual(starts(run({})), ["a"]);
    assert.deepEqual(run({}).held, [
      { id: "b", reason: "sequential", with: ["a"] },
      { id: "c", reason: "sequential", with: ["a"] }
    ]);
    assert.deepEqual(starts(run({ a: "running" })), []);
    assert.deepEqual(starts(run({ a: "merged" })), ["b"]);
    // A milestone that stopped still holds the ones after it.
    assert.deepEqual(starts(run({ a: "failed" })), []);
  });

  test("a fix added to a sequential graph runs before the milestone that needs it", () => {
    const units = [
      ship("a", { depends_on: ["fix-a"] }),
      ship("b"),
      other("fix-a", "fix")
    ];
    const run = (statuses) => schedule(units, statuses, { mode: "sequential" });
    assert.deepEqual(starts(run({})), ["fix-a"]);
    assert.deepEqual(holds(run({})), [["b", "sequential"]]);
    assert.deepEqual(starts(run({ a: "running" })), ["fix-a"]);
    assert.deepEqual(starts(run({ "fix-a": "running" })), []);
    assert.deepEqual(starts(run({ "fix-a": "done" })), ["a"]);
  });

  test("a freed slot goes to a fix before the next ready milestone", () => {
    const units = [
      ship("a", { depends_on: ["fix-a"] }),
      ...["b", "c", "d", "e"].map((id) => ship(id)),
      ship("fix-a", { kind: "fix", files: ["src/a.js", "src/d.js"] })
    ];
    const busy = { b: "running", c: "running" };
    const out = schedule(units, busy);
    assert.deepEqual(starts(out), ["fix-a"]);
    assert.deepEqual(holds(out), [
      ["d", "files"],
      ["e", "limit"]
    ]);
    const full = schedule(units, { ...busy, e: "running" });
    assert.deepEqual(holds(full), [
      ["fix-a", "limit"],
      ["d", "limit"]
    ]);
  });

  test("a fix with no file list holds the next milestones until it starts", () => {
    const units = [
      ship("a", { depends_on: ["fix-a"], files: null }),
      ...["b", "c", "d", "e"].map((id) => ship(id)),
      other("fix-a", "fix")
    ];
    const out = schedule(units, { b: "running", c: "running" });
    assert.deepEqual(starts(out), []);
    assert.deepEqual(
      out.held.map((u) => [u.id, u.reason, u.with]),
      [
        ["fix-a", "files", ["b", "c"]],
        ["d", "files", ["fix-a"]],
        ["e", "files", ["fix-a"]]
      ]
    );
    const landed = { b: "merged", c: "merged" };
    assert.deepEqual(starts(schedule(units, landed)), ["fix-a"]);
  });

  test("a fix held for a file or a resource keeps what it needs, and no slot", () => {
    for (const key of ["files", "resources"]) {
      const units = [
        ship("a", { depends_on: ["fix-a"] }),
        ship("b", { [key]: ["oven"] }),
        ship("c", { [key]: ["till"] }),
        ship("d", { [key]: ["oven"] }),
        ship("e"),
        ship("fix-a", { kind: "fix", [key]: ["oven", "till"] })
      ];
      const first = schedule(units, { b: "running" }, { max: 2 });
      assert.deepEqual(starts(first), ["e"]);
      const busy = { b: "merged", c: "running" };
      const next = schedule(units, busy, { max: 2 });
      assert.deepEqual(starts(next), ["e"]);
      assert.deepEqual(next.held.at(-1).with, ["fix-a"]);
      const free = { b: "merged", c: "merged" };
      assert.equal(starts(schedule(units, free))[0], "fix-a");
    }
  });

  test("a fix that waits for an answer reserves nothing", () => {
    const units = [ship("a"), other("fix-a", "fix")];
    const item = {
      id: "AO-1",
      status: "waiting",
      blocks: ["fix-a"],
      decided: { action: "ask-and-wait" }
    };
    const out = schedule(units, {}, { queue: [item] });
    assert.deepEqual(starts(out), ["a"]);
    assert.deepEqual(holds(out), [["fix-a", "decision"]]);
  });

  test("a question that must wait for the owner holds the units it blocks", () => {
    const units = [ship("a"), ship("b"), ship("c"), ship("d")];
    const item = (n, action, blocks, status = "waiting") => ({
      id: `AO-${n}`,
      unit: "a",
      status,
      blocks,
      decided: action && { action }
    });
    const out = schedule(
      units,
      {},
      {
        queue: [
          item(1, "ask-and-wait", ["b"]),
          item(2, "ask-and-wait", ["b"]),
          item(3, "ask-and-apply", ["c"]),
          item(4, null, ["c"], "open"),
          item(5, "ask-and-wait", ["d"], "resolved")
        ]
      }
    );
    assert.deepEqual(starts(out), ["a", "c", "d"]);
    assert.deepEqual(out.held, [
      { id: "b", reason: "decision", items: ["AO-1", "AO-2"] }
    ]);
  });

  test("a usage limit holds every child until its reset", () => {
    const units = [ship("a"), ship("b")];
    const limit = { until: "2026-04-01T10:00:00.000Z" };
    const at = (time) => schedule(units, {}, { limit, at: new Date(time) });
    assert.deepEqual(at("2026-04-01T09:59:00Z").held, [
      { id: "a", reason: "usage-limit", until: limit.until },
      { id: "b", reason: "usage-limit", until: limit.until }
    ]);
    assert.deepEqual(starts(at("2026-04-01T10:00:00Z")), ["a", "b"]);
    assert.deepEqual(starts(schedule(units, {}, { limit: {} })), []);
  });

  test("names what each other unit waits for", () => {
    const units = [
      ship("a"),
      ship("b"),
      other("taste", "gate", { depends_on: ["b"] }),
      ship("c", { depends_on: ["a", "b"] }),
      ship("d", { depends_on: ["taste"] })
    ];
    const statuses = { a: "failed", b: "merged" };
    const out = schedule(units, statuses);
    assert.deepEqual(out.stopped, [
      { id: "a", status: "failed", reason: null }
    ]);
    assert.deepEqual(out.waiting, [
      { id: "c", needs: ["a"] },
      { id: "d", needs: ["taste"] }
    ]);
    assert.deepEqual(out.gates, ["taste"]);
    assert.deepEqual(starts(out), []);
    const opened = new Set(["taste"]);
    assert.deepEqual(starts(schedule(units, statuses, { opened })), ["d"]);
  });
});

describe("only", () => {
  const units = () => [
    ship("01"),
    ship("02"),
    ship("03"),
    ship("04"),
    ship("05"),
    other("fix-1", "fix", { files: ["src/fix.js"] })
  ];
  const scheduleOnly = (only, statuses = {}) =>
    scheduleOf(
      {
        settings: { max_parallel: 4, only },
        units: Object.fromEntries(
          units().map((u) => [u.id, { status: statuses[u.id] ?? "pending" }])
        )
      },
      { units: units() }
    );

  test("ranges and IDs in checklist order, loosely named, keep the fixes", () => {
    const graph = { units: units() };
    assert.equal(scopeOf(graph, null), null);
    assert.deepEqual([...scopeOf(graph, "M2-3,5")].sort(), [
      "02",
      "03",
      "05",
      "fix-1"
    ]);
    assert.deepEqual([...scopeOf(graph, "04-02")].sort(), [
      "02",
      "03",
      "04",
      "fix-1"
    ]);
    assert.deepEqual([...scopeOf(graph, "09")], ["fix-1"]);
  });

  test("units outside never start, and a running one still counts", () => {
    const out = scheduleOnly("02-03");
    assert.deepEqual(starts(out), ["fix-1", "02", "03"]);
    assert.deepEqual(out.outside, ["01", "04", "05"]);
    const busy = scheduleOnly("02", { "04": "running", "01": "merged" });
    assert.deepEqual(busy.running, ["04"]);
    assert.deepEqual(busy.outside, ["03", "05"]);
  });

  test("a sequential run starts its first milestone inside --only", () => {
    const graph = {
      mode: "sequential",
      units: units().filter((u) => u.kind === "ship")
    };
    const out = scheduleOf(
      {
        settings: { max_parallel: 4, only: "02-03" },
        units: Object.fromEntries(
          graph.units.map((u) => [u.id, { status: "pending" }])
        )
      },
      graph
    );
    assert.deepEqual(starts(out), ["02"]);
    assert.deepEqual(out.held, [
      { id: "03", reason: "sequential", with: ["02"] }
    ]);
    const needs = scheduleOf(
      {
        settings: { max_parallel: 4, only: "02" },
        units: { "01": { status: "pending" }, "02": { status: "pending" } }
      },
      {
        mode: "sequential",
        units: [ship("01"), ship("02", { depends_on: ["01"] })]
      }
    );
    assert.deepEqual(starts(needs), []);
    assert.deepEqual(needs.waiting, [{ id: "02", needs: ["01"] }]);
  });
});

describe("several repositories", () => {
  const lib = { repo: "acme/kitchen-lib" };

  test("units of two repositories run together, unless they share a resource", () => {
    const bare = { files: null, files_missing: ["T1"] };
    assert.deepEqual(
      starts(schedule([ship("a", { ...lib, ...bare }), ship("b", bare)])),
      ["a", "b"]
    );
    assert.deepEqual(
      starts(
        schedule([
          ship("a", { ...lib, resources: ["gpu"] }),
          ship("b", { resources: ["gpu"] })
        ])
      ),
      ["a"]
    );
  });

  test("a release starts as a wait after its milestones, and holds what needs it", () => {
    const units = [
      ship("a", lib),
      other("a-release", "release", { ...lib, depends_on: ["a"] }),
      ship("b", { depends_on: ["a", "a-release"] })
    ];
    assert.deepEqual(starts(schedule(units)), ["a"]);
    const out = schedule(units, { a: "merged" });
    assert.deepEqual(starts(out), ["a-release"]);
    assert.equal(out.start[0].wait, true);
    assert.deepEqual(
      starts(schedule(units, { a: "merged", "a-release": "done" })),
      ["b"]
    );
  });

  test("only keeps the release its milestones need, and no other", () => {
    const units = [
      ship("01", lib),
      other("01-release", "release", { ...lib, depends_on: ["01"] }),
      ship("02", { depends_on: ["01", "01-release"] })
    ];
    assert.ok(scopeOf({ units }, "01,02").has("01-release"));
    assert.ok(!scopeOf({ units }, "01").has("01-release"));
  });
});

describe("restarted waits", () => {
  test("a wait a resume marked to restart is offered again", () => {
    const units = [other("c1", "check"), other("a1", "await-pr"), ship("s")];
    const state = {
      settings: { max_parallel: 3 },
      units: {
        c1: { status: "waiting" },
        a1: { status: "waiting" },
        s: { status: "pending" }
      },
      waits: {
        c1: { status: "started", restart: true },
        a1: { status: "started" }
      }
    };
    const out = scheduleOf(state, { units });
    assert.deepEqual(starts(out), ["c1", "s"]);
    assert.equal(out.start[0].wait, true);
    assert.equal(out.start[0].restart, true);
    assert.deepEqual(out.running, ["a1"]);
  });
});

describe("pool", () => {
  const pool = (units, { mode, landed = [], max = 3, spare = 2 } = {}) =>
    poolOf({ mode, units }, (id) => landed.includes(id), { max, spare });
  const three = (extra) => ["a", "b", "c"].map((id) => ship(id, extra));

  test("a sequential epic gives 3 workers, and says why", () => {
    const out = pool(three(), { mode: "sequential" });
    assert.equal(out.workers, 3);
    assert.equal(out.peak, 1);
    assert.match(out.reason, /strictly in order/);
    assert.deepEqual([out.missing_files, out.apart], [[], []]);
  });

  test("three independent units give 5, and the peak stops at max_parallel", () => {
    assert.equal(pool(three()).workers, 5);
    const out = pool([...three(), ship("d")]);
    assert.equal(out.workers, 5);
    assert.deepEqual(out.units, ["a", "b", "c"]);
    assert.equal(out.reason, null);
  });

  test("each repository gets its own workers, the spare ones in the home repository", () => {
    const lib = { repo: "acme/kitchen-lib", repo_dir: "/kitchen-lib" };
    const units = [
      ship("a", lib),
      ship("b", { ...lib, files: ["src/a.js"] }),
      other("a-release", "release", { ...lib, depends_on: ["a", "b"] }),
      ship("c"),
      ship("d")
    ];
    const out = poolOf({ epic: { repo: "o/shop" }, units }, () => false, {
      max: 3,
      spare: 2
    });
    assert.deepEqual(
      out.repos.map((r) => [r.repo, r.repo_dir, r.workers]),
      [
        ["acme/kitchen-lib", "/kitchen-lib", 1],
        ["o/shop", "/shop", 4]
      ]
    );
    assert.equal(out.workers, 5);
  });

  test("independent units without file lists give 3 workers and are named", () => {
    const out = pool(three({ files: null, files_missing: ["T2"] }));
    assert.equal(out.workers, 3);
    assert.deepEqual(
      out.missing_files,
      ["a", "b", "c"].map((id) => ({ id, tasks: ["T2"] }))
    );
    assert.match(out.reason, /\*\*Files\*\* list in a, b, c/);
  });

  test("only the unit that lacks its list is named", () => {
    const out = pool([ship("a"), ship("b", { files: null }), ship("c")]);
    assert.deepEqual(out.units, ["a", "c"]);
    assert.deepEqual(
      out.missing_files.map((u) => u.id),
      ["b"]
    );
  });

  test("a shared file and a shared resource name their pairs", () => {
    const out = pool([
      ship("a", { files: ["src/tea.js"], resources: ["oven"] }),
      ship("b", { files: ["src/tea.js"] }),
      ship("c", { files: ["src/c.js"], resources: ["oven"] })
    ]);
    assert.deepEqual(out.apart, [
      { units: ["a", "b"], files: ["src/tea.js"], resources: [] },
      { units: ["a", "c"], files: [], resources: ["oven"] }
    ]);
    assert.deepEqual(out.units, ["b", "c"]);
    assert.equal(out.workers, 4);
    assert.match(out.reason, /keeps apart a and b, a and c/);
  });

  test("dependencies, direct or not, keep units apart without a pair", () => {
    const out = pool([
      ship("a"),
      other("taste", "gate", { depends_on: ["a"] }),
      ship("b", { depends_on: ["taste"], files: ["src/a.js"] }),
      ship("c")
    ]);
    assert.equal(out.workers, 4);
    assert.deepEqual(out.units, ["a", "c"]);
    assert.deepEqual(out.apart, []);
    assert.equal(out.reason, "The dependencies let at most 2 run together");
  });

  test("finds the largest set, not the first one", () => {
    const out = pool([ship("hub", { files: ["src"] }), ...three()]);
    assert.deepEqual(out.units, ["a", "b", "c"]);
    assert.equal(out.workers, 5);
  });

  test("counts only the units left, and one for a plan to write first", () => {
    const left = pool(three(), { landed: ["a"] });
    assert.deepEqual(left.units, ["b", "c"]);
    assert.equal(left.reason, "Only 2 milestones are left");
    assert.equal(pool(three(), { landed: ["a", "b"] }).workers, 3);
    assert.equal(pool([other("epic", "plan")]).workers, 3);
    assert.equal(pool(three(), { landed: ["a", "b", "c"] }).peak, 0);
  });
});

describe("commands", () => {
  let tmp;
  let index;
  let env;

  const planText = (n) =>
    `# Plan\n\n**Branch**: \`feature/${n}\`\n\n## Tasks\n\n- [ ] T1 Step\n\n### T1 Step\n\n**Goal**: A step.\n**Files**: src/${n}.js\n`;
  const writeIndex = (gate) =>
    writeFileSync(
      index,
      `# Tea Room\n\n## Milestones\n\n- [ ] [01 A](01_a.md)\n- [ ] [02 B](02_b.md)\n- [${gate}] Owner tastes the tea (needs 01)\n- [ ] [03 C](03_c.md)\n`
    );

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "esp-schedule-"));
    const shop = join(tmp, "shop");
    const epic = join(shop, "tasks", "2026-04-01_tea-room");
    index = join(epic, "00_tea-room.md");
    mkdirSync(join(tmp, "home"));
    mkdirSync(epic, { recursive: true });
    writeFileSync(
      join(tmp, "home", "config.json"),
      JSON.stringify({ version: 1, runs: { root: join(tmp, "runs") } })
    );
    for (const args of [
      ["init", "-q", "-b", "main"],
      ["remote", "add", "origin", "https://github.com/o/shop.git"]
    ])
      assert.equal(spawnSync("git", args, { cwd: shop }).status, 0);
    writeIndex(" ");
    for (const n of ["01_a", "02_b", "03_c"])
      writeFileSync(join(epic, `${n}.md`), planText(n));
    writeFileSync(join(tmp, "gh.mjs"), 'process.stdout.write("[]");\n');
    env = {
      ...process.env,
      ESP_SKILLS_HOME: join(tmp, "home"),
      ESP_GH_CMD: JSON.stringify([process.execPath, join(tmp, "gh.mjs")])
    };
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  const cli = (script, ...args) =>
    spawnSync(process.execPath, [join(SCRIPTS, script), ...args], {
      encoding: "utf8",
      env
    });
  const json = (...args) => {
    const r = cli("orchestrate.mjs", ...args);
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const init = (...args) => {
    const run = join(tmp, "run");
    const r = cli("runs.mjs", "create", "tea", "--run-dir", run);
    assert.equal(r.status, 0, r.stderr);
    json(
      ...["init", "--run-dir", run, "--request", "Ship the epic"],
      ...["--project-dir", join(tmp, "shop"), ...args]
    );
    return run;
  };
  const record = (...args) => {
    const run = init(...args);
    json("intake", "--epic", index, "--run-dir", run, "--record");
    return run;
  };

  test("pool --epic writes nothing, and gives the count of the run", () => {
    const files = () => readdirSync(tmp, { recursive: true }).sort();
    const before = files();
    const out = json("pool", "--epic", index);
    assert.deepEqual(files(), before);
    assert.equal(existsSync(join(tmp, "runs")), false);
    assert.equal(out.workers, 4);
    assert.deepEqual(out.units, ["01", "02"]);
    assert.deepEqual(json("pool", "--run-dir", record()), out);
  });

  test("schedule reads the run, and the tick of the owner opens a gate", () => {
    const run = record();
    const path = join(run, "orchestrate.json");
    const state = JSON.parse(readFileSync(path, "utf8"));
    state.units["01"].status = "merged";
    state.units["02"].status = "running";
    writeFileSync(path, JSON.stringify(state));
    const before = readFileSync(path, "utf8");
    const closed = json("schedule", "--run-dir", run);
    assert.deepEqual(closed.gates, ["owner-tastes-the-tea"]);
    assert.deepEqual(starts(closed), []);
    writeIndex("x");
    const opened = json("schedule", "--run-dir", run);
    assert.deepEqual(starts(opened), ["03"]);
    assert.equal(opened.start[0].run_dir, join(tmp, "runs", "tea-room-03"));
    assert.equal(readFileSync(path, "utf8"), before);
  });

  test("pool takes a run or an epic, and needs a recorded graph", () => {
    assert.equal(cli("orchestrate.mjs", "pool").status, 2);
    const both = ["--run-dir", tmp, "--epic", index];
    assert.equal(cli("orchestrate.mjs", "pool", ...both).status, 2);
    const r = cli("orchestrate.mjs", "pool", "--run-dir", init());
    assert.equal(r.status, 1);
    assert.match(r.stderr, /No task graph recorded/);
  });
});
