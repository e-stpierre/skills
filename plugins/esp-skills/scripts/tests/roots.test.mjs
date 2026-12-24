import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
  expandRoots,
  knownWorktreesRoots,
  readRunsRoots,
  repoIdentity,
  repoName,
  resolveRoot,
  runsRootOf,
  worktreesRootOf
} from "../lib/roots.mjs";

let tmp;

function git(cwd, ...args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
}

/** A repository in <tmp>/<name>, with an origin when one is given. */
function repo(name, origin) {
  const dir = join(tmp, name);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  if (origin) git(dir, "remote", "add", "origin", origin);
  return dir;
}

function worktree(from, name) {
  const path = join(tmp, name);
  const id = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
  git(from, ...id, "commit", "-q", "--allow-empty", "-m", "start");
  git(from, "worktree", "add", "-q", "-b", name, path);
  return path;
}

const mkdir = (...parts) => {
  const dir = join(tmp, ...parts);
  mkdirSync(dir, { recursive: true });
  return dir;
};

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "esp-roots-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe("repoName", () => {
  test("is the last segment of the origin, in every form", () => {
    const dir = repo("checkout", "https://github.com/o/Shop.git");
    for (const [origin, name] of [
      ["https://github.com/o/Shop.git", "shop"],
      ["https://github.com/o/shop/", "shop"],
      ["https://gitlab.com/group/sub/team/shop.git", "shop"],
      ["ssh://git@github.com:22/o/shop.git", "shop"],
      ["git@github.com:o/shop.git", "shop"],
      ["git@host:shop.git", "shop"],
      ["/srv/git/shop.git", "shop"],
      ["/srv/shop/.git", "shop"],
      ["C:\\git\\shop.git\\", "shop"],
      ["https://github.com/o/my.shop_2", "my.shop_2"],
      ["https://github.com/o/.github", "github"],
      ["/srv/My Shop (new)", "my-shop--new"],
      ["/srv/...", "no-repo"]
    ]) {
      git(dir, "remote", "set-url", "origin", origin);
      assert.equal(repoName(dir), name, origin);
    }
  });

  test("without an origin, is the directory of the main checkout", () => {
    const dir = repo("Tea Room");
    assert.equal(repoName(dir), "tea-room");
    assert.equal(repoName(mkdir("Tea Room", "src", "deep")), "tea-room");
  });

  test("a linked worktree has the name of its main checkout", () => {
    const plain = repo("bakery");
    assert.equal(repoName(worktree(plain, "wt-plain")), "bakery");
    const cloned = repo("local-dir", "git@github.com:o/shop.git");
    assert.equal(repoName(worktree(cloned, "wt-cloned")), "shop");
  });

  test("a bare repository has its own name", () => {
    const dir = mkdir("pantry.git");
    git(dir, "init", "-q", "--bare");
    assert.equal(repoName(dir), "pantry");
  });

  test("a directory outside git, or a missing one, is no-repo", () => {
    assert.equal(repoName(mkdir("plain")), "no-repo");
    assert.equal(repoName(join(tmp, "gone")), "no-repo");
  });
});

describe("repoIdentity", () => {
  test("is the host and path of the origin, the same in every form", () => {
    const dir = repo("checkout", "https://github.com/o/shop.git");
    for (const [origin, id] of [
      ["https://github.com/o/Shop.git", "github.com/o/shop"],
      ["https://user:secret@github.com/o/shop", "github.com/o/shop"],
      ["ssh://git@github.com:22/o/shop.git", "github.com/o/shop"],
      ["git@github.com:o/shop.git", "github.com/o/shop"],
      ["https://github.com/p/shop.git", "github.com/p/shop"],
      ["https://gitlab.com/o/shop.git", "gitlab.com/o/shop"],
      ["/srv/git/shop.git", "/srv/git/shop"],
      ["C:\\git\\shop.git", "C:\\git\\shop"]
    ]) {
      git(dir, "remote", "set-url", "origin", origin);
      assert.equal(repoIdentity(dir), id, origin);
    }
  });

  test("without an origin, is the git directory, shared by a worktree", () => {
    const one = repo(join("a", "bakery"));
    const two = repo(join("b", "bakery"));
    assert.notEqual(repoIdentity(one), repoIdentity(two));
    assert.equal(repoIdentity(worktree(one, "wt")), repoIdentity(one));
  });
});

