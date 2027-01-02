// What a goal's linked tasks wait on, on the flow card (views/goal-flow.tsx): GoalFlow.waits, the open questions and time
// gates the hub proved visible to this reader (goal-flow-waits.ts in the hub). No React here, so the hub's tests read it.
//
// Only what the hub recorded is said: a question waits for an answer, from the roles it was addressed to when the hub
// sends them, and otherwise says that no role is recorded; a time gate waits until its time. No wait is never "nothing
// holds this": what the reader may not see is left out by the hub with no trace, and the card says so plainly, the same
// words whatever is left out. A wait is a gate's, never the goal's next actor. An older hub sends no waits: nothing is said.

import type { FlowHoldCondition, FlowRef, FlowSourceHold, FlowWait, FlowWaitRole, GoalFlow } from "../../src/hub/goal-flow-contract";
import { count } from "./format";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** The widest time a Date holds (ECMAScript: ±8.64e15 ms); past it toISOString throws. */
const MAX_TIME = 8.64e15;
/** A time as ms the board can say, or null: a number that is not finite or lies outside a Date's range is not readable. */
const readableTime = (v: unknown): number | null => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= MAX_TIME ? v : null;
/** A time in words (ISO, whole seconds without ".000"), or null when it is not readable. */
const iso = (ms: number | null): string | null => {
  const t = readableTime(ms);
  return t === null ? null : new Date(t).toISOString().replace(/\.000Z$/, "Z");
};
const ROLES: readonly FlowWaitRole[] = ["lead", "operators", "maintainers", "advisor"];

/** A wait as this board reads it, or null for one it does not know. */
function wait(v: unknown): FlowWait | null {
  if (!isObj(v) || typeof v.ref !== "string" || (v.kind !== "question" && v.kind !== "time") || !Array.isArray(v.holds)) return null;
  const holds = v.holds.filter((h): h is FlowRef => typeof h === "string");
  const holds_more = typeof v.holds_more === "number" && Number.isSafeInteger(v.holds_more) && v.holds_more > 0 ? v.holds_more : 0;
  const responsible = Array.isArray(v.responsible) && v.responsible.length && v.responsible.every((r) => ROLES.includes(r as FlowWaitRole))
    ? (v.responsible as FlowWaitRole[]) : null;
  const next = v.next_action === "answer" || v.next_action === "wait_until" ? v.next_action : null;
  const until = readableTime(v.until);
  if (v.kind === "question") return { ref: v.ref, kind: "question", holds, holds_more, next_action: next === "answer" ? "answer" : null, responsible, until: null };
  return { ref: v.ref, kind: "time", holds, holds_more, next_action: next === "wait_until" && until !== null ? "wait_until" : null, responsible: null, until: next === "wait_until" ? until : null };
}

/** The flow's waits as this board reads them; those holding task when it is given. */
export function flowWaits(f: GoalFlow, task?: FlowRef): FlowWait[] {
  const all = Array.isArray((f as { waits?: unknown }).waits) ? (f.waits as unknown[]).map(wait).filter((w): w is FlowWait => w !== null) : [];
  return task === undefined ? all : all.filter((w) => w.holds.includes(task));
}

const roleWords: Record<FlowWaitRole, string> = { lead: "the lead", operators: "operators", maintainers: "maintainers", advisor: "the advisor" };
const either = (words: string[]) => words.length <= 1 ? words.join("") : `${words.slice(0, -1).join(", ")} or ${words[words.length - 1]}`;

/** A wait in words: what it waits for, and from whom only as recorded. The waits are as the hub listed them when the flow
 * was read; a time gate whose time has passed since (by now, the reader's clock) is said as passed, never as lifted: only
 * the hub lifts it, and the board learns that on the next read. */
export function waitLine(w: FlowWait, now: number = Date.now()): string {
  if (w.kind === "question") {
    const id = /^question:(\d+)$/.exec(w.ref)?.[1] ?? w.ref;
    if (w.next_action !== "answer") return `Question ${id} holds it`;
    return w.responsible
      ? `Question ${id} waits for an answer from ${either(w.responsible.map((r) => roleWords[r]))}`
      : `Question ${id} waits for an answer; who is to answer is not recorded as a role`;
  }
  const at = w.next_action === "wait_until" ? iso(w.until) : null;
  if (at !== null && w.until !== null) {
    return w.until > now ? `Waits until ${at}`
      : `Its time ${at} has passed; it still held when this was read, and whether it holds now is known only when it is read again`;
  }
  return "A time gate holds it; its time is not readable, so it holds until someone removes it";
}

/** What the hub left out of the waits, said rather than dropped. */
export function waitLimitNotes(f: GoalFlow): string[] {
  const more = (f as { waits_more?: unknown }).waits_more;
  const held = (f as { holds_more?: unknown }).holds_more;
  return [
    ...typeof more === "number" && Number.isSafeInteger(more) && more > 0 ? [`${count(more, "more wait")} not sent: questions and time gates may be incomplete.`] : [],
    ...typeof held === "number" && Number.isSafeInteger(held) && held > 0 ? [`${count(held, "more held item")} not sent.`] : [],
  ];
}

