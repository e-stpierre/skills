// esp-orchestrate decisions: what to do with a choice raised in the queue, and
// where the owner's answer goes when it comes back.
//
// `decide` applies the autonomy level of the run: ask-all sends every decision
// to the owner and waits, ask-important applies the default and asks about the
// kinds of orchestrate.ask_on, full-auto applies the default and asks nothing.
// The cases of NEVER_DEFAULT wait for the owner at every level. `answer`
// compares the owner's answer with what is in place and names, for each unit
// it touches, a note (not running), a message (running) or a correction
// (already landed). Both log to decisions.jsonl.

import { appendDecision } from "../../runs.mjs";
import { configOf, runDirOf } from "../ship/state.mjs";
import { LANDED } from "./units.mjs";
import {
  itemIdOf,
  keyIn,
  ORCHESTRATOR,
  OWNER,
  recordAnswer,
  refuseResolved,
  required,
  textOf,
  updateItem
} from "./queue.mjs";
import {
  AUTONOMY_LEVELS,
  OrchestrateError,
  readGraph,
  readState
} from "./state.mjs";

export { AUTONOMY_LEVELS };
/** A unit that used up its recoveries, its last attempt included. */
const REPEATED_FAILURE = "repeated-failure";
/** The important kinds, which orchestrate.ask_on chooses from. */
export const IMPORTANT_KINDS = [
  "scope",
  "product",
  "irreversible",
  REPEATED_FAILURE
];
/** Never decided on a default, at any level. */
export const NEVER_DEFAULT = [
  // An owner gate of an epic
  "owner-gate",
  // An open critical security finding
  "critical-security",
  // A force-push outside a task branch
  "force-push",
  // A bypassed branch rule
  "branch-rule",
  // Anything only the owner can do
  "owner-only"
];
export const ROUTINE = "routine";
export const IMPORTANCES = [ROUTINE, ...IMPORTANT_KINDS, ...NEVER_DEFAULT];

const rankOf = (importance) =>
  NEVER_DEFAULT.includes(importance) ? 2 : importance === ROUTINE ? 0 : 1;

/** What to do with a decision: apply, ask-and-apply or ask-and-wait. */
export function actionFor({ autonomy, askOn, importance }) {
  if (!AUTONOMY_LEVELS.includes(autonomy))
    throw new OrchestrateError(
      `autonomy must be one of ${AUTONOMY_LEVELS.join(", ")}`,
      2
    );
  if (!IMPORTANCES.includes(importance))
    throw new OrchestrateError(
      `--importance must be one of ${IMPORTANCES.join(", ")}`,
      2
    );
  if (NEVER_DEFAULT.includes(importance) || autonomy === "ask-all")
    return "ask-and-wait";
  if (autonomy !== "ask-important" || !askOn.includes(importance))
    return "apply";
  // Its last attempt already failed: no default is left to apply.
  return importance === REPEATED_FAILURE ? "ask-and-wait" : "ask-and-apply";
}

function riskOf(importance) {
  if (importance === "irreversible" || NEVER_DEFAULT.includes(importance))
    return "high";
  return importance === ROUTINE ? "low" : "medium";
}

/** The level of the run: its own setting when it has one, else the config. */
export function autonomyOf(state) {
  const config = configOf(state.config_snapshot).orchestrate;
  return {
    autonomy: state.settings.autonomy ?? config.autonomy,
    askOn: config.ask_on
  };
}

/** The units an item touches: the one that raised it, and those it blocks. */
const unitsOf = (item) => [
  ...new Set([item.unit, ...item.blocks].filter((id) => id !== ORCHESTRATOR))
];