describe("resolveRoot", () => {
  test("replaces every {repo}, and leaves a literal root as it is", () => {
    const dir = repo("checkout", "https://github.com/o/shop.git");
    assert.equal(
      resolveRoot(join(tmp, "{repo}", "x-{repo}"), dir),
      join(tmp, "shop", "x-shop")
    );
    assert.equal(resolveRoot(join(tmp, "runs"), dir), join(tmp, "runs"));
    assert.equal(
      resolveRoot("~/.esp-skills/{repo}/runs", dir, tmp),
      join(tmp, ".esp-skills", "shop", "runs")
    );
  });

  test("runsRootOf and worktreesRootOf fall back to the defaults", () => {
    const base = join(tmp, ".esp-skills");
    assert.equal(runsRootOf({}, tmp, tmp), join(base, "no-repo", "runs"));
    assert.equal(
      worktreesRootOf({}, tmp, tmp),
      join(base, "no-repo", "worktrees")
    );
    const config = {
      runs: { root: join(tmp, "{repo}", "runs") },
      worktrees: { root: join(tmp, "{repo}", "wt") }
    };
    assert.equal(runsRootOf(config, tmp), join(tmp, "no-repo", "runs"));
    assert.equal(worktreesRootOf(config, tmp), join(tmp, "no-repo", "wt"));
  });
});

describe("roots to read", () => {
  test("expandRoots gives the own root first, then the existing ones", () => {
    const dir = repo("checkout", "https://github.com/o/shop.git");
    mkdir("all", "bakery", "runs");
    mkdir("all", "zoo", "runs");
    mkdir("all", "empty");
    writeFileSync(join(tmp, "all", "config.json"), "{}");
    assert.deepEqual(expandRoots(join(tmp, "all", "{repo}", "runs"), dir), [
      join(tmp, "all", "shop", "runs"),
      join(tmp, "all", "bakery", "runs"),
      join(tmp, "all", "zoo", "runs")
    ]);
  });

  test("expandRoots gives a directory with uppercase letters once", (t) => {
    const dir = repo("checkout", "https://github.com/o/Shop.git");
    mkdir("all", "Shop", "runs");
    const own = join(tmp, "all", "shop", "runs");
    if (!existsSync(own)) return t.skip("case-sensitive file system");
    const pattern = join(tmp, "all", "{repo}", "runs");
    assert.deepEqual(expandRoots(pattern, dir), [own]);
  });

  test("expandRoots matches the text around {repo}, and every occurrence", () => {
    mkdir("all", "r.bakery-x", "bakery");
    mkdir("all", "r.zoo-x", "other");
    mkdir("all", "rabakery-x", "bakery");
    assert.deepEqual(
      expandRoots(join(tmp, "all", "r.{repo}-x", "{repo}"), tmp),
      [
        join(tmp, "all", "r.no-repo-x", "no-repo"),
        join(tmp, "all", "r.bakery-x", "bakery")
      ]
    );
  });

  test("expandRoots gives a literal root alone, and copes with no parent", () => {
    const literal = join(tmp, "runs");
    assert.deepEqual(expandRoots(literal, tmp), [literal]);
    assert.deepEqual(expandRoots(join(tmp, "gone", "{repo}"), tmp), [
      join(tmp, "gone", "no-repo")
    ]);
  });

  test("the old location is added once, and only with {repo}", () => {
    const old = join(tmp, ".esp-skills", "runs");
    const pattern = "~/.esp-skills/{repo}/runs";
    const own = join(tmp, ".esp-skills", "no-repo", "runs");
    assert.deepEqual(readRunsRoots([pattern, pattern], tmp, tmp), [own, old]);
    assert.deepEqual(
      readRunsRoots(["~/.esp-skills/runs", undefined, pattern], tmp, tmp),
      [old, own]
    );
    const literal = join(tmp, "runs");
    assert.deepEqual(readRunsRoots([literal, literal], tmp, tmp), [literal]);
  });

  test("knownWorktreesRoots covers every repository and the old location", () => {
    mkdir("bakery", "wt");
    const config = { worktrees: { root: join(tmp, "{repo}", "wt") } };
    assert.deepEqual(knownWorktreesRoots(config, tmp, tmp), [
      join(tmp, "no-repo", "wt"),
      join(tmp, "bakery", "wt"),
      join(tmp, ".esp-skills", "worktrees")
    ]);
    assert.deepEqual(knownWorktreesRoots({}, tmp, tmp), [
      join(tmp, ".esp-skills", "no-repo", "worktrees"),
      join(tmp, ".esp-skills", "worktrees")
    ]);
  });
});
