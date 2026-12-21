import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  LOG_FILE,
  readSetupState,
  removeWorktree,
  setupWorktree,
  STATE_FILE
} from "../worktree-setup.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, "..", "worktree-setup.mjs");
const WINDOWS = process.platform === "win32";

let tmp;
let repo;
let worktree;

function gitIn(cwd, ...args) {
  const r = spawnSync(
    "git",
    ["-c", "user.email=t@example.com", "-c", "user.name=T", ...args],
    { cwd, encoding: "utf8" }
  );
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

function write(root, path, text = `${path}\n`) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

const read = (root, path) => readFileSync(join(root, path), "utf8");
const status = (root = worktree) =>
  gitIn(root, "status", "--porcelain", "--untracked-files=all");

/** The setup of the repository, in its ignored project configuration. */
const configure = (setup) =>
  write(
    repo,
    ".esp-skills/config.json",
    JSON.stringify({ worktrees: { setup } })
  );

function cli(...args) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    env: { ...process.env, ESP_SKILLS_HOME: join(tmp, "home") }
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}
const setupArgs = () => ["--worktree", worktree, "--project-dir", repo];

/** Run the setup; expect exit 0 and return the JSON. */
function setUp(...args) {
  const r = cli(...setupArgs(), ...args);
  assert.equal(r.code, 0, r.stderr);
  return JSON.parse(r.stdout);
}

/** Run the setup; expect exit 1, and return the JSON and stderr. */
function setUpFails() {
  const r = cli(...setupArgs());
  assert.equal(r.code, 1, r.stdout);
  return { ...JSON.parse(r.stdout), stderr: r.stderr };
}

/** A shell command that runs `code` in this Node. */
function nodeCommand(name, code) {
  const file = join(tmp, name);
  writeFileSync(file, code);
  return `node "${file}"`;
}

/** A command that adds a line to ran.log, which git ignores. */
const countCommand = (name = "count.cjs", line = name) =>
  nodeCommand(
    name,
    `require("node:fs").appendFileSync("ran.log", ${JSON.stringify(`${line}\n`)});`
  );

beforeEach(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "esp-wt-setup-")));
  repo = join(tmp, "main");
  worktree = join(tmp, "trees", "task");
  mkdirSync(repo);
  gitIn(repo, "init", "-q", "-b", "main");
  write(
    repo,
    ".gitignore",
    ".esp-skills/\n.env\nsecrets/\nassets/\n*.log\ndata/*\nlocal.ini\n"
  );
  write(repo, "README.md");
  gitIn(repo, "add", ".");
  gitIn(repo, "commit", "-qm", "init");
  gitIn(repo, "worktree", "add", "-q", "-b", "task", worktree);
});

// rmSync removes a link as a link, never what it leads to.
afterEach(() =>
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
);

