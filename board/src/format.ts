// Small formatters for the board.

export function ago(ts: number | null | undefined, now = Date.now()): string {
  if (!ts) return "";
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 36) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d < 60) return `${d} d ago`;
  return new Date(ts).toISOString().slice(0, 10);
}

export function span(from: number, to: number): string {
  const m = Math.max(0, Math.round((to - from) / 60000));
  if (m < 1) return "under a minute";
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h} h ${m % 60} min` : `${Math.round(h / 24)} d`;
}

/** How long something goes on, in a narrow place: now, 12 min, 3 h 5 min. */
export const since = (ts: number): string => { const t = span(ts, Date.now()); return t === "under a minute" ? "now" : t; };

export function tokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1e6) return `${(n / 1000).toFixed(n < 1e4 ? 1 : 0)}k`;
  return `${(n / 1e6).toFixed(n < 1e7 ? 2 : 1)}M`;
}

export const cost = (usd: number) => (usd >= 100 ? `$${usd.toFixed(0)}` : usd >= 0.01 || usd === 0 ? `$${usd.toFixed(2)}` : "<$0.01");
export const count = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;
/** Who a message is from, as the board shows it. A token's message says which kind of token it was
 *  (scope): "lead" shows its GitHub avatar when it recorded a login, "operator" is labelled as one.
 *  Hub notes ({name: "hub"}, no scope) and messages from before scopes were recorded show "lead (name)"
 *  with the K mark, as they always did. The login is only ever an avatar, never an address. */
export type SpeakerView =
  | { kind: "agent"; login?: string; task?: number }
  | { kind: "person"; login: string }
  | { kind: "hub" }
  | { kind: "lead"; name?: string; github?: string }
  | { kind: "operator"; name?: string }
  | { kind: "advisor"; name?: string };
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
export function speakerOf(from: { kind: string; login?: string; task?: number; name?: string; scope?: string; github?: string }): SpeakerView {
  if (from.kind === "agent") return { kind: "agent", ...(from.login ? { login: from.login } : {}), ...(from.task ? { task: from.task } : {}) };
  if (from.kind === "person") return { kind: "person", login: from.login ?? "?" };
  const name = from.name ? { name: from.name } : {};
  if (from.kind === "advisor") return { kind: "advisor", ...name };
  // A rule's notes (before 1.11.9 sent as the lead's: no token has a space in its name) and the hub's own sent as an
  // operator's (autofill, the pipeline): the hub's. A lead token named hub stays the lead.
  if (from.name?.startsWith("rule ") || (from.name === "hub" && from.scope === "operator")) return { kind: "hub" };
  if (from.scope === "operator") return { kind: "operator", ...name };
  if (from.scope === "lead") return { kind: "lead", ...name, ...(typeof from.github === "string" && GITHUB_LOGIN.test(from.github) ? { github: from.github } : {}) };
  if (from.name === "hub") return { kind: "hub" };
  return { kind: "lead", ...name };
}
export const avatar = (login: string) => `https://avatars.githubusercontent.com/${encodeURIComponent(login)}?s=64`;
// What GitHub calls the projects it does not know by the name the hub keeps them by (the snapshot's projects).
let called = new Map<string, string>();
export const callProjects = (projects: readonly { repo: string; name?: string }[]) => {
  called = new Map(projects.flatMap((p) => (p.name ? [[p.repo.toLowerCase(), p.name] as const] : [])));
};
export const githubRepo = (repo: string) => `https://github.com/${called.get(repo.toLowerCase()) ?? repo}`;
export const githubItem = (repo: string, kind: "pr" | "issue", n: number) => `${githubRepo(repo)}/${kind === "pr" ? "pull" : "issues"}/${n}`;
/** A room as people read its name: the lobby, a task's thread, an issue's or pull request's room (owner/repo#N), a project. */
/** Where the operators, the lead and whoever fills the role of advisor talk. */
export const CONTROL_ROOM = "#control";
export const roomTitle = (room: string) => {
  if (room === "#lobby") return "Lobby";
  if (room === CONTROL_ROOM) return "Control room";
  if (/^#task\/\d+$/.test(room)) return `Task ${room.slice(6)} thread`;
  // An item's room is named by its repository and number, a project's room by its repository: the owner
  // is the same for nearly every room and would push the number out of a narrow list.
  const item = /^#[^/]+\/([^/]+)\/(\d+)$/.exec(room);
  if (item) return `${item[1]}#${item[2]}`;
  const project = /^#[^/]+\/([^/]+)$/.exec(room);
  return project ? project[1]! : room.slice(1);
};
/** A task's item as its number is written, or nothing for work on the project as a whole (number 0: an audit). */
export const num = (n: number) => (n ? `#${n}` : "");
/** A room's full name, for a tooltip: OWNER/REPO#N and the item's title when known. */
export const roomFull = (room: string, item?: { repo: string; number: number; title?: string | null } | null) =>
  item ? `${item.repo}#${item.number}${item.title ? ` · ${item.title}` : ""}` : room.slice(1);

/** The model that did most of the work: the one with the most tokens. */
export function mainModel(m: Record<string, number> | null | undefined): string | null {
  let best: string | null = null;
  for (const [k, n] of Object.entries(m ?? {})) if (best === null || n > m![best]!) best = k;
  return best;
}
/** Every model with its share of the tokens, most used first: "claude-opus-5-5 92% · claude-haiku-5-5 8%". */
export function modelShares(m: Record<string, number> | null | undefined): string {
  const all = Object.entries(m ?? {}).sort((a, b) => b[1] - a[1]);
  const total = all.reduce((s, [, n]) => s + n, 0);
  return all.map(([k, n]) => (all.length > 1 && total ? `${k} ${Math.round((n / total) * 100)}%` : k)).join(" · ");
}

export function plannedStatus(p: { state: string; detail: string | null; waits_for: string[] }): string {
  if (p.state === "refused") {
    const reason = p.detail?.trim();
    return reason ? `Refused when due: ${reason}` : "Refused when due. Operators and the lead can see why.";
  }
  return p.waits_for.length ? `Waits for ${p.waits_for.map(r => r.replace(/^item:/, "")).join(", ")}` : "Ready: the hub gives it now";
}

/** A project's pull requests section title. Counts only from an answer that stands: after a failed read the query keeps its last
 * data, and a count beside the error would be an old one. */
export function prsTitle(prs: { ready_to_merge: boolean }[] | null | undefined, error: string): string {
  if (error || !prs) return "Pull requests";
  const ready = prs.filter((p) => p.ready_to_merge).length;
  return `Pull requests · ${prs.length}${ready ? `, ${ready} ready` : ""}`;
}
