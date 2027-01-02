// The goals board (views/goals.tsx): what the hub's private read answers (src/hub/goal-board.ts, GOALS_PATH), and how
// the page puts it. No React here, so the hub's tests read it.

export const GOALS_PATH = "/private/v1/goals";

export type GoalStatus = "active" | "blocked" | "paused" | "done";
/** One criterion's evidence: whether it holds, and the task and attempt it rests on (null when missing). No reasons, reports or digests.
 * verdict and finding are optional: a hub without them sends neither, and then valid only means a current report exists, not
 * that anyone checked it. finding is the reviewer's note in a line, never the report. */
export type EvidenceState = "missing" | "valid" | "stale";
export type Verdict = "accepted" | "partial" | "rejected";
export type CriterionEvidence = { state: EvidenceState; task: number | null; attempt: number | null; verdict?: Verdict | null; finding?: string | null };
/** Who acts next on a goal; null or absent when the hub has not recorded it. */
export type NextActor = "lead" | "advisor" | "person" | "worker";
export type GoalView = {
  key: string; repo: string; title: string; criteria: string[]; criteria_more: number; priority: number;
  evidence: CriterionEvidence[]; evidence_count: Record<EvidenceState, number>; done_stale: boolean;
  status: GoalStatus; next: string; blocker: string; next_actor?: NextActor | null;
  tasks: number[]; tasks_more: number; budget: number; used: number; full: boolean;
  updated_at: number; progress_at: number | null; revision: number;
  /** The criteria revision the card's criteria are of (the hub's goalView sends it; an older hub does not). Without it,
   * the card's criteria cannot be matched to criterion refs (criterion:KEY/REVISION/INDEX), as a goal's flow names them. */
  criteria_revision?: number;
};
export type GoalsAnswer = { scope: "operator" | "maintainer"; repo: string | null; goals: GoalView[]; more: number; partial: { repos: number } | null; at: number };

/** Who asks and for what: the page's goals are only ever shown for the identity they were loaded for. */
export type GoalsWho = {
  user: { login: string; id: number; csrf: string } | null;
  viewer: { operator: boolean; maintains: string[] };
  repo: string | null;
};

// A short fingerprint of the session's token: a new session of the same person is another identity, and the token
// itself is not copied into keys.
function fingerprint(v: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < v.length; i++) h = Math.imul(h ^ v.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(36);
}

/** The identity goals are loaded for, and the key the page is mounted under: the session (person and which sign-in),
 * the scope (operator, the projects maintained) and the repository. Null: nobody is signed in. */
export function goalsIdentity(w: GoalsWho): string | null {
  if (!w.user) return null;
  const maintains = [...new Set(w.viewer.maintains.map((r) => r.toLowerCase()))].sort().join(",");
  return JSON.stringify([w.user.login.toLowerCase(), w.user.id, fingerprint(w.user.csrf), w.viewer.operator ? "operator" : "maintainer", maintains, w.repo?.toLowerCase() ?? ""]);
}

/** How the goals page is mounted (views/goals.tsx, GoalsView): under the identity as its key, so a change of session,
 * scope or repository mounts a new page whose state starts at initialGoals, never at what the last one loaded. */
export function goalsMount(w: GoalsWho): { key: string; id: string | null; csrf: string; repo: string | null } {
  const id = goalsIdentity(w);
  return { key: id ?? "signed-out", id, csrf: w.user?.csrf ?? "", repo: w.repo };
}

/** What the page shows. Each state but signed-out names the identity it is for. */
export type GoalsState =
  | { kind: "signed-out" }
  | { kind: "loading"; id: string }
  | { kind: "refused"; id: string; why: string }
  | { kind: "failed"; id: string; why: string }
  | { kind: "ready"; id: string; answer: GoalsAnswer };

/** Where a freshly mounted page starts: loading for someone signed in, never signed-out (no sign-in prompt flashes). */
export const initialGoals = (id: string | null): GoalsState => (id ? { kind: "loading", id } : { kind: "signed-out" });

/** The state to draw for the identity now: one loaded for any other (another person, session, scope or repository) is not shown. */
export const shownFor = (s: GoalsState, id: string | null): GoalsState =>
  !id ? { kind: "signed-out" } : s.kind !== "signed-out" && s.id === id ? s : { kind: "loading", id };

/** Asks the hub for the goals, with the session's token; what comes back is only ever for this identity. */
export async function loadGoals(id: string, csrf: string, repo: string | null, get: typeof fetch = fetch): Promise<GoalsState> {
  const q = repo ? `?repo=${encodeURIComponent(repo)}` : "";
  let r: Response;
  try {
    r = await get(GOALS_PATH + q, { credentials: "same-origin", cache: "no-store", headers: { "x-kinetic-csrf": csrf }, signal: AbortSignal.timeout(10_000) });
  } catch (e) {
    return { kind: "failed", id, why: (e as Error).message || "no answer" };
  }
  if (r.status === 401) return { kind: "signed-out" };
  if (r.status === 403) return { kind: "refused", id, why: "Goals are for operators and the maintainers of a project." };
  if (!r.ok) return { kind: "failed", id, why: `the hub answered ${r.status}` };
  const answer = (await r.json().catch(() => null)) as GoalsAnswer | null;
  if (!answer || !Array.isArray(answer.goals)) return { kind: "failed", id, why: "an answer the board does not know" };
  return { kind: "ready", id, answer: { ...answer, goals: answer.goals.map(withCriteriaRevision) } };
}

