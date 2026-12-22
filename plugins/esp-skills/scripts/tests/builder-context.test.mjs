import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = join(PLUGIN, "scripts", "builder-context.mjs");

let tmp;
let home;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "esp-builder-context-"));
  home = join(tmp, "home");
  mkdirSync(home);
});

afterEach(() => rmSync(tmp, { recursive: true, force: true }));

/** Run the hook for an agent whose last model call used `tokens` of context. */
function hook(tokens, input = {}) {
  const dir = join(tmp, "s1", "subagents");
  mkdirSync(dir, { recursive: true });
  const call = (n) =>
    `${JSON.stringify({ type: "assistant", message: { usage: { input_tokens: 0, cache_read_input_tokens: n, output_tokens: 0 } } })}\n`;
  writeFileSync(
    join(dir, "agent-a1.jsonl"),
    `${call(20000)}${call(tokens)}{"type":"user","message":{"content":"x"}}\n{"type":"assi`
  );
  const r = spawnSync(process.execPath, [SCRIPT], {
    encoding: "utf8",
    env: { ...process.env, ESP_SKILLS_HOME: home },
    input:
      typeof input === "string"
        ? input
        : JSON.stringify({
            session_id: "s1",
            transcript_path: join(tmp, "s1.jsonl"),
            cwd: tmp,
            agent_id: "a1",
            agent_type: "esp-skills:esp-builder",
            hook_event_name: "PostToolUse",
            ...input
          })
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, "");
  return r.stdout
    ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext
    : null;
}

describe("builder context limit hook", () => {
  test("a builder at the limit is told to hand over", () => {
    assert.equal(hook(299999), null);
    const notice = hook(312000);
    assert.match(notice, /312k of 300k tokens/);
    assert.match(notice, /Status: partial/);
  });

  test("the limit comes from ship.builder.limit_tokens", () => {
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({ version: 1, ship: { builder: { limit_tokens: 90000 } } })
    );
    assert.match(hook(95000), /95k of 90k/);
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({ version: 1, ship: { builder: { limit_tokens: null } } })
    );
    assert.equal(hook(900000), null);
  });

  test("other agents and the main session are never told", () => {
    assert.equal(hook(500000, { agent_type: "general-purpose" }), null);
    assert.equal(hook(500000, { agent_type: "esp-skills:esp-verifier" }), null);
    assert.equal(hook(500000, { agent_id: undefined }), null);
  });

  test("a missing transcript, a bad config or a bad input stays silent", () => {
    assert.equal(hook(500000, { agent_id: "gone" }), null);
    assert.equal(hook(500000, "not json"), null);
    writeFileSync(join(home, "config.json"), "{");
    assert.equal(hook(500000), null);
  });

  test("hooks.json runs a script that exists", () => {
    const { hooks } = JSON.parse(
      readFileSync(join(PLUGIN, "hooks", "hooks.json"), "utf8")
    );
    const [{ hooks: commands }] = hooks.PostToolUse;
    for (const arg of commands[0].args)
      assert.ok(existsSync(arg.replace("${CLAUDE_PLUGIN_ROOT}", PLUGIN)), arg);
  });
});
