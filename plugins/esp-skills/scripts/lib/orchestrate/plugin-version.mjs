// The plugin version of an orchestrate run. A session keeps the version it
// loaded, so a run records the one it started with (orchestrate.json
// `plugin_version`), and the owner is told once when a newer one is installed:
// a --resume in a fresh session uses it.

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { configDir } from "../transcript.mjs";

const MANIFEST = fileURLToPath(
  new URL("../../../.claude-plugin/plugin.json", import.meta.url)
);

function readOrNull(path) {
  try {
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
  } catch {
    return null;
  }
}

/** The version of the plugin these scripts belong to, or null. */
export const ownVersion = () => readOrNull(MANIFEST)?.version ?? null;

const parts = (v) =>
  /^(\d+)\.(\d+)\.(\d+)/
    .exec(String(v ?? ""))
    ?.slice(1)
    .map(Number) ?? null;

/** Whether version `a` is above version `b`; false when either is unknown. */
export function isNewer(a, b) {
  const [x, y] = [parts(a), parts(b)];
  if (!x || !y) return false;
  const i = x.findIndex((n, at) => n !== y[at]);
  return i !== -1 && x[i] > y[i];
}

const samePath = (a, b) => {
  const [x, y] = [resolve(a), resolve(b)];
  return process.platform === "win32"
    ? x.toLowerCase() === y.toLowerCase()
    : x === y;
};

/**
 * The version Claude Code has installed for a project: the one installed for
 * that project, else the one of the user. Null when it cannot tell.
 */
export function installedVersion(projectDir, env = process.env) {
  const plugins = readOrNull(
    join(configDir(env), "plugins", "installed_plugins.json")
  )?.plugins;
  const entries = Object.entries(plugins ?? {})
    .filter(([name]) => name.startsWith("esp-skills@"))
    .flatMap(([, list]) => (Array.isArray(list) ? list : []));
  const own = entries.find(
    (e) => e.projectPath && projectDir && samePath(e.projectPath, projectDir)
  );
  return (own ?? entries.find((e) => e.scope === "user"))?.version ?? null;
}

/** The installed version when it is newer than the one of the run, or null. */
export function newerVersion(state, env = process.env) {
  if (!state.plugin_version) return null;
  const installed = installedVersion(state.project_dir, env);
  return isNewer(installed, state.plugin_version) ? installed : null;
}