describe("worktree-setup.mjs", () => {
  test("copies, links and runs, and leaves the worktree clean", () => {
    write(repo, ".worktreeinclude", ".env\n");
    write(repo, ".env", "TOKEN=1\n");
    write(repo, "assets/a.bin");
    configure({ link: ["assets"], run: [countCommand()] });

    const result = setUp();
    assert.equal(result.status, "done");
    assert.deepEqual(result.copied, [".env"]);
    assert.deepEqual(result.linked, ["assets"]);
    assert.deepEqual(result.warnings, []);
    assert.equal(result.commands.length, 1);
    assert.equal(result.commands[0].status, "done");
    assert.ok(result.commands[0].duration_ms > 0);

    assert.equal(read(worktree, ".env"), "TOKEN=1\n");
    write(repo, "assets/later.bin", "later\n");
    assert.equal(read(worktree, "assets/later.bin"), "later\n");
    assert.equal(read(worktree, "ran.log"), "count.cjs\n");

    assert.equal(status(), "");
    gitIn(worktree, "add", "-A");
    assert.equal(gitIn(worktree, "diff", "--cached", "--name-only"), "");
  });

  test("a link that the folder pattern does not match is excluded once", () => {
    write(repo, "assets/a.bin");
    write(repo, "data/[x]/b.bin");
    configure({ link: ["./assets/", "data/[x]"] });
    const exclude = join(repo, ".git", "info", "exclude");
    const before = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
    setUp();
    const after = readFileSync(exclude, "utf8");
    // data/* already matches the link data/[x].
    assert.equal(after, `${before}/assets\n`);
    assert.equal(status(), "");

    const second = join(tmp, "trees", "second");
    gitIn(repo, "worktree", "add", "-q", "-b", "second", second);
    const r = cli("--worktree", second, "--project-dir", repo);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(readFileSync(exclude, "utf8"), after);
    assert.equal(status(second), "");
  });

  test("copies only files that are both included and ignored", () => {
    write(
      repo,
      ".worktreeinclude",
      "# local files\nsecrets/**\nnotes.txt\nREADME.md\n!secrets/skip.pem\n"
    );
    write(repo, "secrets/deep/key one.pem");
    write(repo, "secrets/skip.pem");
    write(repo, "notes.txt");
    write(repo, "local.ini");
    write(repo, "README.md", "changed\n");
    assert.deepEqual(setUp().copied, ["secrets/deep/key one.pem"]);
    for (const path of ["secrets/skip.pem", "notes.txt", "local.ini"])
      assert.equal(existsSync(join(worktree, path)), false, path);
    assert.equal(read(worktree, "README.md"), "README.md\n");
  });

  test("a copied file that the branch does not ignore is excluded", () => {
    write(worktree, ".gitignore", "*.log\n");
    gitIn(worktree, "commit", "-qam", "ignore less");
    write(repo, ".worktreeinclude", ".env\n");
    write(repo, ".env");
    assert.deepEqual(setUp().copied, [".env"]);
    assert.equal(status(), "");
  });

  test("a file below a linked folder is not copied", () => {
    write(repo, ".worktreeinclude", "assets/\n");
    write(repo, "assets/a.bin");
    configure({ link: ["assets"] });
    const result = setUp();
    assert.deepEqual(result.copied, []);
    assert.deepEqual(result.linked, ["assets"]);
    // The link stays when the configuration no longer has it: no copy goes
    // through it into the main checkout.
    configure({});
    write(repo, "assets/b.bin");
    const again = setUp();
    assert.deepEqual(again.copied, []);
    assert.match(again.warnings[0], /assets\/a\.bin: not copied.*is a link/);
  });

  test("a linked file is a copy on Windows and a link elsewhere", () => {
    write(repo, "local.ini", "a=1\n");
    configure({ link: ["local.ini"] });
    const result = setUp();
    assert.deepEqual(result.copied, WINDOWS ? ["local.ini"] : []);
    assert.deepEqual(result.linked, WINDOWS ? [] : ["local.ini"]);
    assert.equal(read(worktree, "local.ini"), "a=1\n");
    assert.equal(
      lstatSync(join(worktree, "local.ini")).isSymbolicLink(),
      !WINDOWS
    );
    const again = setUp();
    assert.deepEqual([...again.copied, ...again.linked], []);
    assert.deepEqual(again.warnings, []);
  });

  test("a second run changes nothing, and --force runs the commands", () => {
    write(repo, ".worktreeinclude", ".env\n");
    write(repo, ".env", "TOKEN=1\n");
    write(repo, "assets/a.bin");
    configure({ link: ["assets"], run: [countCommand()] });
    setUp();
    write(worktree, ".env", "TOKEN=mine\n");

    const again = setUp();
    assert.deepEqual(again.copied, []);
    assert.deepEqual(again.linked, []);
    assert.deepEqual(again.warnings, []);
    assert.deepEqual(
      again.commands.map((c) => c.status),
      ["skipped"]
    );
    assert.equal(read(worktree, "ran.log"), "count.cjs\n");

    assert.equal(setUp("--force").commands[0].status, "done");
    assert.equal(read(worktree, "ran.log"), "count.cjs\ncount.cjs\n");
    assert.equal(read(worktree, ".env"), "TOKEN=mine\n");
  });

  test("a missing source is a warning, and so is a path already there", () => {
    write(repo, "assets/a.bin");
    write(worktree, "assets/own.bin");
    configure({ link: ["cache", "assets", "assets/sub"] });
    const result = setUp();
    assert.deepEqual(result.linked, []);
    assert.equal(result.warnings.length, 3);
    assert.match(result.warnings[0], /^cache: not linked, missing in /);
    assert.match(result.warnings[1], /^assets\/sub: a link to a parent folder/);
    assert.match(result.warnings[2], /^assets: not linked, the worktree/);
    assert.equal(read(worktree, "assets/own.bin"), "assets/own.bin\n");
  });

  test("a tracked, unignored or repository path is an error", () => {
    write(repo, "docs/guide.md");
    gitIn(repo, "add", "docs");
    gitIn(repo, "commit", "-qm", "docs");
    write(repo, "plain/a.txt");
    write(repo, ".worktreeinclude", ".env\n");
    write(repo, ".env");
    for (const [path, reason] of [
      ["docs", /docs is tracked by git/],
      ["README.md", /README\.md is tracked by git/],
      ["plain", /plain is not ignored by git/],
      [".git/hooks", /\.git\/hooks cannot be linked/],
      [".", /\. cannot be linked/]
    ]) {
      configure({ link: [path], run: [countCommand()] });
      const result = setUpFails();
      assert.equal(result.error.step, "link");
      assert.match(result.error.message, reason);
      assert.match(result.stderr, reason);
      // Links are checked before anything changes.
      assert.equal(existsSync(join(worktree, ".env")), false);
      assert.equal(existsSync(join(worktree, "ran.log")), false);
    }
  });

  test("a failed command is named, and the next run continues there", () => {
    const fail = nodeCommand(
      "fail.cjs",
      `for (let i = 0; i < 2000; i++) console.log("line " + i);
console.error("the disk is full");
process.exit(3);`
    );
    const first = countCommand("first.cjs");
    const last = countCommand("last.cjs");
    configure({ run: [first, fail, last] });
    const result = setUpFails();
    assert.equal(result.status, "failed");
    assert.equal(result.error.step, fail);
    assert.deepEqual(
      result.commands.map((c) => c.status),
      ["done", "failed"]
    );
    assert.ok(
      result.stderr.includes(`Command \`${fail}\` failed (exit code 3)`)
    );
    assert.match(result.stderr, /line 1999\s+the disk is full\s*$/);
    assert.ok(!result.stderr.includes("line 100\n"));
    const log = join(repo, ".git", "worktrees", "task", LOG_FILE);
    assert.match(readFileSync(log, "utf8"), /line 100\r?\n/);
    const state = readSetupState(worktree);
    assert.equal(state.status, "failed");
    assert.deepEqual(
      state.commands.map((c) => c.run),
      [first]
    );
    assert.equal(status(), "");

    nodeCommand("fail.cjs", "");
    assert.deepEqual(
      setUp().commands.map((c) => c.status),
      ["skipped", "done", "done"]
    );
    assert.equal(read(worktree, "ran.log"), "first.cjs\nlast.cjs\n");
    assert.equal(readSetupState(worktree).status, "done");
  });

  test("a changed command runs again, with the ones after it", () => {
    const [a, b, c] = ["a", "b", "c"].map((n) => countCommand(`${n}.cjs`, n));
    configure({ run: [a, b] });
    setUp();
    configure({ run: [a, c, b] });
    assert.deepEqual(
      setUp().commands.map((x) => x.status),
      ["skipped", "done", "done"]
    );
    assert.equal(read(worktree, "ran.log"), "a\nb\nc\nb\n");
  });

  test("a repository without a setup is done at once", () => {
    const result = setUp();
    assert.deepEqual(
      [result.copied, result.linked, result.commands, result.warnings],
      [[], [], [], []]
    );
  });

  test("--config-ref reads the setup committed at a ref, over the frozen one", () => {
    const runDir = join(tmp, "run");
    write(
      runDir,
      "config.snapshot.json",
      JSON.stringify({
        worktrees: { setup: { link: ["data/old"], run: [countCommand()] } }
      })
    );
    write(repo, ".env", "TOKEN=1\n");
    write(repo, "assets/a.bin");
    // The setup lands on another branch: the main checkout has no copy of it.
    const other = join(tmp, "trees", "other");
    gitIn(repo, "worktree", "add", "-q", "-b", "landed", other);
    write(other, ".worktreeinclude", ".env\n");
    write(
      other,
      ".esp-skills/config.json",
      JSON.stringify({ worktrees: { setup: { link: ["assets"] } } })
    );
    gitIn(other, "add", "-f", ".worktreeinclude", ".esp-skills/config.json");
    gitIn(other, "commit", "-qm", "Add the setup");

    const result = setUp("--run-dir", runDir, "--config-ref", "landed");
    assert.deepEqual(result.copied, [".env"]);
    assert.deepEqual(result.linked, ["assets"]);
    // A key the ref does not set stays the one of the run.
    assert.equal(read(worktree, "ran.log"), "count.cjs\n");
    assert.equal(status(), "");

    const r = cli(...setupArgs(), "--config-ref", "nowhere");
    assert.equal(r.code, 1);
    assert.match(r.stderr, /No commit nowhere in/);
  });

  test("usage errors exit 2, and a wrong folder exits 1", () => {
    for (const [args, message] of [
      [[...setupArgs(), "--forse"], "Unknown option: --forse"],
      [["--worktre=x"], "Unknown option: --worktre"],
      [[...setupArgs(), "extra"], "Unexpected argument: extra"],
      [["--project-dir", repo], "--worktree is required"],
      [["--worktree", worktree], "--project-dir is required"],
      [["--worktree"], "--worktree requires a value"]
    ]) {
      const r = cli(...args);
      assert.equal(r.code, 2, message);
      assert.equal(r.stdout, "");
      assert.equal(r.stderr, `worktree-setup error: ${message}\n`);
    }
    const other = join(tmp, "other");
    mkdirSync(other);
    gitIn(other, "init", "-q");
    for (const [from, to, reason] of [
      [repo, repo, /Not a linked worktree/],
      [other, worktree, /is not a worktree of/],
      [worktree, worktree, /are the same/],
      [repo, join(tmp, "nowhere"), /Directory not found/]
    ]) {
      const r = cli("--worktree", to, "--project-dir", from);
      assert.equal(r.code, 1);
      assert.match(r.stderr, reason);
    }
    assert.equal(cli("--help").code, 0);
  });
});