/** Always said beside the waits: the hub shows only what it proved the reader may see. */
export const WAIT_LIMITS = "Only questions and time gates this view can show you are listed; others may hold the work.";

// ---- Holds on a task's source item (GoalFlow.holds) -------------------------------------------------------------------
// A hold is said apart from what holds the task: it stops its item's merge, or its draft and the new work the hub would
// open on it, never this task's start. What lifts it is listed as the hub judged it, each condition met or not; a met one
// with the hold still there is said as such (the time has come, it stands until the hub releases it). Only the conditions
// the hub could show are listed, in the same words whatever it left out.

/** A source hold as this board reads it: gates_task_start is false only when the hub sent exactly false, else null (not
 * said in a form this board reads), so that the card never says a hold does not gate the task unless the hub said so. */
export type BoardSourceHold = Omit<FlowSourceHold, "gates_task_start"> & { gates_task_start: false | null };

/** A hold as this board reads it, or null for one it does not know. */
function sourceHold(v: unknown): BoardSourceHold | null {
  if (!isObj(v) || typeof v.ref !== "string" || typeof v.source !== "string" || !Array.isArray(v.tasks) || !Array.isArray(v.conditions)) return null;
  const kinds = ["time", "task", "item", "checks"];
  const conditions = v.conditions.filter((c): c is FlowHoldCondition => isObj(c) && typeof c.ref === "string" && kinds.includes(c.kind as string) && typeof c.met === "boolean")
    .map((c) => ({ ref: c.ref, kind: c.kind, met: c.met, until: readableTime(c.until) }));
  const whole = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : 0;
  return {
    ref: v.ref, source: v.source, tasks: v.tasks.filter((t): t is FlowRef => typeof t === "string"), tasks_more: whole(v.tasks_more),
    stops: v.stops === "merge" || v.stops === "draft_and_new_work" ? v.stops : null, gates_task_start: v.gates_task_start === false ? false : null,
    conditions, conditions_more: whole(v.conditions_more), release: v.release === "hub_when_all_met" && conditions.length > 0 ? "hub_when_all_met" : null,
  };
}

/** The flow's source holds as this board reads them; those on task's source when it is given. An older hub sends none. */
export function flowHolds(f: GoalFlow, task?: FlowRef): BoardSourceHold[] {
  const all = Array.isArray((f as { holds?: unknown }).holds) ? (f.holds as unknown[]).map(sourceHold).filter((h): h is BoardSourceHold => h !== null) : [];
  return task === undefined ? all : all.filter((h) => h.tasks.includes(task));
}

/** A condition in words, and whether it is met, as the hub judged it when the flow was read. A time not met then whose
 * time has passed since (by now) is said as such: met or not stays the hub's word until it is read again. */
export function conditionLine(c: FlowHoldCondition, now: number = Date.now()): string {
  const n = /#(\d+)$/.exec(c.ref)?.[1] ?? "";
  const at = c.kind === "time" ? iso(c.until) : null;
  if (at !== null && c.until !== null && !c.met && c.until <= now) return `the time ${at}: not met when read; that time has passed since`;
  const what = c.kind === "time" ? (at !== null ? `the time ${at}` : "a time that cannot be read")
    : c.kind === "task" ? `task #${/^task:(\d+)$/.exec(c.ref)?.[1] ?? c.ref}` : c.kind === "checks" ? `checks on #${n}` : `item #${n}`;
  return `${what}: ${c.met ? (c.kind === "time" ? "the time has come" : "met") : "not met"}`;
}

/** A hold in lines: what it stops (and that it does not stop this task starting, only when the hub said so), what lifts it,
 * and how it stands as read; times passed since (by now) are said as passed, never as released. */
export function holdLines(h: BoardSourceHold, now: number = Date.now()): string[] {
  const n = /#(\d+)$/.exec(h.source)?.[1] ?? "";
  const stops = h.stops === "merge" ? "it stops the merge through Kinetic"
    : h.stops === "draft_and_new_work" ? "it stops its draft's publication, its automatic rounds and new work the hub would open on it"
      : "what it stops is not recorded";
  const gate = h.gates_task_start === false ? "It is not a condition for this task to start."
    : "Whether it is a condition for this task to start is not said in a form this board reads.";
  const out = [`Its item #${n} is held on the hub: ${stops}. ${gate}`];
  if (h.conditions.length) {
    out.push(`Waits for ${h.conditions.map((c) => conditionLine(c, now)).join("; ")}${h.conditions_more > 0 ? `; and ${count(h.conditions_more, "more condition")}` : ""}.`);
    out.push(h.conditions.every((c) => c.met) && h.conditions_more === 0
      ? "Every condition shown is met; the hold stands until the hub releases it."
      : "The hub releases it by itself once everything it waits for is met.");
  }
  out.push("A person or the lead may release it at any time. Only conditions this view can show you are listed.");
  return out;
}
