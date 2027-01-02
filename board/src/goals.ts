// The goals board (views/goals.tsx): what the hub's private read answers (src/hub/goal-board.ts, GOALS_PATH), and how
// the page puts it. No React here, so the hub's tests read it.

export const GOALS_PATH = "/private/v1/goals";

export type GoalStatus = "active" | "blocked" | "paused" | "done";
/** One criterion's evidence: whether it holds, and the task and attempt it rests on (null when missing). No reasons, reports or digests. */
export type EvidenceState = "missing" | "valid" | "stale";
export type CriterionEvidence = { state: EvidenceState; task: number | null; attempt: number | null };
export type GoalView = {
  key: string; repo: string; title: string; criteria: string[]; criteria_more: number; priority: number;
  evidence: CriterionEvidence[]; evidence_count: Record<EvidenceState, number>; done_stale: boolean;
  status: GoalStatus; next: string; blocker: string;
  tasks: number[]; tasks_more: number; budget: number; used: number; full: boolean;
  updated_at: number; progress_at: number | null; revision: number;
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
  return { kind: "ready", id, answer };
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