describe("setupWorktree", () => {
  const setup = (options) =>
    setupWorktree({ worktree, projectDir: repo, ...options });

  test("records the links in the git directory of the worktree", async () => {
    write(repo, "assets/a.bin");
    assert.equal(readSetupState(worktree), null);
    await setup({ setup: { link: ["assets"] } });
    assert.deepEqual(readSetupState(worktree).links, [
      { path: "assets", source: join(repo, "assets") }
    ]);
    assert.ok(existsSync(join(repo, ".git", "worktrees", "task", STATE_FILE)));
  });

  test("copies again a file whose copy was cut", async () => {
    write(repo, ".worktreeinclude", ".env\n");
    write(repo, ".env", "TOKEN=1\n");
    await setup({ setup: {} });
    const path = join(repo, ".git", "worktrees", "task", STATE_FILE);
    const state = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...state, copying: ".env" }));
    write(worktree, ".env", "TOK");
    assert.deepEqual((await setup({ setup: {} })).copied, [".env"]);
    assert.equal(read(worktree, ".env"), "TOKEN=1\n");
  });

  test("the time limit stops a command and its children", async () => {
    const child = nodeCommand(
      "child.cjs",
      `setInterval(() => require("node:fs").appendFileSync("ticks.log", "x"), 20);`
    );
    const slow = nodeCommand(
      "slow.cjs",
      `console.log("started");
require("node:child_process").spawnSync(${JSON.stringify(child)}, { shell: true });`
    );
    const started = Date.now();
    await assert.rejects(
      setup({ setup: { run: [slow] }, timeoutMs: 2500 }),
      (err) => {
        assert.match(err.message, /reached the time limit of the setup/);
        assert.match(err.message, /started/);
        assert.equal(err.result.error.step, slow);
        return true;
      }
    );
    assert.ok(Date.now() - started < 20_000);
    const ticks = read(worktree, "ticks.log").length;
    assert.ok(ticks > 0);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(read(worktree, "ticks.log").length, ticks);
  });

  test("a process left behind by a command does not hold the setup", async () => {
    const pidFile = join(tmp, "pid");
    const leave = nodeCommand(
      "leave.cjs",
      `const child = require("node:child_process").spawn(process.execPath,
  ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "inherit" });
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
child.unref();`
    );
    try {
      const result = await setup({
        setup: { run: [leave] },
        timeoutMs: 30_000
      });
      assert.equal(result.commands[0].status, "done");
    } finally {
      process.kill(Number(readFileSync(pidFile, "utf8")));
    }
  });
});

