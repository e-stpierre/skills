import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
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
});