/** A goal as the board keeps it: criteria_revision kept when the hub sent a whole number from 1, dropped otherwise (an
 * older hub, or a value the board does not know), so a goal's flow never binds the card's criteria on a guess. */
export function withCriteriaRevision(g: GoalView): GoalView {
  const { criteria_revision: cr, ...rest } = g;
  return typeof cr === "number" && Number.isSafeInteger(cr) && cr >= 1 ? { ...rest, criteria_revision: cr } : rest;
}

/** The goals by project, in the hub's order (blocked, active, paused, done; then priority, the higher first). */
export function byProject(goals: GoalView[]): { repo: string; goals: GoalView[] }[] {
  const out = new Map<string, { repo: string; goals: GoalView[] }>();
  for (const g of goals) {
    const k = g.repo.toLowerCase();
    let p = out.get(k);
    if (!p) out.set(k, (p = { repo: g.repo, goals: [] }));
    p.goals.push(g);
  }
  return [...out.values()];
}

/** A project's goals in a line: "3 goals in parallel · 1 blocked · 1 at its linked-task budget". */
export function projectLine(goals: GoalView[]): string {
  const n = (s: GoalStatus) => goals.filter((g) => g.status === s).length;
  const live = goals.filter((g) => g.status === "active" || g.status === "blocked").length;
  const full = goals.filter((g) => g.full && g.status !== "done").length;
  const parts = [live === 1 ? "1 goal under way" : `${live} goals in parallel`];
  if (n("blocked")) parts.push(`${n("blocked")} blocked`);
  if (n("paused")) parts.push(`${n("paused")} paused`);
  if (n("done")) parts.push(`${n("done")} done`);
  const stale = goals.filter((g) => g.done_stale).length;
  if (stale) parts.push(`${stale} done on evidence that no longer holds`);
  if (full) parts.push(`${full} at ${full === 1 ? "its" : "their"} linked-task budget`);
  return parts.join(" · ");
}

/** The budget is how many tasks may be linked to this goal, nothing more: "3 of 5 linked tasks". */
export function budgetLine(g: GoalView): string {
  const of = `${g.used} of ${g.budget} linked ${g.budget === 1 ? "task" : "tasks"}`;
  return g.full && g.status !== "done" ? `${of} · budget reached: no more tasks link to this goal until it is raised` : of;
}

/** What was left out of a list, said rather than dropped: "and 3 more criteria not shown". */
export const moreLine = (n: number, one: string, many = one + "s") => (n > 0 ? `and ${n} more ${n === 1 ? one : many} not shown` : "");

/** The whole answer's gaps: goals past the hub's limit, and projects whose access could not be settled. */
export function answerNotes(a: GoalsAnswer): string[] {
  const out: string[] = [];
  if (a.more > 0) out.push(`${a.more} more ${a.more === 1 ? "goal is" : "goals are"} not shown: the hub sends the first ${a.goals.length}.`);
  if (a.partial) out.push(`Partial: the goals of ${a.partial.repos} ${a.partial.repos === 1 ? "project are" : "projects are"} left out because whether you maintain ${a.partial.repos === 1 ? "it" : "them"} could not be checked now. Open a project's goals on their own, or try again later.`);
  return out;
}

/** What to say first of a goal: why it waits, or what it does next. */
export function nowLine(g: GoalView): { label: string; text: string } {
  if (g.status === "blocked") return { label: "Blocked", text: g.blocker || "No reason given" };
  if (g.status === "paused") return { label: "Paused", text: g.blocker || g.next || "No reason given" };
  if (g.status === "done") return { label: "Done", text: g.next };
  return { label: "Next", text: g.next || "Nothing planned yet" };
}

/** A criterion's evidence; one the hub did not send is missing. */
export const evidenceAt = (g: GoalView, i: number): CriterionEvidence => g.evidence?.[i] ?? { state: "missing", task: null, attempt: null };
export const evidenceLabel: Record<EvidenceState, string> = { missing: "Missing", valid: "Valid", stale: "Stale" };

/** How many criteria hold: "1 of 3 criteria hold · 1 stale · 1 missing". */
export function evidenceSummary(g: GoalView): string {
  const c = g.evidence_count ?? { missing: 0, valid: 0, stale: 0 };
  const total = c.missing + c.valid + c.stale;
  const parts = [`${c.valid} of ${total} ${total === 1 ? "criterion holds" : "criteria hold"}`];
  if (c.stale) parts.push(`${c.stale} stale`);
  if (c.missing) parts.push(`${c.missing} missing`);
  return parts.join(" · ");
}

