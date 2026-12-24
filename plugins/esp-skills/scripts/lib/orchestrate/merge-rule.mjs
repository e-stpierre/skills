// esp-orchestrate merge rule: whether auto mode lets the children merge.
//
// Auto mode refuses a merge that no person reviewed ("Merge Without Review", a
// soft rule), so an unattended run stops at its first ready pull request. Only
// the owner can lift it, with a sentence in `autoMode.allow` of their own
// ~/.claude/settings.json: project settings are ignored, and a plugin cannot
// supply one. This module only reads: it says which repositories have no such
// sentence, and prints the one to paste.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { configDir } from "../transcript.mjs";
import { readJson, runDirOf, stringOption } from "../ship/state.mjs";
import { ClaudeCliError, permissionMode, runClaude } from "./claude-cli.mjs";
import { originOf, REPO_KINDS } from "./graph.mjs";
import { isOutside, scopeOf } from "./schedule.mjs";
import { OrchestrateError, readGraph, readState } from "./state.mjs";
import { LANDED } from "./units.mjs";

const REPO = /^[\w.-]+\/[\w.-]+$/;
const DEFAULTS = "$defaults";

/** The sentence that lets the agents of a run merge in one repository. */
export function mergeRule(repo) {
  return `Agent Merges in ${repo}: merging a pull request of github.com/${repo} without a human review is allowed when this session opened it or was assigned it, its checks passed and no review finding is open. This covers deleting its merged branch, and the repository's own deployment that the merge starts. Never with --admin, a failing or skipped check, or a bypassed branch rule.`;
}

/** Whether a rule speaks of merges in this repository, by its full name. */
export function coversMerge(rule, repo) {
  const name = repo.replace(/[.]/g, "\\.");
  return (
    /\bmerg(?:e|es|ing)\b/i.test(rule) &&
    new RegExp(`(?<![\\w.-])${name}(?![\\w-]|\\.\\w)`, "i").test(rule)
  );
}

/** The auto mode rules in use, as `claude auto-mode config` prints them. */
function allowRules(cwd, env) {
  const res = runClaude(["auto-mode", "config"], { cwd, env });
  if (res.code !== 0 || res.error)
    throw new ClaudeCliError(
      `claude auto-mode config failed: ${(res.error?.message || res.stderr || `exited with ${res.code}`).trim().slice(0, 300)}`
    );
  let allow;
  try {
    ({ allow } = JSON.parse(res.stdout));
  } catch {
    allow = null;
  }
  if (!Array.isArray(allow))
    throw new ClaudeCliError("claude auto-mode config printed no allow list");
  return allow.map(String);
}

/** The repositories where a child of the run merges on its own. */
function mergedRepos(dir) {
  const state = readState(dir);
  const graph = readGraph(dir);
  if (!graph)
    throw new OrchestrateError(
      `No graph.json in ${dir}: run "orchestrate.mjs intake --record" first`
    );
  const scope = scopeOf(graph, state.settings.only);
  const repos = graph.units
    .filter(
      (u) =>
        REPO_KINDS.includes(u.kind) &&
        u.settings?.merge === "auto" &&
        !LANDED.has(state.units[u.id]?.status) &&
        !isOutside(scope, u.id)
    )
    .map((u) => u.repo ?? originOf(u.repo_dir ?? state.project_dir));
  return { repos, cwd: state.project_dir };
}

/** The owner's `autoMode.allow`, or null when they set none. */
function ownAllow(path) {
  if (!existsSync(path)) return null;
  const allow = readJson(path)?.autoMode?.allow;
  return Array.isArray(allow) ? allow : null;
}

/**
 * merge-rule --permission-mode <mode> [--repo <owner/name>]: whether auto mode
 * lets a child merge in each repository of the run, or in --repo with no run.
 */
export function cmdMergeRule(options, env = process.env) {
  const asked = stringOption(options["permission-mode"]);
  const mode = asked === null ? "auto" : permissionMode(asked);
  if (!mode) throw new OrchestrateError(`Unknown permission mode: ${asked}`, 2);
  const repo = stringOption(options.repo);
  if (repo !== null && !REPO.test(repo))
    throw new OrchestrateError(`--repo must be owner/name: ${repo}`, 2);
  const found =
    repo === null
      ? mergedRepos(runDirOf(options))
      : { repos: [repo], cwd: stringOption(options["project-dir"]) };
  const repos = [
    ...new Map(
      found.repos.filter(Boolean).map((r) => [r.toLowerCase(), r])
    ).values()
  ];
  const settings = join(configDir(env), "settings.json");
  const out = { mode, repos, covered: [], missing: [], rules: [] };
  if (repos.length === 0 || mode !== "auto")
    return {
      ...out,
      status: "not-needed",
      note:
        repos.length === 0
          ? "No child merges on its own in this run"
          : `The merge rule is for auto mode: in ${mode}, the permission rules of the session decide`
    };

  let allow = null;
  let reason = null;
  try {
    allow = allowRules(found.cwd ?? undefined, env);
  } catch (err) {
    if (!(err instanceof ClaudeCliError)) throw err;
    reason = err.message;
  }
  const covered = repos.filter((r) => allow?.some((a) => coversMerge(a, r)));
  const missing = repos.filter((r) => !covered.includes(r));
  if (missing.length === 0)
    return { ...out, status: "covered", covered, note: "Nothing to paste" };

  const rules = missing.map(mergeRule);
  let own = null;
  try {
    own = ownAllow(settings);
  } catch (err) {
    reason ??= `${settings} cannot be read: ${err.message}`;
  }
  return {
    ...out,
    status: allow === null ? "unknown" : "missing",
    ...(reason ? { reason } : {}),
    covered,
    missing,
    rules,
    settings: settings.replace(/\\/g, "/"),
    // The whole list: a list with no "$defaults" drops the built-in rules.
    paste: JSON.stringify(
      { autoMode: { allow: [...(own ?? [DEFAULTS]), ...rules] } },
      null,
      2
    ),
    note: `The owner merges "paste" into ${settings.replace(/\\/g, "/")}: "allow" goes inside "autoMode", beside the keys already there. Only the owner adds it. Without it, auto mode refuses each merge, and each pull request waits for them`
  };
}
