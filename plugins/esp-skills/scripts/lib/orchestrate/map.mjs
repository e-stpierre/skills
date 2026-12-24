// map --epic <index>: the Milestone Map of an epic index, from the parser and
// the overlap rules of the scheduler. It reads the epic files only: no
// network, no gh, no run.

import { readFileSync } from "node:fs";
import { dependencyMap, mapReport } from "../dependency-map.mjs";
import { replaceFile } from "../replace-file.mjs";
import { stringOption } from "../ship/state.mjs";
import { parseEpic } from "./epic.mjs";
import { pairFacts } from "./schedule.mjs";
import { OrchestrateError } from "./state.mjs";

const TITLE = "Milestone Map";

/** What keeps two independent milestones apart, in a few words, or null. */
function apartReason(a, b) {
  const { resources, files, missing_files } = pairFacts(a, b);
  if (resources.length > 0) return `shares ${resources.join(", ")}`;
  if (files.length > 0)
    return files.length > 2
      ? `shares ${files[0]} and ${files.length - 1} more`
      : `shares ${files.join(", ")}`;
  if (missing_files.length > 0)
    return `no complete file list in ${missing_files.join(", ")}`;
  return null;
}

/** The map of a parsed epic. */
export function milestoneMap(epic) {
  const nodes = epic.milestones.map((m) => ({
    ...m,
    // A milestone the index lists under no repository is in its own one.
    repo: m.repo ?? "home",
    gate: !m.plan
  }));
  return dependencyMap(nodes, {
    apart: apartReason,
    sequential: epic.mode === "sequential"
  });
}

/** Print the map; --write puts it in the index, --verify fails on another one. */
export function cmdMap(options) {
  const file = stringOption(options.epic);
  if (!file) throw new OrchestrateError("map needs --epic <index>", 2);
  if (options.write && options.verify)
    throw new OrchestrateError("map takes --write or --verify, not both", 2);
  const epic = parseEpic(file);
  const { status, text, report } = mapReport(readFileSync(epic.index, "utf8"), {
    title: TITLE,
    parent: /^milestones\b/i,
    map: milestoneMap(epic),
    noun: "milestones"
  });
  if (options.write && status !== "current") replaceFile(epic.index, text);
  return {
    output: {
      file: epic.index,
      status: options.write && status !== "current" ? "written" : status,
      mode: epic.mode,
      ...report
    },
    exitCode: options.verify && status !== "current" ? 1 : 0
  };
}
