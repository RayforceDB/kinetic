// One goal's flow on its card (views/goal-flow.tsx): what GET /private/v1/goals/flow answers (GoalFlow, the contract in
// src/hub/goal-flow-contract.ts, types only), and how the card says it. No React here, so the hub's tests read it.
//
// The rules the card keeps, all from the contract: nothing is inferred. A review without an approve verdict is not an
// approval; an evidence edge says a report was attached to a criterion, not that it was accepted; merged is not
// delivered, and nothing here ever says delivered; no step says work was dispatched, only what the hub recorded (queued,
// an attempt started). An empty list of holds is "no visible hold", never "clear to run". Unknown stays unknown.

import type {
  FlowAttempt, FlowBlockers, FlowDecision, FlowDelivery, FlowDraft, FlowLink, FlowMerge, FlowReadiness, FlowReadinessState, FlowRef, FlowReview, FlowReviewOutcome,
  FlowStage, FlowTask, FlowTaskState, FlowWait, GoalFlow,
} from "../../src/hub/goal-flow-contract";
import { cost, count, span, tokens } from "./format";
import { type BoardSourceHold, flowHolds, flowWaits, waitLimitNotes } from "./goal-flow-waits";
import type { GoalView } from "./goals";

export type { GoalFlow, FlowTask, FlowDraft, FlowLink, FlowAttempt } from "../../src/hub/goal-flow-contract";

export const GOAL_FLOW_PATH = "/private/v1/goals/flow";
/** The contract version this board reads; another is an answer it does not know. */
export const FLOW_VERSION = 1;

// ---- Loading --------------------------------------------------------------------------------------------------------

/** What a flow is loaded for: the page's identity (session, scope, repository: goalsIdentity), the goal's repository and
 * its key. A flow loaded for any other is never shown. */
export const flowFor = (id: string, repo: string, key: string) => JSON.stringify([id, repo.toLowerCase(), key]);

/** A flow as read: the goal's revision on its card when it was asked for (a newer one means it may be out of date), and
 * when this board received it. */
export type FlowLoaded = { flow: GoalFlow; revision: number; at: number };

export type FlowAnswer =
  | { kind: "ready"; flow: GoalFlow }
  | { kind: "signed-out" }
  | { kind: "refused"; why: string }
  | { kind: "missing"; why: string }
  | { kind: "failed"; why: string };

/** What the flow panel shows. last: the flow read before for the same goal, kept (and said to be old) while it is read
 * again or when reading it again failed. */
export type FlowState =
  | { kind: "loading"; for: string; last: FlowLoaded | null }
  | { kind: "ready"; for: string; last: FlowLoaded }
  | { kind: "failed"; for: string; why: string; last: FlowLoaded | null }
  | { kind: "refused"; for: string; why: string }
  | { kind: "missing"; for: string; why: string }
  | { kind: "signed-out"; for: string };

/** The state for the goal now: one loaded for another (goal, repository, session or scope) is not shown, not even as last. */
export const shownFlow = (s: FlowState | null, key: string): FlowState =>
  s && s.for === key ? s : { kind: "loading", for: key, last: null };

/** Starting to read (again): what was read for the same goal stays, as last. */
export function flowLoading(s: FlowState | null, key: string): FlowState {
  const prev = s && s.for === key && (s.kind === "ready" || s.kind === "loading" || s.kind === "failed") ? s.last : null;
  return { kind: "loading", for: key, last: prev };
}

/** What an answer makes of the state. A failure keeps what was read before for the same goal (shown as stale); a
 * refusal, a goal that is gone or a session that ended drops it: it is no longer theirs to see. */