/** The warning a done goal carries when its evidence no longer holds; null for any other goal. */
export function doneStaleLine(g: GoalView): string | null {
  if (!g.done_stale) return null;
  const c = g.evidence_count ?? { missing: 0, valid: 0, stale: 0 };
  const bad = c.stale + c.missing;
  return `Done, but the evidence for ${bad} ${bad === 1 ? "criterion no longer holds" : "criteria no longer hold"}: check the tasks below before relying on it.`;
}

export const statusLabel: Record<GoalStatus, string> = { active: "Active", blocked: "Blocked", paused: "Paused", done: "Done" };

// Verdicts, findings and who acts next (all optional in the hub's answer). What a criterion shows, in order of precedence:
// missing or stale evidence first, whatever verdict came with it; then the verdict on the current report. A current report
// without a verdict (or from a hub that sends none) is reported, not accepted. Only an accepted criterion counts as met.

export type CriterionMark = "accepted" | "partial" | "rejected" | "unchecked" | "stale" | "missing";
export const markLabel: Record<CriterionMark, string> = {
  accepted: "Accepted", partial: "Partial", rejected: "Rejected", unchecked: "Reported, not checked", stale: "Stale", missing: "Missing",
};
const verdicts: readonly Verdict[] = ["accepted", "partial", "rejected"];
export const FINDING_MAX = 280;

/** A finding as shown: one line, no control characters, at most FINDING_MAX characters (a cut one ends in an ellipsis). */
export function findingText(v: unknown): string {
  if (typeof v !== "string") return "";
  const c = [...v.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim()];
  return c.length > FINDING_MAX ? c.slice(0, FINDING_MAX - 1).join("").trimEnd() + "…" : c.join("");
}

/** What one criterion shows: its mark, and a finding only when it is about the current report (never for stale or missing). */
export function criterionMark(e: CriterionEvidence): { mark: CriterionMark; finding: string } {
  if (e.state !== "valid" && e.state !== "stale") return { mark: "missing", finding: "" };
  if (e.state === "stale") return { mark: "stale", finding: "" };
  return { mark: verdicts.find((x) => x === e.verdict) ?? "unchecked", finding: findingText(e.finding) };
}

/** Accepted criteria against all of them, and what is left. Missing and stale are counted over every criterion (the hub
 * counts them); verdicts are known only for the criteria sent, so when a reported criterion is left out the count says
 * it is of those shown. */
export function acceptance(g: GoalView): { accepted: number; total: number; exact: boolean; gaps: string[] } {
  const c = g.evidence_count ?? { missing: 0, valid: 0, stale: 0 };
  const total = c.missing + c.valid + c.stale;
  const n: Record<CriterionMark, number> = { accepted: 0, partial: 0, rejected: 0, unchecked: 0, stale: 0, missing: 0 };
  for (let i = 0; i < g.criteria.length; i++) n[criterionMark(evidenceAt(g, i)).mark]++;
  const expected = g.criteria.length + g.criteria_more;
  if (total !== expected || ![c.valid, c.missing, c.stale].every(x => Number.isSafeInteger(x) && x >= 0) ||
      n.missing > c.missing || n.stale > c.stale || g.criteria.length - n.missing - n.stale > c.valid) {
    return { accepted: 0, total: expected, exact: false, gaps: ["inconsistent evidence counts"] };
  }
  const hidden = Math.max(0, c.valid - (n.accepted + n.partial + n.rejected + n.unchecked));
  const gaps: string[] = [];
  if (c.missing) gaps.push(`${c.missing} missing`);
  if (c.stale) gaps.push(`${c.stale} stale`);
  if (n.rejected) gaps.push(`${n.rejected} rejected`);
  if (n.partial) gaps.push(`${n.partial} partial`);
  if (n.unchecked) gaps.push(`${n.unchecked} not checked`);
  if (hidden) gaps.push(`${hidden} not shown, verdict unknown`);
  return { accepted: n.accepted, total, exact: hidden === 0, gaps };
}

/** "2 of 5 criteria accepted", or with reported criteria left out: "At least 2 of 20 criteria accepted". */
export function acceptedLine(g: GoalView): string {
  const a = acceptance(g);
  return `${a.exact ? "" : "At least "}${a.accepted} of ${a.total} ${a.total === 1 ? "criterion" : "criteria"} accepted`;
}

/** What is left, in a line: "Left: 1 missing · 1 rejected"; "Nothing left" once every criterion is accepted. */
export function gapsLine(g: GoalView): string {
  const a = acceptance(g);
  if (a.total === 0) return "No criteria recorded";
  return a.gaps.length ? `Left: ${a.gaps.join(" · ")}` : "Nothing left: every criterion is accepted";
}

export const actorLabel: Record<NextActor, string> = { lead: "Lead", advisor: "Advisor", person: "A person", worker: "A worker" };
const actors = Object.keys(actorLabel) as NextActor[];

/** Who acts next on the goal. A value the board does not know counts as not recorded, never as a guess. */
export function nextActor(g: GoalView): { actor: NextActor | null; who: string } {
  const actor = g.status === "done" ? null : actors.find((a) => a === g.next_actor) ?? null;
  return { actor, who: actor ? actorLabel[actor] : "not recorded" };
}
