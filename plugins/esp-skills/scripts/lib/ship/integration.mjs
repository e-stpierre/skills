// How a run brings two branches together: with a merge, or with a rebase when
// the repository can only land the pull request by rebase, which merge commits
// in the branch would break. Used by the base sync and by the task branches.

import { spawnSync } from "node:child_process";
import {
  ghClient,
  MergeError,
  mergePolicy,
  resolveMethod
} from "../../merge-ready.mjs";

const REPO_FIELDS =
  "nameWithOwner,squashMergeAllowed,rebaseMergeAllowed,mergeCommitAllowed";
/** A gh call that hangs must not hold the run: the fallback is a merge. */
const GH_TIMEOUT_MS = 20000;

/** The merge settings of the repository checked out in `cwd`. */
function repoSettings(cwd, env) {
  const prefix = env.ESP_GH_CMD ? JSON.parse(env.ESP_GH_CMD) : ["gh"];
  const res = spawnSync(
    prefix[0],
    [...prefix.slice(1), "repo", "view", "--json", REPO_FIELDS],
    { cwd, encoding: "utf8", windowsHide: true, timeout: GH_TIMEOUT_MS }
  );
  if (res.error) throw new MergeError(`gh could not run: ${res.error.message}`);
  if (res.status !== 0)
    throw new MergeError(
      `gh repo view failed: ${(res.stderr || res.stdout || "").trim()}`
    );
  const data = JSON.parse(res.stdout);
  return {
    repo: data.nameWithOwner,
    squash: Boolean(data.squashMergeAllowed),
    rebase: Boolean(data.rebaseMergeAllowed),
    merge: Boolean(data.mergeCommitAllowed)
  };
}

/**
 * `{ method: merge|rebase, reason }`: rebase only when the pull request will
 * land by rebase (merge.method, or what the repository allows). Settings that
 * cannot be read give a merge.
 */
export function integrationMethod(config, { cwd, base, env = process.env }) {
  const merge = config.merge ?? {};
  const wanted = merge.method ?? "repo";
  if (wanted !== "repo")
    return {
      method: wanted === "rebase" ? "rebase" : "merge",
      reason: `merge.method is ${wanted}`
    };
  try {
    const settings = repoSettings(cwd, env);
    const client = ghClient({ cwd, env });
    // The same facts as the merge check, so both pick the same method.
    const policy = mergePolicy(
      settings,
      client.rules(settings.repo, base),
      client.protection(settings.repo, base)
    );
    const landing = resolveMethod(policy, { preference: merge.preference });
    return {
      method: landing.method === "rebase" ? "rebase" : "merge",
      reason: `the pull request lands with ${landing.method} (${landing.reason})`
    };
  } catch (err) {
    if (!(err instanceof MergeError || err instanceof SyntaxError)) throw err;
    return {
      method: "merge",
      reason: `the merge settings of the repository could not be read: ${err.message}`
    };
  }
}
