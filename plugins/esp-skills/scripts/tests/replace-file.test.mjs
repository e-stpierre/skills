import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { addItem, queuePath, readQueue } from "../lib/orchestrate/queue.mjs";
import { replaceFile } from "../lib/replace-file.mjs";
import { writeJson } from "../lib/ship/state.mjs";

let dir;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "esp-replace-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const failing = (code, times) => {
  let left = times;
  const rename = (from, to) => {
    if (left-- > 0) throw Object.assign(new Error(code), { code });
    renameSync(from, to);
  };
  return rename;
};

test("a rename refused while a reader has the file is tried again", () => {
  const path = join(dir, "a.json");
  writeFileSync(path, "old");
  for (const code of ["EPERM", "EACCES", "EBUSY"]) {
    replaceFile(path, code, { rename: failing(code, 3) });
    assert.equal(readFileSync(path, "utf8"), code);
  }
});

test("it gives up after the time limit, or at once on another error", () => {
  const path = join(dir, "a.json");
  writeFileSync(path, "old");
  const refused = (code, timeoutMs) => {
    const rename = failing(code, Infinity);
    assert.throws(() => replaceFile(path, "new", { rename, timeoutMs }), {
      code
    });
  };
  refused("EPERM", 30);
  const start = Date.now();
  refused("ENOSPC", 60000);
  assert.ok(Date.now() - start < 5000);
  assert.equal(readFileSync(path, "utf8"), "old");
  assert.deepEqual(readdirSync(dir), ["a.json"]);
});

test("both writers work beside a process that keeps reading their file", async () => {
  const state = join(dir, "state.json");
  writeJson(state, { n: 0 });
  writeFileSync(queuePath(dir), "");
  const reader = spawn(
    process.execPath,
    [
      "-e",
      `const { readFileSync } = require("node:fs");
let ready = false;
setInterval(() => {
  for (let i = 0; i < 200; i++)
    for (const path of process.argv.slice(1))
      try { readFileSync(path); } catch {}
  if (!ready) process.stdout.write("ready");
  ready = true;
}, 0);`,
      state,
      queuePath(dir)
    ],
    { stdio: ["ignore", "pipe", "inherit"] }
  );
  try {
    await once(reader.stdout, "data");
    for (let n = 1; n <= 60; n++) {
      writeJson(state, { n });
      addItem(dir, {
        unit: "01",
        kind: "risk",
        title: `Oven ${n} overheats`,
        detail: null,
        evidence: [],
        choices: [],
        recommended: null,
        applied: null,
        blocks: []
      });
    }
  } finally {
    const closed = once(reader, "exit");
    reader.kill();
    await closed;
  }
  assert.equal(JSON.parse(readFileSync(state, "utf8")).n, 60);
  assert.equal(readQueue(dir).length, 60);
});
