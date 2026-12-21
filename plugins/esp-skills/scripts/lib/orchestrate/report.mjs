// esp-orchestrate reports: the result of a child, as one small file.
//
// A child ends with `report`, whatever launched it, and the file
// <run-dir>/reports/<unit>.json is all the orchestrator reads of it:
// { unit, attempt, status, summary, pr, result, source, at }. Three rules:
//
// - A report of an older child of the same unit is refused. Each child has an
//   attempt number, printed in its brief (briefs/<unit>.md, "attempt <n>"), and
//   a report below the one of the brief, or below the one already written,
//   comes from a child that was replaced.
// - An investigation reports the path of its result.md, which has to exist
//   when it is done.
// - A ship unit whose child ended without reporting has its ship.json read as
//   the report, once the esp-ship run has ended: `report --unit <id>` with no
//   --status writes it (source "ship.json"), and `reportOf` gives it without
//   writing.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { now } from "../../runs.mjs";
import { replaceFile } from "../replace-file.mjs";
import { readJson, runDirOf, stringOption } from "../ship/state.mjs";
import { childBriefPath, REPORT_STATUSES } from "./brief-child.mjs";
import { unitRunDir } from "./units.mjs";
import { OrchestrateError, readGraph, readState } from "./state.mjs";

const PR_URL = /^https?:\/\/[^\s/]+\/[^\s/]+\/[^\s/]+\/pull\/\d+\/?$/;
const ALL_STATUSES = [...new Set(Object.values(REPORT_STATUSES).flat())];

export const reportPath = (runDir, id) => join(runDir, "reports", `${id}.json`);

/** The attempt number of the child a brief was written for, or null. */
export function briefAttempt(runDir, id) {
  const path = childBriefPath(runDir, id);
  if (!existsSync(path)) return null;
  const found = /^Kind \S+, attempt (\d+)/m.exec(readFileSync(path, "utf8"));
  return found ? Number(found[1]) : null;
}

/** The report file of a unit, or null. */
export function readReportFile(runDir, id) {
  const path = reportPath(runDir, id);
  return existsSync(path) ? readJson(path) : null;
}

/**
 * How the esp-ship run ended, as a report: { status, summary, pr }, or null
 * while it is running or absent.
 */
export function shipReport(shipDir) {
  const path = join(shipDir, "ship.json");
  if (!existsSync(path)) return null;
  const ship = readJson(path);
  const stop = ship.halt ?? ship.stop;
  let status;
  let summary;
  if (stop) {
    status = ship.halt ? "halted" : ship.stop.status;
    const blockers = ship.steps?.at(-1)?.blockers ?? [];
    summary = [stop.reason, ...blockers].filter(Boolean).join(". ");
  } else {
    const phases = ship.phases ?? [];
    const left = phases.some(
      (p) => !["done", "skipped"].includes(ship.phase_status?.[p])
    );
    if (left || !phases.length) return null;
    status = ship.phase_status.merge === "done" ? "merged" : "done";
    summary = "The esp-ship run ended";
  }
  return {
    status,
    summary: summary || `ship.json: ${status}`,
    pr: ship.pr ?? null
  };
}

function shipDirOf(runDir, unit, state) {
  return (
    state?.units?.[unit.id]?.run_dir ??
    unit.run_dir ??
    unitRunDir(runDir, unit.id)
  );
}

/**
 * The report of a unit: its file, else for a ship unit the ship.json of an
 * ended run (source "ship.json"), else null. With `attempt` (the current
 * one), a file of an older attempt is passed over for the ship.json.
 */
export function reportOf(runDir, unit, state = null, attempt = null) {
  const file = readReportFile(runDir, unit.id);
  const older =
    file &&
    Number.isInteger(attempt) &&
    Number.isInteger(file.attempt) &&
    file.attempt < attempt;
  if (file && !older) return file;
  if (unit.kind !== "ship") return null;
  const found = shipReport(shipDirOf(runDir, unit, state));
  return found ? { unit: unit.id, ...found, source: "ship.json" } : null;
}

export function cmdReport(options) {
  const id = stringOption(options.unit);
  if (!id) throw new OrchestrateError("report needs --unit <id>", 2);
  const dir = runDirOf(options);
  const state = readState(dir);
  const graph = readGraph(dir);
  const unit = graph?.units.find((u) => u.id === id);
  if (!unit)
    throw new OrchestrateError(
      `Unknown unit ${id}${graph ? ` (units: ${graph.units.map((u) => u.id).join(", ")})` : ""}`
    );

  const status = stringOption(options.status);
  const attemptText = stringOption(options.attempt);
  const attempt = attemptText === null ? null : Number(attemptText);
  if (attempt !== null && !(Number.isInteger(attempt) && attempt >= 1))
    throw new OrchestrateError("--attempt must be a whole number from 1", 2);

  // Older children are refused, with or without their own status.
  const current = Math.max(
    briefAttempt(dir, id) ?? 0,
    readReportFile(dir, id)?.attempt ?? 0
  );
  if (attempt !== null && attempt < current)
    throw new OrchestrateError(
      `Refused: this report is of attempt ${attempt} of unit ${id}, and attempt ${current} is the current child`
    );

  let entry;
  if (status === null) {
    // No status: the ship.json of an ended run is the report.
    const found =
      unit.kind === "ship" ? shipReport(shipDirOf(dir, unit, state)) : null;
    if (!found)
      throw new OrchestrateError(
        unit.kind === "ship"
          ? `report needs --status and --summary: the esp-ship run of unit ${id} has not ended`
          : "report needs --status and --summary",
        2
      );
    entry = { ...found, source: "ship.json" };
  } else {
    const allowed = REPORT_STATUSES[unit.kind] ?? ALL_STATUSES;
    if (!allowed.includes(status))
      throw new OrchestrateError(
        `A ${unit.kind} unit reports ${allowed.join(", ")}, not ${status}`,
        2
      );
    const summary = stringOption(options.summary)?.trim();
    if (!summary) throw new OrchestrateError("report needs --summary", 2);
    const pr = stringOption(options.pr);
    if (pr !== null && !PR_URL.test(pr))
      throw new OrchestrateError(`Not a pull request URL: ${pr}`, 2);
    const resultOption = stringOption(options.result);
    const result = resultOption ? resolve(resultOption) : null;
    if (unit.kind === "investigate" && status === "done") {
      if (!result)
        throw new OrchestrateError(
          "An investigation reports --result <path of result.md>",
          2
        );
      if (!existsSync(result))
        throw new OrchestrateError(`${result} does not exist: write it first`);
    }
    entry = { status, summary, pr, result, source: "report" };
  }

  const report = {
    unit: id,
    attempt: attempt ?? (current || 1),
    ...entry,
    at: now()
  };
  const path = reportPath(dir, id);
  mkdirSync(dirname(path), { recursive: true });
  replaceFile(path, `${JSON.stringify(report, null, 2)}\n`);
  return { recorded: true, path, report };
}