export function flowAnswered(s: FlowState | null, key: string, a: FlowAnswer, revision: number, now = Date.now()): FlowState {
  const last = s && s.for === key && (s.kind === "ready" || s.kind === "loading" || s.kind === "failed") ? s.last : null;
  switch (a.kind) {
    case "ready": return { kind: "ready", for: key, last: { flow: a.flow, revision, at: now } };
    case "failed": return { kind: "failed", for: key, why: a.why, last };
    case "refused": return { kind: "refused", for: key, why: a.why };
    case "missing": return { kind: "missing", for: key, why: a.why };
    case "signed-out": return { kind: "signed-out", for: key };
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Whether an answer is a flow this board can draw: the version it knows, for the goal asked, with the shape it reads. */
export function isFlow(v: unknown, repo: string, key: string): v is GoalFlow {
  if (!isObj(v) || v.v !== FLOW_VERSION || !isObj(v.goal) || !isObj(v.totals)) return false;
  if (v.goal.key !== key || typeof v.goal.repo !== "string" || v.goal.repo.toLowerCase() !== repo.toLowerCase()) return false;
  if (!Array.isArray(v.tasks) || !Array.isArray(v.drafts) || !Array.isArray(v.links)) return false;
  if (![v.at, v.tasks_more, v.drafts_more, v.links_more].every(isNum)) return false;
  const task = (t: unknown) => isObj(t) && isNum(t.id) && typeof t.state === "string" && isObj(t.source) && isObj(t.queue) &&
    isObj(t.attempts) && Array.isArray(t.attempts.list) && isObj(t.blocked_by) && Array.isArray(t.blocked_by.refs) &&
    isObj(t.merge) && isObj(t.delivery) && isObj(t.source.blocked_by) && Array.isArray(t.source.blocked_by.refs);
  const draft = (d: unknown) => isObj(d) && isNum(d.id) && Array.isArray(d.revisions) && Array.isArray(d.decisions) && isObj(d.merge) && isObj(d.delivery);
  const link = (l: unknown) => isObj(l) && typeof l.from === "string" && typeof l.to === "string" && typeof l.kind === "string";
  return v.tasks.every(task) && v.drafts.every(draft) && v.links.every(link);
}

/** Asks the hub for one goal's flow, with the session's token. Only ever on selection: nothing asks for a goal's flow
 * that nobody opened. */
export async function loadFlow(csrf: string, repo: string, key: string, get: typeof fetch = fetch, signal?: AbortSignal): Promise<FlowAnswer> {
  const q = `?repo=${encodeURIComponent(repo)}&key=${encodeURIComponent(key)}`;
  let r: Response;
  try {
    r = await get(GOAL_FLOW_PATH + q, {
      credentials: "same-origin", cache: "no-store", headers: { "x-kinetic-csrf": csrf },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
    });
  } catch (e) {
    return { kind: "failed", why: (e as Error).message || "no answer" };
  }
  if (r.status === 401) return { kind: "signed-out" };
  if (r.status === 403) return { kind: "refused", why: "This goal's flow is for operators and the maintainers of its project." };
  if (r.status === 404) return { kind: "missing", why: `The hub has no goal ${key} on ${repo} now.` };
  if (r.status === 503) return { kind: "failed", why: "GitHub did not answer whether you maintain this project" };
  if (!r.ok) return { kind: "failed", why: `the hub answered ${r.status}` };
  const v = await r.json().catch(() => null);
  if (!isFlow(v, repo, key)) return { kind: "failed", why: "an answer the board does not know" };
  return { kind: "ready", flow: v };
}

/** Why the flow shown may be out of date, said above it; empty when it is as read just now. */
export function staleNotes(s: FlowState, cardRevision: number, live: boolean, now = Date.now()): string[] {
  if (s.kind !== "ready" && s.kind !== "loading" && s.kind !== "failed") return [];
  const last = s.last;
  if (!last) return [];
  const read = `read ${span(last.at, now) === "under a minute" ? "just now" : span(last.at, now) + " ago"}`;
  const out: string[] = [];
  if (s.kind === "failed") out.push(`Could not read it again (${s.why}): this is the flow as ${read}.`);
  else if (!live) out.push(`The board is not connected to the hub: this is the flow as ${read}; it is read again once connected.`);
  if (cardRevision !== last.revision) out.push(s.kind === "loading" ? "The goal changed since this was read: reading it again…" : "The goal changed since this was read: it may be out of date.");
  return out;
}

/** Whether a flow has nothing to show: no task traced, none left out, no draft. */
export const flowEmpty = (f: GoalFlow) => f.tasks.length === 0 && f.tasks_more === 0 && f.drafts.length === 0 && f.drafts_more === 0;

// ---- Refs -----------------------------------------------------------------------------------------------------------

/** A graph ref in words, and the task it names (for a link), if any. Unknown forms are shown as they are. */
export function refLabel(ref: FlowRef): { text: string; task: number | null } {
  let m: RegExpExecArray | null;
  if ((m = /^task:(\d+)$/.exec(ref))) return { text: `task #${m[1]}`, task: Number(m[1]) };
  if ((m = /^attempt:(\d+)\/(\d+)$/.exec(ref))) return { text: m[2] === "0" ? `#${m[1]}'s report without a run (attempt 0)` : `attempt ${m[2]} of #${m[1]}`, task: Number(m[1]) };
  if ((m = /^item:[^#]+#(\d+)$/.exec(ref))) return { text: m[1] === "0" ? "the project as a whole" : `item #${m[1]}`, task: null };
  if ((m = /^hold:[^#]+#(\d+)$/.exec(ref))) return { text: `a hold on #${m[1]}`, task: null };
  if ((m = /^checks:[^#]+#(\d+)$/.exec(ref))) return { text: `checks on #${m[1]}`, task: null };
  if ((m = /^question:(\d+)$/.exec(ref))) return { text: `question ${m[1]}, unanswered`, task: null };
  if ((m = /^time:(.+)$/.exec(ref))) return { text: `a wait until ${m[1]}`, task: null };
  if ((m = /^plan:(\d+)$/.exec(ref))) return { text: `planned step ${m[1]}`, task: null };
  if ((m = /^revision:(\d+)\/(\d+)$/.exec(ref))) return { text: `draft ${m[1]} revision ${m[2]}`, task: null };
  if ((m = /^draft:(\d+)$/.exec(ref))) return { text: `draft ${m[1]}`, task: null };
  if ((m = /^criterion:[^/]+\/(\d+)\/(\d+)$/.exec(ref))) return { text: `criterion ${Number(m[2]) + 1} (criteria revision ${m[1]})`, task: null };
  if ((m = /^goal:(.+)$/.exec(ref))) return { text: `goal ${m[1]}`, task: null };
  return { text: ref, task: null };
}

const LIVE: readonly FlowTaskState[] = ["open", "assigned", "waiting"];
export const isLive = (s: FlowTaskState) => LIVE.includes(s);

/** What holds a vertex, as the graph says. Nothing visible is not "clear": out of scope it may still be held. */
export function holdLine(b: FlowBlockers): { held: boolean; text: string } {
  if (b.refs.length === 0 && b.more === 0) return { held: false, text: "No visible hold: not a sign that it may run. Holds outside the goal, and questions or time gates this view cannot show you, are left out." };
  const names = b.refs.map((r) => refLabel(r).text);
  if (b.more > 0) names.push(`${b.more} more`);
  return { held: true, text: `Held by ${names.join(", ")}` };
}

// ---- Steps ----------------------------------------------------------------------------------------------------------

export const taskStateLabel: Record<FlowTaskState, string> = {
  open: "Queued", assigned: "Running", waiting: "Waiting", done: "Done", superseded: "Superseded", abandoned: "Abandoned",
  cancelled: "Cancelled", unknown: "State not recorded",
};
export const stageLabel: Record<FlowStage, string> = {
  plan: "Plan", execution: "Execution", review: "Review", verification: "Verification", audit: "Audit", retro: "Retro", other: "Other",
};

/** past: it happened and the task moved on; current: where the task is now; ahead: not reached yet; none: not reached
 * and will not be (the task ended first); na: does not apply to this task (by design, or it is its draft's); unknown: the
 * hub has no record. */
export type StepPhase = "past" | "current" | "ahead" | "none" | "na" | "unknown";
export type Step = { key: "source" | "queue" | "attempts" | "result" | "merge" | "delivery"; label: string; text: string; phase: StepPhase; hot?: boolean };

export function sourceLine(t: FlowTask): string {
  const s = t.source;
  if (s.kind === "internal") return "The project as a whole: nothing on GitHub by design";
  if (s.kind === "unknown" || s.number === null) return "Not on record";
  const st = s.kind === "pr" && s.item_merged === true ? "merged" : s.item_state === "unknown" ? "state not recorded" : s.item_state;
  return `${s.kind === "pr" ? "Pull request" : "Issue"} #${s.number} (${st})`;
}

/** Attempt 0 of a task, when the graph names it: a report completed without a run. It is never in attempts. */
export function attemptZero(f: GoalFlow, task: number): boolean {
  const ref = `attempt:${task}/0`;
  return f.links.some((l) => l.from === ref || l.to === ref);
}

export const outcomeLabel: Record<FlowAttempt["outcome"], string> = {
  running: "running", done: "done", yield: "yielded", lost: "lost (its node went away)", failed: "failed", cancelled: "cancelled",
  handoff: "handed off", unknown: "ended, outcome not recorded",
};

/** One attempt in a line: "Attempt 2 (retry 1) · failed · 12 min · $0.40 · 20k in / 3k out". */
export function attemptLine(a: FlowAttempt): string {
  const parts = [`Attempt ${a.n}${a.retry > 0 ? ` (retry ${a.retry})` : " (first)"}`, outcomeLabel[a.outcome] ?? a.outcome];
  if (a.checkout_failed) parts.push("checkout failed, put back to retry");
  if (typeof a.readiness === "number") parts.push(`under readiness record ${a.readiness}`);
  parts.push(a.outcome === "running" ? "still running" : a.duration_ms === null ? "duration unknown" : span(0, a.duration_ms));
  parts.push(a.cost.usd === null ? "cost unreported" : cost(a.cost.usd));
  if (a.tokens.input || a.tokens.output) parts.push(`${tokens(a.tokens.input)} in / ${tokens(a.tokens.output)} out`);
  return parts.join(" · ");
}

export const reviewLabel: Record<FlowReviewOutcome, string> = {
  pending: "Not finished yet",
  not_completed: "Ended without a result",
  stale: "Result stale: what it read has changed",
  approved: "Approved",
  changes_requested: "Changes requested",
  findings_reported: "Findings reported",
  no_new_findings: "Commented, no new findings: not an approval",
  commented: "Commented (findings not recorded here): not an approval",
  no_verdict: "Done without a verdict: not an approval",
};

export function reviewLine(r: FlowReview): string {
  const parts = [reviewLabel[r.outcome] ?? r.outcome];
  if (r.findings && (r.findings.reported || r.findings.new)) parts.push(`${count(r.findings.reported, "finding")}, ${r.findings.new} new`);
  if (r.target) parts.push(`of draft ${r.target.draft} revision ${r.target.revision}`);
  return parts.join(" · ");
}

function mergeBase(m: FlowMerge): string {
  if (m.base === null) return "branch not said";
  return m.to_default === true ? `into ${m.base}, the default branch` : m.to_default === false ? `into ${m.base}, not the default branch` : `into ${m.base}`;
}

/** What became of a pull request, as GitHub's webhooks told the hub; never a delivery. draftId: for via_draft. */
export function mergeLine(m: FlowMerge, draftId?: number | null): string {
  const pr = m.pull !== null ? `Pull request #${m.pull}` : "A pull request (not on this repository)";
  switch (m.state) {
    case "not_applicable": return "No pull request, by design (project-wide or report-only work)";
    case "via_draft": return draftId != null ? `Through draft ${draftId}: see its pull request below` : "Through its draft: see the drafts below";
    case "unpublished": return "Draft not published: no pull request";
    case "open": return `${pr} open`;
    case "merged": return `${pr} merged ${mergeBase(m)}`;
    case "closed_unmerged": return `${pr} closed without merging`;
    default: return "Not on record (no pull request or draft known to the hub)";
  }
}

/** What the hub can say of delivery: at most that its release notes name the item. Never "delivered". */
export function deliveryLine(d: FlowDelivery): string {
  switch (d.state) {
    case "not_applicable": return "Does not apply";
    case "via_draft": return "As its draft's";
    case "named_in_release_notes": return "Item named in this hub's release notes: not proof that this merge is what shipped";
    default: return "No delivery record (the hub records none for a specific merge)";
  }
}

const mergePhase = (m: FlowMerge): StepPhase =>
  m.state === "merged" || m.state === "closed_unmerged" ? "past" : m.state === "open" ? "current" : m.state === "unknown" ? "unknown" : "na";

/** A task's progression, step by step, with which steps are behind it, where it is now and what it has not reached. */
export function taskSteps(t: FlowTask, f: GoalFlow): Step[] {
  const live = isLive(t.state);
  // Ended without finishing. unknown is not ended: the hub did not say, so what it would have reached is not on record.
  const ended = t.state === "cancelled" || t.state === "abandoned" || t.state === "superseded";
  const unknown = t.state === "unknown";
  const zero = attemptZero(f, t.id);
  const a = t.attempts;
  const running = a.list.some((x) => x.outcome === "running");
  const started = a.total > 0 || zero;
  // Live and nothing running: it waits in the queue, for its first attempt or for another after earlier ones ended.
  const queued = live && !running;
  const held = holdLine(t.blocked_by).held;
  /** A step after where the task is: not yet while it is live, never once it ended, not on record when its state is not. */
  const later: StepPhase = ended ? "none" : live ? "ahead" : "unknown";
  const steps: Step[] = [];

  steps.push({ key: "source", label: "Source", text: sourceLine(t), phase: t.source.kind === "unknown" ? "unknown" : "past" });

  const plan = t.queue.plan ? ` from planned step ${t.queue.plan.id} (${t.queue.plan.state})` : "";
  const waited = t.queue.wait_ms !== null ? `; waited ${span(0, t.queue.wait_ms)} for its first attempt` : "";
  const queueText = `Queued${plan}, priority ${t.queue.priority}${waited}`;
  steps.push({
    key: "queue", label: "Queue",
    text: queued ? (a.total > 0 ? `${queueText}; queued again for another attempt` : `${queueText}; no attempt has started`) : queueText,
    phase: queued ? "current" : started || !unknown ? "past" : "unknown",
    hot: queued && (held || t.readiness?.needed === true),
  });

  const last = a.list[a.list.length - 1];
  let runText: string;
  if (a.total === 0) runText = zero ? "None: a report completed without a run (attempt 0)" : live ? "None started yet" : unknown ? "None on record" : t.state === "done" ? "None on record" : "None";
  else {
    runText = count(a.total, "attempt");
    if (a.retries) runText += `, ${count(a.retries, "retry", "retries")}`;
    if (a.failures) runText += `, ${count(a.failures, "failure")} counted against it`;
    if (zero) runText += "; and a report without a run (attempt 0)";
    if (running) runText += "; one running now";
    else if (live) runText += `; earlier runs only, none finished the task${last ? ` (the last ${outcomeLabel[last.outcome] ?? last.outcome})` : ""}`;
  }
  steps.push({
    key: "attempts", label: "Attempts", text: runText,
    phase: running ? "current" : started ? "past" : live ? "ahead" : ended ? "none" : "unknown",
    hot: a.failures > 0 || a.list.some((x) => x.checkout_failed),
  });

  if (t.review) {
    const o = t.review.outcome;
    // A verdict is never where the task is: it is recorded (past), or still to come while the task is live.
    const phase: StepPhase = o === "not_completed" ? "none" : o !== "pending" ? "past" : live ? "ahead" : ended ? "none" : "unknown";
    steps.push({ key: "result", label: "Verdict", text: reviewLine(t.review), phase, hot: o === "changes_requested" || o === "stale" || o === "findings_reported" });
  } else if (t.writes) {
    const d = t.draft;
    const text = !d ? (t.merge.state === "via_draft" ? "On a draft, no revision linked yet" : "No draft revision linked")
      : `Draft ${d.id}${d.revision !== null ? `, revision ${d.revision}` : ""}${d.starts_from !== null ? ` (from revision ${d.starts_from})` : ""}${d.in_published === true ? ", in what was published" : d.in_published === false ? ", not in what was published" : ""}`;
    steps.push({ key: "result", label: "Draft", text, phase: d && d.revision !== null ? "past" : t.state === "done" ? "unknown" : later });
  }

  const draftId = t.draft?.id ?? null;
  steps.push({ key: "merge", label: "Pull request", text: mergeLine(t.merge, draftId),
    // An open pull request is where a finished task is; while the task is queued or running, that is, and the merge is ahead.
    phase: t.merge.state === "unknown" && !t.writes ? "na" : t.merge.state === "open" && live ? "ahead" : mergePhase(t.merge) });
  // Delivery is never a step behind a task: at most a mention in release notes, which proves nothing of this merge.
  steps.push({ key: "delivery", label: "Delivery", text: deliveryLine(t.delivery), phase: t.delivery.state === "not_applicable" || t.delivery.state === "via_draft" ? "na" : "unknown" });
  return steps;
}

export const phaseLabel: Record<StepPhase, string> = { past: "past", current: "now", ahead: "not yet", none: "not reached", na: "does not apply", unknown: "not on record" };

/** Costs and time of a task's attempts, in a line; a total with unreported attempts is a lower bound. */
export function costLine(c: { usd: number; reported: number; unreported: number }, time: { ms: number; running: number; unknown: number }): string {
  const parts: string[] = [];
  if (c.reported === 0) parts.push(c.unreported > 0 ? `no cost reported (${count(c.unreported, "attempt")})` : "no cost reported");
  else if (c.unreported > 0) parts.push(`at least ${cost(c.usd)} (${count(c.unreported, "attempt")} reported no cost)`);
  else parts.push(cost(c.usd));
  let tt = time.ms > 0 ? span(0, time.ms) : "no time known";
  const extra: string[] = [];
  if (time.running) extra.push(`${time.running} running`);
  if (time.unknown) extra.push(`${time.unknown} of unknown length`);
  if (extra.length) tt += ` (+ ${extra.join(", ")})`;
  parts.push(tt);
  return parts.join(" · ");
}

// ---- Drafts ---------------------------------------------------------------------------------------------------------

const draftState: Record<FlowDraft["state"], string> = { open: "open", published: "published", closed: "closed", unknown: "state not recorded" };
export function draftLine(d: FlowDraft): string {
  const parts = [`Draft ${d.id}${d.number > 0 ? ` on #${d.number}` : " on the project"}`, draftState[d.state] ?? d.state];
  if (d.published_revision !== null) parts.push(`published revision ${d.published_revision}`);
  const refreshes = d.revisions.filter((r) => r.refresh).length;
  parts.push(`${count(d.revisions_total, "revision")}${refreshes ? ` (${refreshes} of those shown only brought it up to its base)` : ""}`);
  return parts.join(" · ");
}

const byLabel: Record<FlowDecision["by"], string> = { person: "a person", operator: "an operator", lead: "the lead", hub: "the hub", unknown: "someone not recorded" };
export function decisionLine(d: FlowDecision): string {
  if (d.kind === "room") return `A decision recorded in the item's room by ${byLabel[d.by] ?? d.by}`;
  const what = d.choice ? d.choice.replace("-", " ") : "a decision not recorded";
  return `${what[0]!.toUpperCase()}${what.slice(1)}${d.revision !== null ? ` at revision ${d.revision}` : ""}, by ${byLabel[d.by] ?? d.by}`;
}

// ---- Evidence and the graph -----------------------------------------------------------------------------------------

export type EvidenceEdgeState = "holds" | "stale" | "past";
export type CriterionEdges = { index: number; revision: number; current: boolean; edges: { attempt: FlowRef; task: number | null; n: number | null; state: EvidenceEdgeState }[] };

const evidenceKind: Record<string, EvidenceEdgeState> = { evidence: "holds", "evidence-stale": "stale", "evidence-past": "past" };
export const evidenceEdgeLabel: Record<EvidenceEdgeState, string> = {
  holds: "attached, and the attachment holds; attachment alone does not establish acceptance",
  stale: "attached, no longer holds",
  past: "earlier: cleared, replaced or for an earlier criteria revision",
};
/** Said with the evidence whatever the card shows: an evidence edge is an attachment, and the verdict is the lead's. */
export const ATTACHMENT_NOTE =
  "What was attached, as the graph links it. Attachment alone does not establish acceptance: whether a criterion is accepted is the lead's verdict, which the card shows for the criteria revision it is of.";

/** A criterion ref of this goal: its revision and index; null for anything else (another goal's included). */
export function criterionRef(f: GoalFlow, ref: string): { revision: number; index: number } | null {
  const m = /^criterion:(.+)\/(\d+)\/(\d+)$/.exec(ref);
  return m && m[1] === f.goal.key ? { revision: Number(m[2]), index: Number(m[3]) } : null;
}

/** The evidence edges per criterion, as the graph gives them (attempt to criterion): independent of verdicts, which are
 * the card's. Whether a criterion is current is its ref's revision against the flow's criteria revision, never the edge's
 * kind. Current criteria first, by index; then earlier revisions'. Past edges after current ones. */
export function evidenceByCriterion(f: GoalFlow): CriterionEdges[] {
  const out = new Map<string, CriterionEdges>();
  for (const l of f.links) {
    const st = evidenceKind[l.kind];
    const c = st ? criterionRef(f, l.to) : null;
    if (!st || !c) continue;
    const k = `${c.revision}/${c.index}`;
    let e = out.get(k);
    if (!e) out.set(k, (e = { index: c.index, revision: c.revision, current: c.revision === f.goal.criteria_revision, edges: [] }));
    const m = /^attempt:(\d+)\/(\d+)$/.exec(l.from);
    // On a criterion of another revision, whatever the kind says, the edge is of the past.
    e.edges.push({ attempt: l.from, task: m ? Number(m[1]) : null, n: m ? Number(m[2]) : null, state: e.current ? st : "past" });
  }
  const order: Record<EvidenceEdgeState, number> = { holds: 0, stale: 1, past: 2 };
  for (const c of out.values()) c.edges.sort((a, b) => order[a.state] - order[b.state]);
  return [...out.values()].sort((a, b) => (a.current === b.current ? b.revision - a.revision || a.index - b.index : a.current ? -1 : 1));
}

/** One current criterion as the flow shows it: its number, and the card's words only when the card is of the same criteria
 * revision; else null, and it is named by number and revision. */
export type CriterionRow = { index: number; revision: number; label: string | null; note: string | null; edges: CriterionEdges["edges"] };
export type CriteriaBinding = { bound: boolean; revision: number; cardRevision: number | null; warning: string | null; rows: CriterionRow[]; earlier: CriterionEdges[] };

/** Binds the flow's current criteria to the card's: only when the card says it is of the flow's criteria revision. The
 * rows are every current index the flow names (in any link) and, when bound, every criterion the card counts; an index
 * past the card's count is listed too, said to be beyond it. Nothing of another revision lends its words. */
export function criteriaBinding(f: GoalFlow, goal: Pick<GoalView, "criteria" | "criteria_more" | "criteria_revision">): CriteriaBinding {
  const revision = f.goal.criteria_revision;
  const cr = goal.criteria_revision;
  const cardRevision = typeof cr === "number" && Number.isSafeInteger(cr) && cr >= 1 ? cr : null;
  const bound = cardRevision === revision;
  const total = goal.criteria.length + goal.criteria_more;
  const edges = new Map(evidenceByCriterion(f).filter((c) => c.current).map((c) => [c.index, c.edges]));
  const seen = new Set<number>(edges.keys());
  for (const l of f.links) for (const end of [l.from, l.to]) {
    const c = criterionRef(f, end);
    if (c && c.revision === revision) seen.add(c.index);
  }
  if (bound) for (let i = 0; i < total; i++) seen.add(i);
  const rows = [...seen].sort((a, b) => a - b).map((index): CriterionRow => {
    let label: string | null = null, note: string | null = null;
    if (bound) {
      if (index < goal.criteria.length) label = goal.criteria[index] ?? null;
      else if (index < total) note = "not shown on the card";
      else note = `beyond the card's ${count(total, "criterion", "criteria")}`;
    }
    return { index, revision, label, note, edges: edges.get(index) ?? [] };
  });
  const warning = bound ? null : cardRevision === null
    ? `The card does not say which criteria revision its criteria are of, so they cannot be matched to this flow's (criteria revision ${revision}): criteria are listed by number, without the card's words or verdicts.`
    : `The card shows criteria revision ${cardRevision}; this flow is of criteria revision ${revision}. Criteria are listed by number, without the card's words or verdicts, which are of another revision.`;
  return { bound, revision, cardRevision, warning, rows, earlier: evidenceByCriterion(f).filter((c) => !c.current) };
}

/** An edge kind that says what was, not what is: an earlier criterion (was-part-of), evidence cleared or replaced (evidence-past). */
export const pastEdge = (kind: string) => /^was-|-past$/.test(kind);

/** Whether an edge is historical: of a past kind, or with an end that is of the past: a criterion of another criteria
 * revision than the flow's. A current kind alone does not make an edge current. */
export function historicalEdge(f: GoalFlow, l: FlowLink): boolean {
  if (pastEdge(l.kind)) return true;
  return [l.from, l.to].some((end) => { const c = criterionRef(f, end); return !!c && c.revision !== f.goal.criteria_revision; });
}

/** The graph slice in counts, by kind, the current edges and the historical ones apart; drawn ones (by the lead or an operator) counted. */
export function linkSummary(f: GoalFlow): { kind: string; past: boolean; n: number; drawn: number }[] {
  const m = new Map<string, { kind: string; past: boolean; n: number; drawn: number }>();
  for (const l of f.links) {
    const past = historicalEdge(f, l), k = `${past ? 1 : 0}\n${l.kind}`;
    let e = m.get(k);
    if (!e) m.set(k, (e = { kind: l.kind, past, n: 0, drawn: 0 }));
    e.n++;
    if (l.drawn) e.drawn++;
  }
  return [...m.values()].sort((a, b) => Number(a.past) - Number(b.past) || b.n - a.n || a.kind.localeCompare(b.kind));
}

// ---- Readiness ------------------------------------------------------------------------------------------------------

/** What the hub says of a queued writer's readiness record (readiness.ts): why it waits, never that it will start. */
export const readinessStateLabel: Record<FlowReadinessState, string> = {
  current: "Its readiness record is current: no confirmation is needed before it starts (other things may still hold it)",
  missing: "Waits for a readiness record: none was agreed for this item",
  outdated: "Waits: its readiness record is outdated",
  question: "Waits for an answer to the readiness record's open question",
  answered: "Waits: the readiness record's question was answered, and an answer starts nothing by itself",
};

function readinessNext(r: FlowReadiness): string {
  if (!r.next) return "";
  return r.next.act === "answer"
    ? " Next: whoever was asked answers it; then the lead or an operator confirms the record."
    : r.state === "missing" ? " Next: the lead or an operator confirms one." : " Next: the lead or an operator confirms it for this version.";
}
function recordWords(rec: NonNullable<FlowReadiness["record"]>): string {
  return `readiness record ${rec.n}${rec.legacy ? " was confirmed before the hub kept the agreed text: it is never current again" : ""}`;
}

/** A task's readiness in a line, or null when there is nothing to say: no record is asked of it (a reading role, a
 * subtask, the setting off, with no record of its own), or an older hub did not send it. needed: it waits for a
 * confirmation or an answer. Nothing here says it was or will be dispatched. */
export function readinessLine(t: Pick<FlowTask, "state" | "attempts"> & { readiness?: FlowReadiness }): { text: string; needed: boolean } | null {
  const r = t.readiness;
  if (!r || !isObj(r)) return null;
  const rec = r.record;
  if (r.requirement === "unknown") return { text: "Readiness not read for this task.", needed: false };
  if (r.requirement === "not_applicable") return null;
  if (r.requirement === "off") return rec ? { text: `The project's readiness setting is off now; ${recordWords(rec)}.`, needed: false } : null;
  if (r.state !== null) {
    const changed = r.changed.length ? ` Changed since it was agreed: ${r.changed.join(", ")}.` : "";
    const unsettled = r.unsettled ? " Two versions of the title or text have the same time, so which one holds is not known." : "";
    const own = rec ? ` Its latest: ${recordWords(rec)}.` : "";
    return { text: `${readinessStateLabel[r.state] ?? r.state}.${changed}${unsettled}${readinessNext(r)}${own}`, needed: r.needed === true };
  }
  // Required, not queued: running, waiting or ended. What it ran under is what its attempts say.
  const last = t.attempts.list[t.attempts.list.length - 1];
  // An older hub sends no readiness of an attempt: then nothing is said of it.
  const under = !last || last.readiness === undefined ? "" : last.readiness !== null ? `attempt ${last.n} started under readiness record ${last.readiness}` : `attempt ${last.n} started under no readiness record`;
  const running = isLive(t.state) ? " Whether a next attempt would need a new confirmation is not evaluated here." : "";
  const parts = [under, rec ? `its latest ${recordWords(rec)}` : "it has no readiness record"].filter(Boolean);
  return { text: `Readiness required: ${parts.join("; ")}.${running}`, needed: false };
}

// ---- Totals and limits ----------------------------------------------------------------------------------------------

/** The whole flow in a few lines; merged is counted, delivered is never claimed. */
export function totalsLines(f: GoalFlow): string[] {
  const t = f.totals;
  const out = [`${count(t.tasks, "task")} traced · ${count(t.attempts, "attempt")}${t.retries ? ` (${count(t.retries, "retry", "retries")})` : ""} · ${costLine(t.cost, t.time)}`];
  const stages = (Object.keys(stageLabel) as FlowStage[]).filter((s) => t.by_stage?.[s]).map((s) => `${t.by_stage[s]} ${stageLabel[s].toLowerCase()}`);
  if (stages.length) out.push(`By stage: ${stages.join(", ")}`);
  const reviews = (Object.keys(reviewLabel) as FlowReviewOutcome[]).filter((o) => t.reviews?.[o]).map((o) => `${t.reviews[o]} ${shortReview[o]}`);
  if (reviews.length) out.push(`Reviews: ${reviews.join(", ")}`);
  if (isNum(t.readiness_needed) && t.readiness_needed > 0)
    out.push(`Readiness: ${count(t.readiness_needed, "queued writer")} ${t.readiness_needed === 1 ? "waits" : "wait"} for a confirmation or an answer`);
  out.push(`${count(t.merged, "pull request")} merged${t.named_in_release_notes ? `, ${t.named_in_release_notes} of them named in this hub's release notes` : ""} · delivered: not recorded (merged is not delivered)`);
  return out;
}
const shortReview: Record<FlowReviewOutcome, string> = {
  pending: "pending", not_completed: "not completed", stale: "stale", approved: "approved", changes_requested: "changes requested",
  findings_reported: "with findings", no_new_findings: "no new findings", commented: "commented", no_verdict: "without a verdict",
};

/** What the hub left out, said rather than dropped. */
export function limitNotes(f: GoalFlow): string[] {
  const out: string[] = [];
  if (f.tasks_more > 0) out.push(`${count(f.tasks_more, "more linked task")} not traced: the hub traces the first ${f.tasks.length}.`);
  if (f.drafts_more > 0) out.push(`${count(f.drafts_more, "more draft")} not shown.`);
  if (f.links_more > 0) out.push(`${count(f.links_more, "more graph edge")} not sent: evidence and holds may be incomplete.`);
  // An older hub does not send criteria_past: nothing is said of it then.
  const past = isObj(f.criteria_past) ? f.criteria_past : null;
  if (past && isNum(past.more) && past.more > 0)
    out.push(`${count(past.more, "earlier criterion", "earlier criteria")} (of ${count(past.revisions, "earlier criteria revision")}) not read: the hub reads the newest ${past.asked}, so older evidence may be missing.`);
  const att = f.tasks.reduce((n, t) => n + (t.attempts.more > 0 ? 1 : 0), 0);
  if (att) out.push(`${count(att, "task")} with older attempts not shown.`);
  const rev = f.drafts.filter((d) => d.revisions_more > 0 || d.decisions_more > 0).length;
  if (rev) out.push(`${count(rev, "draft")} with older revisions or decisions not shown.`);
  out.push(...waitLimitNotes(f), ...cutNotes(f));
  if (f.truncated && out.length === 0) out.push("The hub says part of this flow was left out.");
  return out;
}

/** The limits of what delivery can say here, always shown with the flow. */
export const DELIVERY_LIMITS =
  "Merged is not delivered: the hub keeps no record that a specific merge shipped. At most, its release notes name an item's number, and only on Kinetic's own repository.";

// ---- Cuts inside a wait or a hold -------------------------------------------------------------------------------------
// A wait lists at most limits.blockers of the tasks it holds (holds_more: the rest), and a source hold at most as many of
// the tasks on its item (tasks_more). A task left out of such a list is still held: the card must not read its absence as
// "nothing holds it". Only what the hub sent places it: a task's own held-by (blocked_by) names every visible wait that
// holds it unless that list is cut too, and a source hold stands on every traced task whose source is its item. Where
// neither settles it, the card says the task may be held, never that it is not.

/** At most this many waits, and as many holds, are named in the limit notes or a task's warning; the rest are counted. */
export const CUT_NAMED = 3;

const positive = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const gateName = (w: FlowWait) => {
  const q = /^question:(\d+)$/.exec(w.ref)?.[1];
  return q !== undefined ? `Question ${q}` : "A time gate";
};
const itemName = (h: BoardSourceHold) => `#${/#(\d+)$/.exec(h.source)?.[1] ?? "?"}`;
const and = (words: string[]) => words.length <= 1 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;

/** What a task waits on and the holds that stand on its item, unlisted ones included, and what may hold it that the card
 * cannot settle (unsure: each a sentence). */
export type TaskGates = { waits: FlowWait[]; holds: BoardSourceHold[]; unsure: string[] };
export function taskGates(f: GoalFlow, t: Pick<FlowTask, "ref" | "blocked_by" | "source">): TaskGates {
  const allWaits = flowWaits(f);
  const by = t.blocked_by ?? { refs: [], more: 0 };
  const waits = allWaits.filter((w) => w.holds.includes(t.ref) || by.refs.includes(w.ref));
  // A wait that left tasks out and is not among this task's held-by, when that list was cut as well: it may hold it.
  const maybe = by.more > 0 ? allWaits.filter((w) => w.holds_more > 0 && !waits.includes(w)) : [];
  const src = t.source?.ref ?? null;
  const holds = flowHolds(f).filter((h) => h.tasks.includes(t.ref) || src !== null && h.source.toLowerCase() === src.toLowerCase());
  const unsure: string[] = [];
  if (maybe.length) {
    const one = maybe.length === 1, named = maybe.slice(0, CUT_NAMED).map(gateName), rest = maybe.length - named.length;
    const list = and(rest > 0 ? [...named, count(rest, "more wait")] : named);
    unsure.push(`${list} ${one ? "lists" : "list"} only part of the tasks ${one ? "it holds" : "they hold"}, and this task's own held-by list is cut too: ${one ? "it" : "they"} may hold this task.`);
  }
  const heldMore = (f as { holds_more?: unknown }).holds_more;
  if (holds.length === 0 && src !== null && !/#0$/.test(src) && positive(heldMore))
    unsure.push(`Its item may be held on the hub too: ${count(heldMore, "more held item")} ${heldMore === 1 ? "was" : "were"} not sent.`);
  return { waits, holds, unsure };
}

/** A wait's own cut in words, or null: how many tasks it holds that it does not list. */
export const waitCutLine = (w: FlowWait): string | null =>
  w.holds_more > 0 ? `It holds ${count(w.holds_more, "more task")} not listed with it.` : null;

/** A hold's own cut in words, or null: how many tasks on its item it does not list. */
export const holdCutLine = (h: BoardSourceHold): string | null =>
  h.tasks_more > 0 ? `It stands on ${count(h.tasks_more, "more task")} on ${itemName(h)} not listed with it; every traced task on ${itemName(h)} shows it.` : null;

/** The cuts inside waits and holds, for the flow's limit notes: at most CUT_NAMED of each named, the rest counted. */
export function cutNotes(f: GoalFlow): string[] {
  const out: string[] = [];
  const waits = flowWaits(f).filter((w) => w.holds_more > 0);
  for (const w of waits.slice(0, CUT_NAMED))
    out.push(`${gateName(w)} holds ${count(w.holds_more, "more task")} not listed with it: a task shows it where its own held-by names it, and says so where that cannot be told.`);
  const wr = waits.length - CUT_NAMED;
  if (wr > 0) out.push(`${count(wr, "more wait")} also ${wr === 1 ? "holds" : "hold"} more tasks than ${wr === 1 ? "it lists" : "they list"}.`);
  const holds = flowHolds(f).filter((h) => h.tasks_more > 0);
  for (const h of holds.slice(0, CUT_NAMED))
    out.push(`The hold on ${itemName(h)} stands on ${count(h.tasks_more, "more task")} not listed with it: every traced task on ${itemName(h)} shows it.`);
  const hr = holds.length - CUT_NAMED;
  if (hr > 0) out.push(`${count(hr, "more hold")} also ${hr === 1 ? "stands" : "stand"} on more tasks than ${hr === 1 ? "it lists" : "they list"}.`);
  return out;
}

/** Whether a task's hold line is shown: always when its held-by names something; the generic "No visible hold" line only
 * for a live task with no wait or source hold shown on its card, as it would read as contradicting them. */
export const showHoldLine = (t: Pick<FlowTask, "state" | "blocked_by">, g: Pick<TaskGates, "waits" | "holds">): boolean =>
  holdLine(t.blocked_by).held || isLive(t.state) && g.waits.length === 0 && g.holds.length === 0;
