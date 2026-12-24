import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { integrationMethod } from "../lib/ship/integration.mjs";

let dir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "esp-integration-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/**
 * The method for a repository that allows merge and rebase, prefers merge and
 * has no ruleset. `protection` is what GitHub answers about the classic branch
 * protection, or null when it may not be read.
 */
function methodWith(protection) {
  const gh = join(dir, "gh.mjs");
  const settings = {
    nameWithOwner: "acme/bakery",
    squashMergeAllowed: false,
    rebaseMergeAllowed: true,
    mergeCommitAllowed: true
  };
  writeFileSync(
    gh,
    `const [command, target] = process.argv.slice(2);
if (command === "repo") console.log(${JSON.stringify(JSON.stringify(settings))});
else if (target === "graphql") {
  const answer = ${JSON.stringify(protection)};
  if (answer === null) process.exit(1);
  console.log(answer);
}
`
  );
  return integrationMethod(
    { merge: { preference: ["merge", "rebase"] } },
    {
      cwd: dir,
      base: "main",
      env: {
        ...process.env,
        ESP_GH_CMD: JSON.stringify([process.execPath, gh])
      }
    }
  ).method;
}

describe("integrationMethod", () => {
  test("a linear history of the classic protection gives a rebase", () => {
    assert.equal(methodWith('{"requiresLinearHistory":true}'), "rebase");
  });

  test("no classic protection, or an unreadable one, keeps the merge", () => {
    assert.equal(methodWith("null"), "merge");
    assert.equal(methodWith(null), "merge");
  });
});