/** decide --item <id> --importance <kind> [--default <letter>]. */
export function cmdDecide(options, env = process.env) {
  const dir = runDirOf(options);
  const state = readState(dir);
  const graph = readGraph(dir);
  const id = itemIdOf(options.item, "--item");
  const given = required(options, "importance", "decide");
  const { autonomy, askOn } = autonomyOf(state);
  // Checks --importance before the item is read.
  actionFor({ autonomy, askOn, importance: given });

  let action;
  const item = updateItem(
    dir,
    id,
    (target, at) => {
      refuseResolved(target);
      const isGate = graph?.units.some(
        (u) => u.id === target.unit && u.kind === "gate"
      );
      const importance =
        isGate && !NEVER_DEFAULT.includes(given) ? "owner-gate" : given;
      const before = target.decided?.importance;
      if (
        target.status === "waiting" &&
        before &&
        rankOf(importance) < rankOf(before)
      )
        throw new OrchestrateError(
          `${id} waits for the owner as ${before}: it cannot become ${importance}`
        );
      action = actionFor({ autonomy, askOn, importance });
      const choice = keyIn(
        target.options,
        textOf(options, "default") ?? target.recommended,
        "default"
      );
      if (!choice && action !== "ask-and-wait")
        throw new OrchestrateError(
          `${id} has no options, so no default can be applied: raise it again with --choice and --recommended`
        );
      target.decided = { importance, autonomy, action, at };
      target.deferred = null;
      if (action !== "ask-and-wait") target.default_applied = choice.key;
      if (action === "apply")
        recordAnswer(target, { choice, text: null, by: ORCHESTRATOR, at });
      else target.status = "waiting";
      const shown = choice && `${choice.key} (${choice.text})`;
      const outcome = {
        apply: `applied ${shown}`,
        "ask-and-apply": `applied ${shown} and asked the owner`,
        "ask-and-wait": `asked the owner, nothing applied${shown ? `, ${shown} suggested` : ""}`
      }[action];
      appendDecision(
        dir,
        {
          phase: "run",
          source: "agent",
          risk: riskOf(importance),
          decision: `${id} ${target.title}: ${outcome}`,
          rationale: `${importance} decision at the ${autonomy} level: ${action}`,
          alternatives: target.options
            .filter((o) => o.key !== choice?.key)
            .map((o) => o.text),
          refs: [id, ...unitsOf(target)]
        },
        env
      );
    },
    env
  );
  return { action, default: item.default_applied, item };
}

/** Where an answer reaches a unit, from its status. */
export function whereFor(status) {
  if (LANDED.has(status)) return "correction";
  return status === "running" ? "message" : "note";
}

/** True when the answer is what the work already follows. */
function inPlace(item, choice, text) {
  if (!choice || text) return false;
  // Reopening an item clears the default, so a default is newer than an
  // earlier answer unless the item is resolved.
  if (item.status !== "resolved" && item.default_applied)
    return item.default_applied === choice.key;
  return item.answer?.option === choice.key && !item.answer.text;
}

const WHERE = ["correction", "message", "note"];

/**
 * answer --item <id> --option <letter> [--answer <text>]: record what the
 * owner decided. An answer given later than another one replaces it, and the
 * same answer given again returns where it had to go the first time.
 */
export function cmdAnswer(options, env = process.env) {
  const dir = runDirOf(options);
  const state = readState(dir);
  const id = itemIdOf(options.item, "--item");
  const option = textOf(options, "option");
  const text = textOf(options, "answer");
  if (!option && !text)
    throw new OrchestrateError(
      "answer needs --option <letter> or --answer <text>",
      2
    );
  const item = updateItem(
    dir,
    id,
    (target, at) => {
      const choice = keyIn(target.options, option, "option");
      const last = target.status === "resolved" ? target.answer : null;
      const repeated =
        last?.by === OWNER &&
        last.apply &&
        last.option === (choice?.key ?? null) &&
        last.text === text;
      if (!repeated) {
        const same = inPlace(target, choice, text);
        const units = same
          ? []
          : unitsOf(target).map((unit) => {
              const status = state.units[unit]?.status ?? null;
              return { unit, status, where: whereFor(status) };
            });
        const where = same
          ? "none"
          : (WHERE.find((w) => units.some((u) => u.where === w)) ?? "note");
        recordAnswer(target, { choice, text, by: OWNER, at });
        target.answer.apply = { where, units };
      }
      const { where, units } = target.answer.apply;
      const said = [choice && `${choice.key} (${choice.text})`, text]
        .filter(Boolean)
        .join(": ");
      const places = units.map((u) => `${u.where} for ${u.unit}`).join(", ");
      const importance = target.decided?.importance ?? ROUTINE;
      appendDecision(
        dir,
        {
          phase: "run",
          source: "operator",
          risk: riskOf(importance),
          decision: `${id} ${target.title}: the owner answered ${said}`,
          rationale:
            where === "none"
              ? "The work already follows this answer"
              : `Applied as ${places || "a note for the run"}`,
          alternatives: target.options
            .filter((o) => o.key !== choice?.key)
            .map((o) => o.text),
          refs: [id, ...unitsOf(target)]
        },
        env
      );
    },
    env
  );
  return { ...item.answer.apply, item };
}