describe("removeWorktree", () => {
  const remove = (extra = {}) =>
    removeWorktree({ worktree, projectDir: repo, ...extra });
  const LOCKED = /^esp-skills worktree setup: /;

  /** The reason of the lock of the worktree, or null when it has none. */
  const lockText = () => {
    const file = join(repo, ".git", "worktrees", "task", "locked");
    return existsSync(file) ? readFileSync(file, "utf8").trim() : null;
  };

  /**
   * A command that links as a package install does: node_modules/@x/lib leads
   * to a folder outside the worktree, node_modules/inner to one inside.
   */
  const linkingCommand = () => {
    const exclude = join(repo, ".git", "info", "exclude");
    mkdirSync(dirname(exclude), { recursive: true });
    writeFileSync(exclude, "node_modules\n");
    const outside = join(tmp, "outside", "lib");
    write(tmp, "outside/lib/src/i.js");
    const run = nodeCommand(
      "links.cjs",
      `const { mkdirSync, symlinkSync } = require("node:fs");
const { resolve } = require("node:path");
mkdirSync("node_modules/@x", { recursive: true });
mkdirSync("node_modules/.store/dep", { recursive: true });
symlinkSync(${JSON.stringify(outside)}, "node_modules/@x/lib", "junction");
symlinkSync(resolve("node_modules/.store/dep"), "node_modules/inner", "junction");`
    );
    return { outside, run };
  };

  test("unlinks first: the shared files stay in the main checkout", () => {
    write(repo, "assets/a.bin");
    write(repo, "assets/sub/b.bin");
    configure({ link: ["assets"] });
    setUp();
    assert.ok(lstatSync(join(worktree, "assets")).isSymbolicLink());

    const result = remove();
    assert.deepEqual(result, { ok: true, unlinked: ["assets"], error: null });
    assert.equal(existsSync(worktree), false);
    assert.equal(read(repo, "assets/a.bin"), "assets/a.bin\n");
    assert.equal(read(repo, "assets/sub/b.bin"), "assets/sub/b.bin\n");
    assert.doesNotMatch(gitIn(repo, "worktree", "list"), /task/);
  });

  test("a dirty worktree is kept with its links, until forced", () => {
    write(repo, "assets/a.bin");
    configure({ link: ["assets"] });
    setUp();
    write(worktree, "wip.txt");

    const result = remove();
    assert.equal(result.ok, false);
    assert.deepEqual(result.unlinked, []);
    assert.match(result.error, /untracked|modified|--force/);
    assert.ok(lstatSync(join(worktree, "assets")).isSymbolicLink());
    assert.equal(read(worktree, "assets/a.bin"), "assets/a.bin\n");

    assert.equal(remove({ force: true }).ok, true);
    assert.equal(existsSync(worktree), false);
    assert.equal(read(repo, "assets/a.bin"), "assets/a.bin\n");
  });

  test("a recorded path that is a real folder now is left alone", () => {
    write(repo, "assets/a.bin");
    configure({ link: ["assets"] });
    setUp();
    rmSync(join(worktree, "assets"), { recursive: true });
    write(worktree, "assets/own.bin");

    const result = remove({ force: true });
    assert.deepEqual(result, { ok: true, unlinked: [], error: null });
    assert.equal(read(repo, "assets/a.bin"), "assets/a.bin\n");
  });

  test("a worktree without setup state is removed as git does", () => {
    assert.equal(readSetupState(worktree), null);
    assert.deepEqual(remove(), { ok: true, unlinked: [], error: null });
    assert.equal(existsSync(worktree), false);
  });

  test("the CLI --remove prints the result and exits 1 when kept", () => {
    write(repo, "assets/a.bin");
    configure({ link: ["assets"] });
    setUp();
    write(worktree, "wip.txt");
    const kept = cli("--remove", ...setupArgs());
    assert.equal(kept.code, 1);
    assert.equal(JSON.parse(kept.stdout).status, "kept");
    const done = cli("--remove", "--force", ...setupArgs());
    assert.equal(done.code, 0, done.stderr);
    assert.deepEqual(JSON.parse(done.stdout).unlinked, ["assets"]);
    assert.equal(existsSync(worktree), false);
    assert.equal(read(repo, "assets/a.bin"), "assets/a.bin\n");
  });

  test("links made by a command are unlinked, and what they lead to stays", () => {
    const { outside, run } = linkingCommand();
    write(repo, "assets/a.bin");
    configure({ link: ["assets"], run: [run] });
    setUp();
    assert.equal(
      read(worktree, "node_modules/@x/lib/src/i.js"),
      "outside/lib/src/i.js\n"
    );

    const result = remove();
    assert.equal(result.ok, true, result.error);
    // git for Windows also fails on node_modules/inner, once it has deleted
    // the folder that link leads to. Elsewhere git removes a link as a link.
    assert.deepEqual(
      result.unlinked.sort(),
      WINDOWS
        ? ["assets", "node_modules/@x/lib", "node_modules/inner"]
        : ["assets"]
    );
    assert.equal(existsSync(worktree), false);
    assert.equal(read(outside, "src/i.js"), "outside/lib/src/i.js\n");
    assert.equal(read(repo, "assets/a.bin"), "assets/a.bin\n");
  });

  test("a kept worktree gets every link back, the ones of commands too", () => {
    const { outside, run } = linkingCommand();
    configure({ run: [run] });
    setUp();
    write(worktree, "wip.txt");
    const result = remove();
    assert.equal(result.ok, false);
    assert.deepEqual(result.unlinked, []);
    assert.ok(
      lstatSync(join(worktree, "node_modules/@x/lib")).isSymbolicLink()
    );
    assert.equal(
      read(worktree, "node_modules/@x/lib/src/i.js"),
      "outside/lib/src/i.js\n"
    );
    assert.equal(remove({ force: true }).ok, true);
    assert.equal(read(outside, "src/i.js"), "outside/lib/src/i.js\n");
  });

  test("a tracked folder replaced by a link keeps the worktree", () => {
    write(repo, "docs/guide.md");
    gitIn(repo, "add", "docs");
    gitIn(repo, "commit", "-qm", "docs");
    gitIn(worktree, "merge", "-q", "--ff-only", "main");
    const outside = join(tmp, "outside");
    write(outside, "guide.md", read(worktree, "docs/guide.md"));
    rmSync(join(worktree, "docs"), { recursive: true });
    symlinkSync(outside, join(worktree, "docs"), "junction");

    assert.equal(remove().ok, false);
    assert.ok(lstatSync(join(worktree, "docs")).isSymbolicLink());
    assert.equal(remove({ force: true }).ok, true);
    assert.equal(read(outside, "guide.md"), "docs/guide.md\n");
  });

  for (const flag of ["--skip-worktree", "--assume-unchanged"])
    test(
      `a junction in place of a tracked link is unlinked (${flag})`,
      { skip: !WINDOWS },
      () => {
        // Without symbolic links, git checks a tracked one out as a text file.
        gitIn(repo, "config", "core.symlinks", "false");
        write(tmp, "target.txt", "../../outside");
        const blob = gitIn(repo, "hash-object", "-w", join(tmp, "target.txt"));
        const entry = `120000,${blob},shared`;
        gitIn(repo, "update-index", "--add", "--cacheinfo", entry);
        gitIn(repo, "commit", "-qm", "link");
        gitIn(worktree, "merge", "-q", "--ff-only", "main");
        const outside = join(tmp, "outside");
        write(outside, "a.txt");
        rmSync(join(worktree, "shared"));
        symlinkSync(outside, join(worktree, "shared"), "junction");

        // git sees the change, and keeps the worktree.
        assert.equal(remove().ok, false);
        assert.equal(read(worktree, "shared/a.txt"), "a.txt\n");

        gitIn(worktree, "update-index", flag, "shared");
        assert.equal(gitIn(worktree, "status", "--porcelain"), "");
        const result = remove();
        assert.equal(read(outside, "a.txt"), "a.txt\n");
        assert.deepEqual(result, {
          ok: true,
          unlinked: ["shared"],
          error: null
        });
        assert.equal(existsSync(worktree), false);
      }
    );

  test(
    "a folder that cannot be read stops the removal before git",
    { skip: !WINDOWS },
    () => {
      const { outside, run } = linkingCommand();
      write(repo, "assets/a.bin");
      configure({ link: ["assets"], run: [run] });
      setUp();
      write(worktree, "node_modules/closed/x.js");
      const closed = join(worktree, "node_modules", "closed");
      const acl = (...args) =>
        assert.equal(spawnSync("icacls", [closed, ...args]).status, 0);
      acl("/deny", "*S-1-1-0:(RD)");
      let result;
      try {
        result = remove({ force: true });
      } finally {
        acl("/remove:d", "*S-1-1-0");
      }
      assert.equal(result.ok, false);
      assert.match(result.error, /^Could not unlink .*closed/);
      assert.deepEqual(result.unlinked, []);
      assert.equal(read(worktree, "README.md"), "README.md\n");
      assert.equal(read(worktree, "assets/a.bin"), "assets/a.bin\n");
      assert.match(lockText(), LOCKED);
      assert.equal(remove({ force: true }).ok, true);
      assert.equal(read(outside, "src/i.js"), "outside/lib/src/i.js\n");
    }
  );

  test("git alone cannot remove a worktree with links", () => {
    write(repo, "assets/a.bin");
    configure({ link: ["assets"] });
    setUp();
    for (const force of [[], ["--force"]]) {
      const r = spawnSync("git", ["worktree", "remove", ...force, worktree], {
        cwd: repo,
        encoding: "utf8"
      });
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /worktree-setup\.mjs" --remove --worktree/);
    }
    assert.equal(read(repo, "assets/a.bin"), "assets/a.bin\n");
    assert.equal(read(worktree, "assets/a.bin"), "assets/a.bin\n");

    // A kept worktree is locked again, with the same reason.
    const reason = lockText();
    write(worktree, "wip.txt");
    assert.equal(remove().ok, false);
    assert.equal(lockText(), reason);
    assert.equal(remove({ force: true }).ok, true);
  });

  test("the lock is there before the first link, and not without one", () => {
    configure({ link: ["assets"], run: [] });
    setUp();
    assert.equal(lockText(), null);

    // The link cannot be created: its parent is a file. The lock came first.
    write(repo, "data/sub/a.bin");
    write(worktree, "data", "a file\n");
    configure({ link: ["data/sub"] });
    setUpFails();
    assert.match(lockText(), LOCKED);

    rmSync(join(worktree, "data"));
    assert.deepEqual(setUp().linked, ["data/sub"]);
    const reason = lockText();
    write(repo, "assets/a.bin");
    configure({ link: ["data/sub", "assets"] });
    const again = setUp();
    assert.deepEqual(again.linked, ["assets"]);
    assert.deepEqual(again.warnings, []);
    assert.equal(lockText(), reason);
    assert.equal(remove().ok, true);
  });

  test("on Windows, the lock is there before the first command too", () => {
    const { outside, run } = linkingCommand();
    const lockFile = join(repo, ".git", "worktrees", "task", "locked");
    const check = nodeCommand(
      "check.cjs",
      `require("node:fs").writeFileSync("seen.log",
  String(require("node:fs").existsSync(${JSON.stringify(lockFile)})));`
    );
    configure({ run: [check, run] });
    assert.deepEqual(setUp().warnings, []);
    assert.equal(read(worktree, "seen.log"), String(WINDOWS));
    if (WINDOWS) {
      const git = () =>
        spawnSync("git", ["worktree", "remove", worktree], {
          cwd: repo,
          encoding: "utf8"
        });
      assert.notEqual(git().status, 0);
      // Commands that ran before are skipped, but their links are still there.
      gitIn(repo, "worktree", "unlock", worktree);
      setUp();
      assert.match(lockText(), LOCKED);
      assert.match(git().stderr, /worktree-setup\.mjs" --remove --worktree/);
    } else assert.equal(lockText(), null);
    assert.equal(read(outside, "src/i.js"), "outside/lib/src/i.js\n");
    assert.equal(remove().ok, true);
    assert.equal(existsSync(worktree), false);
    assert.equal(read(outside, "src/i.js"), "outside/lib/src/i.js\n");
  });

  test("a setup that runs again puts a missing lock back", () => {
    write(repo, "assets/a.bin");
    configure({ link: ["assets"] });
    setUp();
    const reason = lockText();
    gitIn(repo, "worktree", "unlock", worktree);
    const again = setUp();
    assert.deepEqual(again.linked, []);
    assert.deepEqual(again.warnings, []);
    assert.equal(lockText(), reason);
    assert.equal(remove().ok, true);
    assert.equal(read(repo, "assets/a.bin"), "assets/a.bin\n");
  });

  test("a lock of the user stays, and blocks the removal", () => {
    write(repo, "assets/a.bin");
    configure({ link: ["assets"] });
    gitIn(repo, "worktree", "lock", "--reason", "mine", worktree);
    assert.match(setUp().warnings[0], /already locked.*mine/);
    for (const force of [false, true]) {
      const result = remove({ force });
      assert.equal(result.ok, false);
      assert.deepEqual(result.unlinked, []);
      assert.match(result.error, /locked.*mine/);
      assert.equal(lockText(), "mine");
      assert.equal(read(worktree, "assets/a.bin"), "assets/a.bin\n");
    }
    gitIn(repo, "worktree", "unlock", worktree);
    assert.equal(remove().ok, true);
    assert.equal(read(repo, "assets/a.bin"), "assets/a.bin\n");
  });

  test("a locked worktree whose folder is gone is removed from git", () => {
    write(repo, "assets/a.bin");
    configure({ link: ["assets"] });
    setUp();
    rmSync(worktree, { recursive: true });
    gitIn(repo, "worktree", "prune");
    assert.match(gitIn(repo, "worktree", "list"), /task/);
    assert.deepEqual(remove(), { ok: true, unlinked: [], error: null });
    assert.doesNotMatch(gitIn(repo, "worktree", "list"), /task/);
    assert.equal(read(repo, "assets/a.bin"), "assets/a.bin\n");
  });

  test("a folder that is not a linked worktree is not touched", () => {
    write(repo, "assets/a.bin");
    const plain = join(repo, "plain");
    mkdirSync(plain);
    symlinkSync(join(repo, "assets"), join(plain, "link"), "junction");
    for (const path of [repo, plain]) {
      const result = remove({ worktree: path, force: true });
      assert.equal(result.ok, false);
      assert.deepEqual(result.unlinked, []);
    }
    assert.ok(lstatSync(join(plain, "link")).isSymbolicLink());
  });

  test(
    "a removal that git leaves half done does not link again",
    { skip: !WINDOWS },
    async () => {
      write(repo, "assets/a.bin");
      configure({ link: ["assets"] });
      setUp();
      const child = spawn(
        process.execPath,
        ["-e", "console.log(1); setInterval(() => {}, 1000)"],
        { cwd: worktree, stdio: ["ignore", "pipe", "ignore"] }
      );
      const exited = once(child, "exit");
      let result;
      try {
        await once(child.stdout, "data");
        result = remove();
      } finally {
        child.kill();
        await exited;
      }
      assert.equal(result.ok, false);
      assert.equal(result.leftover, true);
      assert.deepEqual(result.unlinked, ["assets"]);
      assert.match(result.error, /no longer a worktree.*can be deleted/s);
      assert.equal(existsSync(join(worktree, "assets")), false);
      assert.doesNotMatch(gitIn(repo, "worktree", "list"), /task/);
      assert.equal(read(repo, "assets/a.bin"), "assets/a.bin\n");
    }
  );
});
