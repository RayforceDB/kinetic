import { useEffect, useState, useSyncExternalStore } from "react";
import type { Acted, Card, Choice, Column, Counts, Delivery, HubEvent, LeadStatus, LeadTurn, Message, RoomInfo, RoomItem, Session, Snapshot, Viewer, Waiting, WorkQuery } from "./types";
import { CONTROL_ROOM, callProjects, speakerOf } from "./format";

// The board's one connection to its hub: the bus on this origin. The first
// paint comes from `snapshot`; after that every change arrives as an event, so
// the board shows the current state without polling. A signed-in board proves
// its session with the CSRF token from /auth/session; its cookie came with the
// WebSocket upgrade. On a dropped connection it reconnects and replays what it
// missed with `since`.

export type State = {
  status: "connecting" | "live" | "offline";
  ready: boolean;
  session: Session;
  viewer: Viewer;
  agents: { agents: number; nodes: number };
  today: { since: number; done: number; input_tokens: number; output_tokens: number; cost_usd: number };
  /** The task cards the views asked for (useCards), kept current by events: never all of them. */
  work: Map<number, Card>;
  /** Tasks by state, the hub's and each project's (the snapshot's counts, asked again as tasks move). */
  counts: Counts;
  /** Bumped by each snapshot: the views ask for their cards again. */
  generation: number;
  /** The snapshot the board shows: its seq and the hub's clock then (this computer's, from an older hub). */
  painted: { seq: number; at: number };
  /** Bumped by the change that brings what a project the viewer was not known to maintain opens to them: GitHub's
   * late yes. What was there before the first paint comes with it, not as news (notify.ts). */
  granted: number;
  projects: string[];
  /** Projects an operator paused (lowercase): Kinetic takes in no work there until it is on again. */
  paused: Set<string>;
  rooms: Map<string, RoomInfo>;
  /** "Needs you": what waits on this viewer (approvals, questions, mentions). */
  waiting: Waiting[];
  pulse: Map<string, number>; // room -> when its latest message arrived live
  /** Whether the lead (the coordinating agent) is connected and listening to rooms. */
  lead: boolean;
  /** Who the lead is: its token's name, and its GitHub login for the avatar when it has one. */
  leadWho: { name?: string; github?: string };
  /** The lead's last tool call (lead.activity): when, and which tool. */
  leadActivity: Acted | null;
  /** What the lead's turn deals with (lead.turn); null: its kit never said. */
  leadTurn: LeadTurn | null;
  /** The advisor's last tool call (advisor.activity). */
  advisorActivity: Acted | null;
  /** Who writes in a room now (room.typing): room -> login -> when they last said so. */
  typing: Map<string, Map<string, number>>;
  /** Whether the lead's model answers now (lead.status), as its kit tells; null when it never said. */
  leadStatus: LeadStatus | null;
  error: string | null;
};

const empty = (): State => ({
  status: "connecting",
  ready: false,
  session: { signIn: false, user: null },
  viewer: { kind: "anonymous", operator: false, maintains: [] },
  agents: { agents: 0, nodes: 0 },
  today: { since: 0, done: 0, input_tokens: 0, output_tokens: 0, cost_usd: 0 },
  work: new Map(),
  counts: { todo: 0, doing: 0, waiting: 0, done: 0, working: [], by_repo: {} },
  generation: 0,
  painted: { seq: 0, at: 0 },
  granted: 0,
  projects: [],
  paused: new Set(),
  rooms: new Map(),
  waiting: [],
  pulse: new Map(),
  lead: false,
  leadWho: {},
  leadActivity: null,
  leadTurn: null,
  advisorActivity: null,
  typing: new Map(),
  leadStatus: null,
  error: null,
});

/** An issue's or pull request's room, #owner/repo/N: what it is about (its title comes with the snapshot). */
export function itemOfRoom(room: string): RoomItem | null {
  const m = /^#([a-z0-9-]{1,39}\/[a-z0-9._-]{1,100})\/(\d{1,15})$/.exec(room);
  return m ? { repo: m[1]!, number: Number(m[2]), kind: "issue", title: "" } : null;
}
/** The project a room belongs to: its item's, its task's, or a project room's own. */
export function repoOfRoom(r: Pick<RoomInfo, "room" | "task" | "item">, work: Map<number, Card> = state.work): string | null {
  if (r.item) return r.item.repo;
  if (r.task !== null) return work.get(r.task)?.repo ?? null;
  return /^#[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(r.room) ? r.room.slice(1) : null;
}
/** How a message addresses the viewer, if it does: their login, @operators for an operator, @maintainers for a
 * maintainer of the room's project, or an approval request they decide. */
export function addressing(m: Message, repo: string | null, s: State = state): Waiting["to"] | "decide" | null {
  const me = s.viewer.login?.toLowerCase();
  if (!me || (m.from.kind === "person" && m.from.login?.toLowerCase() === me)) return null;
  const maintains = !!repo && s.viewer.maintains.some((x) => x.toLowerCase() === repo.toLowerCase());
  if (m.kind === "approval.request") return s.viewer.operator || maintains ? "decide" : null;
  // An agent's or the lead's note that mentions someone is information, not a request: only a question
  // (or a message with options to pick) from them addresses a person. A person's mention always does.
  if (m.from.kind !== "person" && m.kind !== "question" && !m.options?.length) return null;
  const mentions = m.mentions.map((x) => x.toLowerCase());
  if (mentions.includes(me)) return "you";
  if (s.viewer.operator && mentions.includes("operators")) return "operators";
  if ((maintains || s.viewer.operator) && mentions.includes("maintainers")) return "maintainers";
  return null;
}

export const columnOf = (state: string): Column =>
  state === "open" ? "todo" : state === "assigned" ? "doing" : state === "waiting" ? "waiting" : state === "done" ? "done" : "closed";

let state = empty();
const watchers = new Set<() => void>();
const listeners = new Set<(e: HubEvent) => void>();
let ws: WebSocket | null = null;
let ids = 0;
let seq = 0;
let backoff = 500;
let loadedFor: string | null = null; // whose session the last snapshot was loaded with
let sessionRefused = false; // the hub refused this page's session: carry on signed out
const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

function set(next: Partial<State>) {
  state = { ...state, ...next };
  for (const w of watchers) w();
  draw();
}

// What is on the screen follows the state a few times a second, however many events a busy hub sends: each event drew the
// whole page anew, and a phone did little else. The first change after a quiet moment is drawn at once.
const drawMs = 250;
const views = new Set<() => void>();
let drawing: ReturnType<typeof setTimeout> | null = null;
let drawn = 0;
function draw() {
  if (!views.size) return;
  drawing ??= setTimeout(() => {
    drawing = null;
    drawn = Date.now();
    for (const v of [...views]) v();
  }, Math.min(drawMs, Math.max(0, drawn + drawMs - Date.now())));
}
/** Called after changes, at most every drawMs: what React draws by. */
export function watchViews(fn: () => void) {
  views.add(fn);
  return () => { views.delete(fn); };
}

export function useHub(): State {
  return useSyncExternalStore(watchViews, () => state);
}
/** One thing of the state: the component is drawn again only when that changed. pick gives what the state holds, or a plain value. */
export function usePick<T>(pick: (s: State) => T): T {
  return useSyncExternalStore(watchViews, () => pick(state));
}

/** The board's state now, and a call after each change (notify.ts: outside React). */
export const currentState = (): State => state;
export function watchState(fn: () => void) {
  watchers.add(fn);
  return () => watchers.delete(fn);
}

/** Hear every event the hub sends this board (views use it for their own detail). */
export function onEvent(fn: (e: HubEvent) => void) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

const staleness = new Set<(ids: number[]) => void>();
/** The hub's word that watched reads may have another answer (watch). */
export function onStale(fn: (ids: number[]) => void) {
  staleness.add(fn);
  return () => { staleness.delete(fn); };
}

export class HubError extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
  }
}

const aliveMs = 5000; // how long a connection may take to answer before it is taken for lost
let heard = 0; // when the hub last said anything
let retry: ReturnType<typeof setTimeout> | null = null;
let lost: (() => void) | null = null; // ends the connection of now, as its close would
/** Whether the board is connected; and how many answers it waits for. */
export const connected = () => state.status === "live";
export const pendingCalls = () => pending.size;
/** Is anybody there? After a sleep or a change of network a dead connection looks open for minutes. now: somebody came back to the page, so a wait for the next try ends. */
export function probe(now = false, ms = aliveMs) {
  if (retry && !now) return;
  if (retry) { clearTimeout(retry); retry = null; backoff = 500; void open(); return; }
  const socket = ws, asked = Date.now();
  if (!socket) return;
  // Any answer will do: a hub that knows no ping refuses it, and is there.
  if (socket.readyState === WebSocket.OPEN) call("ping").catch(() => {});
  setTimeout(() => { if (ws === socket && heard < asked) lost?.(); }, ms);
}

export function call<T = any>(method: string, params: unknown = {}): Promise<T> {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return reject(new HubError(0, "Not connected to the hub"));
    const id = ++ids;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  });
}

/** Waits for the connection, or gives up after a while. */
let signed: { socket: WebSocket; at: number } | null = null; // the connection that knows who the viewer is, and since when
/** Since when the hub answers this connection as the viewer's; 0: not yet. */
export const signedAt = () => (signed && signed.socket === ws ? signed.at : 0);
export async function whenLive() {
  // At once when the snapshot came: not on the next poll, which kept a view a quarter second behind it.
  // Nor before the connection says whose it is: an answer until then is for somebody signed out.
  const live = () => state.ready && signedAt() > 0 && ws?.readyState === WebSocket.OPEN;
  if (!live()) await new Promise<void>((resolve) => {
    const done = () => { if (!live()) return; watchers.delete(done); clearTimeout(t); resolve(); };
    const t = setTimeout(() => { watchers.delete(done); resolve(); }, 10_000);
    watchers.add(done);
  });
}

/** Waits for the connection (or gives up after a while), then calls. */
export async function callWhenLive<T = any>(method: string, params: unknown = {}): Promise<T> {
  await whenLive();
  return call<T>(method, params);
}

/**
 * The task cards a view shows: asked for (work.list) when the board is live and again after each
 * snapshot, and merged into the cards the board keeps current. Returns whether they came.
 */
export function useCards(q: WorkQuery | null): boolean {
  const { generation, status } = useHub();
  const key = q === null ? null : JSON.stringify(q);
  const [got, setGot] = useState<string | null>(null);
  useEffect(() => {
    if (key === null) return;
    let off = false;
    callWhenLive<{ work: Card[] }>("work.list", JSON.parse(key)).then((r) => {
      if (off) return;
      const next = new Map(state.work);
      for (const c of r.work) next.set(c.id, c);
      set({ work: next });
      setGot(key);
    }).catch(() => { if (!off) setGot(key); });
    return () => { off = true; };
  }, [key, generation, status === "live"]);
  return key === null || got === key;
}

/** The cards of the board's week: live, or ended in the last seven days (what work.list {live, recent} gives). */
export const weekCards = (work: Map<number, Card>) => {
  const since = Date.now() - 7 * 24 * 3600_000;
  return [...work.values()].filter((c) => c.state === "open" || c.state === "assigned" || c.state === "waiting" || (c.ended_at ?? 0) > since);
};

// The counts follow the tasks: asked again a second after tasks moved, once for a burst.
let countsTimer: ReturnType<typeof setTimeout> | null = null;
function recount() {
  if (countsTimer) return;
  countsTimer = setTimeout(() => {
    countsTimer = null;
    call<Counts>("work.counts").then((c) => set({ counts: c })).catch(() => {});
  }, 1000);
}

function apply(e: HubEvent) {
  seq = Math.max(seq, e.seq);
  if (/^task\.(opened|started|released|waiting|resumed|done|abandoned|cancelled|superseded|reopened)$/.test(e.type)) recount();
  const work = state.work;
  const changed: Partial<State> = {};
  const id = Number(e.subject);
  const card = work.get(id);
  const put = (c: Card) => {
    const next = new Map(work);
    next.set(c.id, { ...c, column: columnOf(c.state) });
    changed.work = next;
  };
  switch (e.type) {
    case "task.opened":
      if (!card)
        put({
          id, parent: e.data.parent ? Number(e.data.parent) : null, repo: e.data.repo, kind: e.data.kind, number: e.data.number, role: e.data.role,
          title: e.data.title, state: "open", column: "todo", priority: 0, attempts: 0, created_at: e.ts, ended_at: null, comment_url: null, pull_url: null, outcome: null,
          live: null, contributors: [], agents: [], handoffs: 0, usage: { input_tokens: 0, output_tokens: 0, cost_usd: 0 },
        });
      break;
    case "task.started":
      if (card)
        put({ ...card, state: "assigned", attempts: e.data.attempt, live: { login: e.data.login ?? null, agent: null, since: e.ts, attempt: e.data.attempt, input_tokens: 0, output_tokens: 0, cost_usd: 0 } });
      break;
    case "task.released":
      if (card && e.data.reason !== "cancelled") put({ ...card, state: "open", live: null, handoffs: card.handoffs + 1 });
      break;
    case "task.waiting":
      if (card) put({ ...card, state: "waiting" });
      break;
    case "task.resumed":
      if (card && card.state === "waiting") put({ ...card, state: "assigned" });
      break;
    case "task.done":
      if (card) {
        put({ ...card, state: "done", ended_at: e.ts, live: null, contributors: e.data.contributors ?? card.contributors });
        changed.today = { ...state.today, done: state.today.done + 1 };
      }
      break;
    case "task.published":
      // A correction (a commit pushed to the pull request the task was on) is neither the task's pull request nor its comment.
      if (card && (e.data.kind === "pull_request" || e.data.kind === "comment")) put({ ...card, ...(e.data.kind === "pull_request" ? { pull_url: e.data.url } : { comment_url: e.data.url }) });
      break;
    case "task.abandoned":
    case "task.cancelled":
    case "task.superseded":
      if (card) put({ ...card, state: e.type.slice(5), ended_at: e.ts, live: null });
      break;
    case "task.stale":
      if (card) put({ ...card, stale_at: e.ts });
      break;
    case "task.reopened":
      if (card) put({ ...card, state: "open", ended_at: null });
      break;
    case "task.prioritized":
      if (card) put({ ...card, priority: e.data.priority });
      break;
    case "task.usage":
      if (card) {
        // Usage is cumulative per attempt: add what changed since the hub last said.
        const live = card.live && card.live.attempt === e.data.attempt ? card.live : null;
        const before = live ?? { input_tokens: 0, output_tokens: 0, cost_usd: 0 };
        const d = {
          input_tokens: Math.max(0, e.data.input_tokens - before.input_tokens),
          output_tokens: Math.max(0, e.data.output_tokens - before.output_tokens),
          cost_usd: Math.max(0, (e.data.cost_usd ?? 0) - before.cost_usd),
        };
        put({
          ...card,
          agents: e.data.agent && !card.agents.includes(e.data.agent) ? [...card.agents, e.data.agent] : card.agents,
          live: live ? { ...live, agent: e.data.agent ?? live.agent, ...(e.data.models ? { models: e.data.models, model: e.data.model ?? live.model } : {}), input_tokens: e.data.input_tokens, output_tokens: e.data.output_tokens, cost_usd: e.data.cost_usd ?? 0 } : card.live,
          usage: { input_tokens: card.usage.input_tokens + d.input_tokens, output_tokens: card.usage.output_tokens + d.output_tokens, cost_usd: card.usage.cost_usd + d.cost_usd },
        });
        const t = state.today;
        changed.today = { ...t, input_tokens: t.input_tokens + d.input_tokens, output_tokens: t.output_tokens + d.output_tokens, cost_usd: t.cost_usd + d.cost_usd };
      }
      break;
    case "hub.capacity":
      changed.agents = { agents: e.data.agents, nodes: e.data.nodes };
      break;
    case "project.added":
      if (!state.projects.includes(e.subject)) changed.projects = [...state.projects, e.subject].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
      break;
    case "project.removed":
      changed.projects = state.projects.filter((p) => p !== e.subject);
      break;
    case "project.paused":
    case "project.resumed": {
      const paused = new Set(state.paused);
      if (e.type === "project.paused") paused.add(e.subject.toLowerCase());
      else paused.delete(e.subject.toLowerCase());
      changed.paused = paused;
      break;
    }
    case "room.created":
      if (!state.rooms.has(e.subject)) {
        const rooms = new Map(state.rooms);
        const t = /^#task\/(\d+)$/.exec(e.subject);
        rooms.set(e.subject, { room: e.subject, public: !!e.data.public, task: t ? Number(t[1]) : null, item: itemOfRoom(e.subject), settled: false, messages: 0, last_ts: null, recent: [] });
        changed.rooms = rooms;
      }
      break;
    // A task's or an item's room settled (its work is over) or woke up again.
    case "room.settled":
    case "room.active": {
      const r = state.rooms.get(e.subject);
      if (r) {
        const rooms = new Map(state.rooms);
        rooms.set(e.subject, { ...r, settled: e.type === "room.settled" });
        changed.rooms = rooms;
      }
      break;
    }
    case "room.message": {
      const m = toMessage(e);
      const rooms = new Map(state.rooms);
      const t = /^#task\/(\d+)$/.exec(e.subject);
      const r = rooms.get(e.subject) ?? { room: e.subject, public: false, task: t ? Number(t[1]) : null, item: itemOfRoom(e.subject), messages: 0, last_ts: null, recent: [] };
      const mine = !!state.viewer.login && m.from.kind === "person" && m.from.login?.toLowerCase() === state.viewer.login.toLowerCase();
      // Unread counts what addresses the viewer; anything else by others is only new.
      const repo = repoOfRoom(r);
      const to = addressing(m, repo);
      // A person's own conversation with the lead: whatever comes there is for them (unread; not "Needs you").
      const own = !!state.viewer.login && e.subject === `#lead/${state.viewer.login.toLowerCase()}`;
      // In the control room the lead's or the advisor's word to them is news too, though it asks nothing (board.ts, news).
      const told = !mine && e.subject === CONTROL_ROOM && !!state.viewer.login && m.mentions.some((x) => x.toLowerCase() === state.viewer.login!.toLowerCase());
      const ahead = e.seq > (r.seen ?? 0);
      // The hub's record of what it did is nothing new to read.
      const note = m.kind === "note" && speakerOf(m.from).kind === "hub";
      // The lead's first, one it passed on, or about a hold: whether it waits on people now is the hub's to say (reconcile).
      const held = typeof e.data.lead_until === "number" || typeof e.data.passes === "number" || e.data.about === "hold";
      if (typeof e.data.lead_until === "number") { if (to) atDeadline(e.data.lead_until); }
      else if (held) reconcile(!!to || !!r.unread);
      // The hub's note where a question waits: perhaps that the hold it is about was released or given again.
      else if (m.kind === "note" && m.from.name === "hub" && state.waiting.some((w) => w.room === m.room && w.kind === "question")) reconcile(false);
      // What the viewer wrote moves seen only as the hub says (room.seen): not as far as the last of several, the one it adds
      // under a question the lead passed on, and a later seen here would refuse the hub's counts from then on (newer).
      const read = mine ? { unread: 0, new: false } : ahead && (own || !note) ? { unread: (r.unread ?? 0) + (own || told || (to && !held) ? 1 : 0), new: true } : {};
      rooms.set(e.subject, { ...r, ...read, messages: r.messages + 1, last: e.seq, last_ts: e.ts, recent: note ? r.recent : [...r.recent, m].slice(-3) });
      if (mine && state.viewer.kind === "anonymous") remember(e.subject, e.seq, r.messages + 1);
      const pulse = new Map(state.pulse);
      pulse.set(e.subject, Date.now());
      // "Needs you": an answer or a decision takes its entry off; what the viewer writes in a room takes care of the mentions there.
      let waiting = state.waiting;
      // The lead's word under a question, not given as its answer, and one by somebody who does not decide it, leave it open (the hub's list says the same).
      if (m.reply_to !== undefined && !e.data.undecided && !(e.data.from?.scope === "lead" && m.kind !== "answer" && m.kind !== "approval.reply")) {
        gone.add(m.reply_to);
        waiting = waiting.filter((w) => w.request !== m.reply_to);
      }
      if (mine) waiting = waiting.filter((w) => !(w.kind === "mention" && w.room === m.room && w.request < m.seq));
      for (const w of state.waiting) if (!waiting.includes(w)) gone.add(w.request);
      const taskId = m.task ?? (m.from.kind === "agent" ? m.from.task ?? null : r.task);
      const task = taskId !== null && taskId !== undefined ? state.work.get(taskId) : undefined;
      const where = { room: m.room, task: taskId ?? null, repo: task?.repo ?? r.item?.repo, number: task?.number ?? r.item?.number };
      if (m.kind === "approval.request" && to)
        waiting = [...waiting, { kind: "approval", request: m.seq, ts: m.ts, ...where, from: m.from, text: m.text }];
      else if (!held && (m.kind === "question" || m.kind === "message" || m.kind === "note") && to && to !== "decide")
        waiting = [...waiting, { kind: m.kind === "question" ? "question" : "mention", request: m.seq, ts: m.ts, ...where, from: m.from, text: m.text, ...(m.options ? { options: m.options, ...(m.derived ? { derived: true as const } : {}) } : {}), to }];
      Object.assign(changed, { rooms, pulse, waiting });
      break;
    }
  }
  if (Object.keys(changed).length) set(changed);
  for (const l of listeners) l(e);
}

/** A room.message event as a message. */
export function toMessage(e: HubEvent): Message {
  return { seq: e.seq, ts: e.ts, room: e.subject, from: e.data.from, kind: e.data.kind ?? "message", text: e.data.text, mentions: e.data.mentions ?? [],
    ...(typeof e.data.passes === "number" ? { passes: e.data.passes } : {}),
    ...(typeof e.data.copy_of === "number" ? { copy_of: e.data.copy_of } : {}),
    ...(e.data.undecided === true ? { undecided: true } : {}),
    ...(e.data.reply_to !== undefined ? { reply_to: e.data.reply_to } : {}), ...(e.data.decision ? { decision: e.data.decision } : {}), ...(e.data.for === "brain" || e.data.for === "lead" ? { for: "lead" as const } : {}),
    ...(typeof e.data.task === "number" ? { task: e.data.task } : {}), ...choicesOf(e.data.options, e.data.derived === true),
    ...(typeof e.data.choice === "string" ? { choice: e.data.choice } : {}) };
}

/** A message's options as the board shows them: objects, also from older messages (labels alone). */
export function choicesOf(v: unknown, derived = false): { options?: Choice[]; derived?: true } {
  if (!Array.isArray(v)) return {};
  const options = v.flatMap((o): Choice[] => typeof o === "string" ? [{ label: o }]
    : o && typeof o === "object" && typeof o.label === "string" ? [{ label: o.label, ...(typeof o.detail === "string" && o.detail ? { detail: o.detail } : {}), ...(o.recommended === true ? { recommended: true } : {}) }] : []);
  return options.length ? { options, ...(derived ? { derived: true as const } : {}) } : {};
}

// What waits on people can change with no event: a question the lead left unanswered is theirs when its time
// is over, one about a hold is off their lists while its item is closed. Then the board asks the hub, once for
// all that happens within a second and one answer at a time, and takes both numbers in one change.
const soonMs = 1000;
let soon: ReturnType<typeof setTimeout> | null = null;
let asking = false;
let roomsToo = false; // the rooms are wanted whatever the list says
let retries = 0;
const gone = new Set<number>(); // entries taken off since the list was asked for: an answer on its way may still hold them
let roomsAsked = 0; // rooms.list calls and snapshots, in the order asked
let roomsTaken = 0; // the newest of them the board shows
// The projects of a late yes the board knows of and has not shown the rooms of yet (the connection ended between needs.list
// and rooms.list, or the hub's next answer was again not GitHub's word): the change that shows them still brings it
// (granted), by ask() or by a snapshot (load), for the same person. A project is settled once an answer has GitHub's word on it.
let owed: { login: string; repos: Set<string> } | null = null;
let lastLogin: string | null = null; // the last person the board was for: a connection without a session may come between two of theirs
const owes = (login?: string) => !!owed && owed.login === login && owed.repos.size > 0;
/** Takes from owed the projects these answers of the hub know GitHub's word on (not unconfirmed in any of them). */
function settle(...viewers: (Viewer | undefined)[]) {
  if (!owed) return;
  const unsure = new Set(viewers.flatMap((v) => v?.unconfirmed ?? []).map((r) => r.toLowerCase()));
  for (const r of owed.repos) if (!unsure.has(r)) owed.repos.delete(r);
  if (!owed.repos.size) owed = null;
}

/** Asks the hub soon what waits on the viewer. Without rooms, their unread counts (a heavy answer) only if the list changed. */
function reconcile(rooms = true) {
  roomsToo ||= rooms;
  soon ??= setTimeout(() => { soon = null; void ask(); }, soonMs);
}

let skew = 0; // the hub's clock less this computer's, as its hello said

/** Asks when the lead's time is over, by the hub's clock: this computer's may be off. */
function atDeadline(until: number) {
  setTimeout(reconcile, Math.max(0, until - Date.now() - skew));
}

/** The same for the questions still the lead's among a room's last messages, as the hub gives them, after a seq. */
function deadlines(r: RoomInfo, after = 0) {
  for (const m of r.recent) if (m.seq > after && m.lead_until && m.lead_until > Date.now() + skew && addressing(m, repoOfRoom(r))) atDeadline(m.lead_until);
}

/**
 * The hub's word on who the viewer is. A project GitHub has not answered about stays as the board had it for the same
 * person: only a yes or a no changes it. This is what the board counts and offers; what it may see the hub decides.
 */
function confirmed(v: Viewer): Viewer {
  const had = state.viewer.kind === v.kind && state.viewer.login === v.login ? state.viewer.maintains : [];
  const kept = had.filter((r) => v.unconfirmed?.includes(r) && !v.maintains.includes(r));
  return kept.length ? { ...v, maintains: [...v.maintains, ...kept] } : v;
}

/** Whether a room is one the viewer reads only as GitHub allows it, and GitHub has not answered about its project (unsure;
 * one of no project known: about any): the hub leaves it out then, which is no refusal. Null: not such a room. */
function unanswered([room, r]: [string, RoomInfo], ...viewers: Viewer[]): boolean | null {
  if (r.public || !(itemOfRoom(room) || r.task !== null)) return null;
  const unsure = viewers.flatMap((v) => v.unconfirmed ?? []).map((x) => x.toLowerCase()), repo = repoOfRoom(r)?.toLowerCase();
  return repo ? unsure.includes(repo) : unsure.length > 0;
}

const liveRooms = 40; // as many of the newest live rooms as a snapshot has (the hub's board.ts, roomList)

async function ask() {
  // Not signed in to the hub (yet, or any more): a reconnect asks again.
  if (state.status !== "live" || state.viewer.kind !== "person") return;
  if (asking) return reconcile(false);
  asking = true;
  const full = roomsToo, had = new Set(state.waiting.map((w) => w.request)), { generation } = state;
  roomsToo = false;
  gone.clear();
  try {
    // The hub waits for GitHub here as long as it takes, unlike for a snapshot. An older one does not say who the viewer is.
    const { needs, viewer } = await call<{ needs: Waiting[]; viewer?: Viewer }>("needs.list");
    const maintained = state.viewer.maintains;
    // At once, before the rooms: a message that comes before they do is counted by it.
    if (viewer) set({ viewer: confirmed(viewer) });
    const login = state.viewer.login, more = state.viewer.maintains.filter((r) => !maintained.includes(r));
    if (more.length && login) {
      if (owed?.login !== login) owed = { login, repos: new Set() };
      for (const r of more) owed.repos.add(r.toLowerCase());
    }
    const gained = owes(login);
    const lost = maintained.some((r) => !state.viewer.maintains.includes(r));
    const moved = needs.length !== had.size || needs.some((n) => !had.has(n.request));
    if (!full && !moved && !gained && !lost) return;
    const nth = ++roomsAsked, shown = new Set(state.rooms.keys());
    // The hub asks GitHub again here when its answer has expired meanwhile: what it cannot say then, it says (viewer).
    const { rooms, viewer: again } = await call<{ rooms: RoomInfo[]; viewer?: Viewer }>("rooms.list");
    // A snapshot came meanwhile: it is newer.
    if (generation !== state.generation) return;
    // GitHub's word changed between the two answers: what waits on the viewer is from before it. Both are asked for again.
    const { maintains } = state.viewer;
    if (viewer && again && (again.maintains.some((r) => !maintains.includes(r)) || maintains.some((r) => !again.maintains.includes(r) && !again.unconfirmed?.includes(r)))) return reconcile();
    const listed = new Set(needs.map((n) => n.request));
    // What came or went while the hub was answering stays so.
    const waiting = [...needs.filter((n) => !gone.has(n.request)), ...state.waiting.filter((w) => !had.has(w.request) && !listed.has(w.request))];
    const next = new Map(state.rooms);
    let passing = false; // a room moved on: this answer is not about what the board shows
    let live = 0;
    for (const r of rooms) {
      const mine = next.get(r.room);
      if (r.seen === undefined) continue; // answered as to somebody signed out
      // What came before the board knew them for a maintainer did not address them then: its deadlines are new, too.
      const after = gained ? 0 : mine?.last ?? 0;
      if ((r.last ?? 0) > after) deadlines(r, after);
      const top = !r.settled && live++ < liveRooms; // newest first
      if (!mine) { if (top || (r.unread && !r.settled)) next.set(r.room, r); }
      else if (newer(r, mine, nth)) next.set(r.room, r);
      else passing = true;
    }
    // A private item's or task's room the board showed when it asked and the hub no longer lists is one GitHub said no
    // about: it goes, with its count, as from a fresh snapshot. Not while GitHub has not answered about its project, by
    // either answer (one of no project known: about any), for then the hub leaves out what it cannot say yet; nor by an
    // older hub's word, which does not tell that. Other rooms (the viewer's own with the lead) do not depend on GitHub.
    if (viewer && again) {
      const listed = new Set(rooms.map((r) => r.room));
      for (const e of next) if (shown.has(e[0]) && !listed.has(e[0]) && unanswered(e, state.viewer, again) === false) next.delete(e[0]);
    }
    roomsTaken = Math.max(roomsTaken, nth);
    // A room kept as the board has it is not shown as of the yes: that is still owed, to the answer asked for next.
    if (gained && !passing) settle(viewer, again);
    set({ waiting, rooms: next, ...(gained ? { granted: state.granted + 1 } : {}) });
    if (!passing) retries = 0;
    else if (retries++ < 3) reconcile();
    else retries = 0;
  } catch { /* the next reconnect or the next few minutes ask again */ } finally { asking = false; }
}

/** Whether the hub's word on a room (the nth asked for) covers all the board has of it: every message, nothing read
 * here that the hub had not heard of (seen is the hub's word or markRead's, never a guess), no later answer taken.
 * Events come before an answer that counts them, so a later last message is one this board was not sent (a
 * maintainer's, while the hub asked GitHub again who they are). */
const newer = (r: RoomInfo, mine: RoomInfo, nth: number) => nth > roomsTaken && (r.last ?? 0) >= (mine.last ?? 0) && (r.seen ?? 0) >= (mine.seen ?? 0);

// And now and then, whatever was missed (a question that came before this board was opened).
setInterval(reconcile, 5 * 60_000);

/** Takes an entry off the viewer's "Needs you" (the hub keeps it so, for all their boards). */
export async function dismiss(seq: number, later = false) {
  await call("needs.dismiss", later ? { seq, later } : { seq });
  gone.add(seq);
  set({ waiting: state.waiting.filter((w) => w.request !== seq) });
}

// How far this board read each room. Signed in, the hub keeps it (room_read); signed out, this
// browser does: the seq of the last message seen and how many messages the room had then.
const READ_KEY = "kinetic.board.read";
type Local = Record<string, { seq: number; n: number }>;
function local(): Local | null {
  try { const v = localStorage.getItem(READ_KEY); return v === null ? null : (JSON.parse(v) ?? {}); } catch { return {}; }
}
function remember(room: string, seq: number, n: number) {
  const all = local() ?? {};
  all[room] = { seq: Math.max(seq, all[room]?.seq ?? 0), n: Math.max(n, all[room]?.n ?? 0) };
  try { localStorage.setItem(READ_KEY, JSON.stringify(all)); } catch { /* private mode */ }
}
function setRoom(room: string, patch: Partial<RoomInfo>) {
  const r = state.rooms.get(room);
  if (!r) return;
  const rooms = new Map(state.rooms);
  rooms.set(room, { ...r, ...patch });
  set({ rooms });
}
const unsaid = new Map<string, number>(); // what was read here with no connection: said on the next one
function sayRead(room: string, seq: number) {
  call("room.seen", { room, seq }).then(() => { if ((unsaid.get(room) ?? 0) <= seq) unsaid.delete(room); }, () => unsaid.set(room, Math.max(seq, unsaid.get(room) ?? 0)));
}
/** The viewer has seen a room up to seq (its view is open and visible). With newer messages than that, not yet: the view gets them first (followRoom). */
export function markRead(room: string, seq: number | null | undefined) {
  const r = state.rooms.get(room);
  if (!seq || !r || seq < (r.last ?? 0) || ((r.seen ?? 0) >= seq && !r.unread && !r.new)) return;
  setRoom(room, { seen: Math.max(seq, r.seen ?? 0), unread: 0, new: false });
  if (state.viewer.kind === "person") sayRead(room, seq);
  else remember(room, seq, r.messages);
}

/**
 * The hub's word that the viewer read a room up to seq, on this board or another. What came after that stays unread: as many
 * as the hub counts (unread, new, up to its message last), never more than the board has, for a reading adds nothing. Where the
 * hub does not say, or counted a message this board does not have, the board asks for the rooms.
 */
function seenTo(p: { room: string; seq: number; last?: number; unread?: number; new?: boolean }) {
  const r = state.rooms.get(p?.room);
  if (!r || p.seq < (r.seen ?? 0)) return;
  const told = typeof p.unread === "number", all = p.seq >= (r.last ?? 0);
  setRoom(r.room, { seen: p.seq, ...(all ? { unread: 0, new: false } : told ? { unread: Math.min(r.unread ?? 0, p.unread!), new: !!r.new && !!p.new } : {}) });
  if (told ? (p.last ?? 0) > Math.max(p.seq, r.last ?? 0) : !all && (r.unread || r.new)) reconcile();
}

/** A room as its view shows it. */
export type RoomThread = {
  messages: Message[] | null;
  deliveries: Delivery[];
  /** How far the viewer had read when the room opened: where "New messages" goes. It stays put while the room is open. */
  since: number | null;
  /** The messages hold everything the hub has up to here (null: not known yet): as far as may be said to be read. */
  whole: number | null;
  error: { code: number; message: string } | null;
};
export const noThread: RoomThread = { messages: null, deliveries: [], since: null, whole: null, error: null };

const threadMax = 300;
const threadEveryMs = 1000; // the least time between two reads of what a thread lacks
const threadRetriesMs = [5_000, 30_000, 120_000]; // after a failed one; then a newer message, another look or a reconnect

/** Whether the hub sends the viewer every message of a room. A maintainer gets an item's or a task's only while its answer
 * from GitHub about them is fresh, and nothing tells the board of one it was not sent, nor does the next one that comes. */
const sentAll = (room: string) => state.viewer.kind !== "person" || state.viewer.operator || !!state.rooms.get(room)?.public || !(itemOfRoom(room) || /^#task\//.test(room));

/**
 * Follows a room for its view, from what it has: reads the room, adds what comes, and while somebody looks
 * gets from the hub what it may lack, before that counts as read. One read at a time, none for a room whose
 * messages all come here.
 */
export function followRoom(room: string, had: RoomThread, show: (t: RoomThread) => void): { look: (visible: boolean) => void; stop: () => void } {
  let t: RoomThread = { ...had, whole: null }, looking = false, off = false, reading = false;
  let asked = 0, askedAt = 0, tries = 0; // the newest message a read was for, when, and how often it failed
  let timer: ReturnType<typeof setTimeout> | undefined;
  const put = (next: Partial<RoomThread>) => { t = { ...t, ...next }; show(t); };
  const read = () => {
    const after = t.whole;
    if (off || reading || (after !== null && !looking)) return;
    reading = true;
    askedAt = Date.now();
    callWhenLive<{ messages: Message[]; deliveries?: Delivery[]; seen?: number | null }>("room.read", { room, last: threadMax, ...(after === null ? {} : { since: after }) }).then((r) => {
      reading = false;
      if (off) return;
      const whole = r.messages.at(-1)?.seq ?? after ?? 0, shown = t.messages ?? [];
      // So many that some between may be left out: as on opening, the newest alone.
      const kept = after === null || r.messages.length >= threadMax ? [] : shown.filter((m) => m.seq <= after);
      const known = after === null ? [] : t.deliveries;
      put({
        messages: [...kept, ...r.messages, ...shown.filter((m) => m.seq > whole)], whole, error: null,
        deliveries: [...known, ...(r.deliveries ?? []).filter((d) => !known.some((k) => k.seq === d.seq && k.task === d.task && k.attempt === d.attempt && k.state === d.state))],
        since: t.since ?? (r.seen !== undefined ? r.seen ?? 0 : null),
      });
      check();
    }, (e: HubError) => {
      reading = false;
      if (off) return;
      // What the thread shows stays; it is not said to be read further.
      if (after === null) return put({ error: { code: e.code, message: e.message } });
      const wait = threadRetriesMs[tries++];
      if (wait !== undefined) timer = setTimeout(read, wait);
      check();
    });
  };
  const check = () => {
    if (off || reading || !looking || t.whole === null || state.status !== "live") return;
    const shown = t.messages?.at(-1)?.seq ?? 0, last = Math.max(shown, state.rooms.get(room)?.last ?? 0);
    if (last <= t.whole) return;
    if (shown === last && sentAll(room)) return put({ whole: last });
    if (last <= asked) return;
    asked = last;
    tries = 0;
    clearTimeout(timer);
    timer = setTimeout(read, Math.max(0, askedAt + threadEveryMs - Date.now()));
  };
  const stop = onEvent((e) => {
    if (e.subject !== room) return;
    if (e.type === "room.delivered") put({ deliveries: [...t.deliveries, e.data as Delivery] });
    if (e.type === "room.message" && !t.messages?.some((m) => m.seq === e.seq)) put({ messages: [...(t.messages ?? []), toMessage(e)] });
  });
  // After the event that changed the state reached the thread too.
  const unwatch = watchState(() => queueMicrotask(check));
  read();
  return {
    look(visible) {
      if (visible && !looking) asked = 0;
      looking = visible;
      check();
    },
    stop() { off = true; clearTimeout(timer); stop(); unwatch(); },
  };
}

async function session(): Promise<Session | null> {
  try {
    const r = await fetch("/auth/session", { credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(10_000) });
    if (r.ok) return (await r.json()) as Session;
  } catch {
    /* No response is not a change of identity. */
  }
  return null;
}

/** Rooms as a viewer sees them: signed out, read and new by this browser's own cursors. */
function asSeen(rooms: RoomInfo[], viewer: Viewer): RoomInfo[] {
  if (viewer.kind === "person") return rooms;
  // Signed out: this browser's own cursors. A first visit starts with everything read.
  const mine = local();
  if (mine === null) for (const r of rooms) remember(r.room, r.last ?? 0, r.messages);
  const now = local() ?? {};
  if (mine === null && !rooms.length) try { localStorage.setItem(READ_KEY, "{}"); } catch { /* ignore */ }
  // Nothing addresses a signed-out viewer: what is new is only new.
  return rooms.map((r) => { const c = now[r.room]; return { ...r, seen: c?.seq ?? 0, unread: 0, new: r.messages > (c?.n ?? 0) }; });
}

/** Every room the viewer may read, settled ones too (rooms.list), for the Rooms view: the snapshot has the live ones. */
export function useAllRooms(): boolean {
  const { generation, status } = useHub();
  const [got, setGot] = useState(-1);
  useEffect(() => {
    let off = false;
    let nth = 0;
    whenLive().then(() => { nth = ++roomsAsked; return call<{ rooms: RoomInfo[] }>("rooms.list"); }).then((r) => {
      if (off) return;
      const next = new Map(state.rooms);
      for (const x of asSeen(r.rooms, state.viewer)) {
        const mine = next.get(x.room);
        // Something this board was not sent: its count and its entry of "Needs you" come in one change, told once.
        if (state.viewer.kind === "person" && (mine ? (x.last ?? 0) > (mine.last ?? 0) : x.unread && !x.settled)) { reconcile(); continue; }
        // So do those of what it was sent and did not know to be for the viewer: a yes this answer knows of first.
        if (state.viewer.kind === "person" && mine && newer(x, mine, nth) && (x.unread ?? 0) > (mine.unread ?? 0)) { reconcile(); continue; }
        // What was read or came here meanwhile stays (reconcile).
        next.set(x.room, !mine || newer(x, mine, nth) ? x : (x.last ?? 0) === (mine.last ?? 0) ? { ...x, seen: mine.seen, unread: mine.unread, new: mine.new } : mine);
      }
      roomsTaken = Math.max(roomsTaken, nth);
      set({ rooms: next });
      setGot(generation);
    }).catch(() => { if (!off) setGot(generation); });
    return () => { off = true; };
  }, [generation, status === "live"]);
  return got === generation;
}

function load(s: Snapshot, asked: number) {
  const b = s.board;
  callProjects(b.projects);
  const rooms = asSeen(b.rooms, b.viewer);
  const viewer = confirmed(b.viewer);
  // A later snapshot of the same person that knows them for a maintainer of more: what that opens comes with it.
  // One after a connection without a session brings back all they had, too.
  const here = state.ready && state.viewer.login === viewer.login, same = !!viewer.login && lastLogin === viewer.login;
  const gained = same && (!here || viewer.maintains.some((r) => !state.viewer.maintains.includes(r)) || owes(viewer.login));
  // What it has GitHub's word on it shows; what it has not is still owed, to the next answer that has.
  if (same) settle(b.viewer); else if (viewer.login) owed = null;
  if (viewer.login) lastLogin = viewer.login;
  // Nor does a lookup that failed for this snapshot take a room the board showed them (ask).
  const kept = here && viewer.kind === "person" ? [...state.rooms].filter((e) => !b.rooms.some((r) => r.room === e[0]) && unanswered(e, b.viewer)) : [];
  set({
    ready: true,
    lead: !!s.lead?.online,
    leadWho: { ...(s.lead?.name ? { name: s.lead.name } : {}), ...(s.lead?.github ? { github: s.lead.github } : {}) },
    leadActivity: s.lead?.activity ?? null,
    leadTurn: s.lead?.turn ?? null,
    advisorActivity: s.advisor?.activity ?? null,
    leadStatus: s.lead?.status ?? null,
    viewer,
    agents: b.agents,
    today: b.today,
    // The cards are the views' to ask for again (useCards): a new snapshot may follow a gap in the events.
    work: new Map(),
    counts: b.counts,
    generation: state.generation + 1,
    painted: { seq: s.seq, at: b.now ?? asked },
    granted: state.granted + (gained ? 1 : 0),
    projects: b.projects.map((p) => p.repo),
    paused: new Set(b.projects.filter((p) => p.paused).map((p) => p.repo.toLowerCase())),
    rooms: new Map([...rooms.map((r): [string, RoomInfo] => [r.room, r]), ...kept]),
    waiting: b.waiting,
  });
  roomsTaken = ++roomsAsked;
  // Questions still the lead's, as far as the rooms' last messages show them.
  for (const r of b.rooms) deadlines(r);
}

const acted = (p: any): Acted => ({ at: p.at, tool: String(p.tool ?? ""), ...(typeof p.room === "string" ? { room: p.room } : {}) });

function reconnect() {
  set({ status: "offline" });
  retry = setTimeout(() => { retry = null; void open(); }, backoff);
  backoff = Math.min(backoff * 2, 15000);
}

async function open() {
  const fetched = await session();
  if (!fetched) return reconnect();
  const sess = sessionRefused ? { ...fetched, user: null } : fetched;
  set({ session: sess });
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(`${proto}//${location.host}/bus/v1`);
  ws = socket;
  socket.onmessage = async (msg) => {
    heard = Date.now();
    let m: any;
    try {
      m = JSON.parse(String(msg.data));
    } catch {
      return;
    }
    if (m.id !== undefined && !m.method) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) p?.reject(new HubError(m.error.code, m.error.message));
      else p?.resolve(m.result);
      return;
    }
    if (m.method === "event") return apply(m.params as HubEvent);
    // Not in the log: a project's issues or pull requests changed on GitHub.
    if (m.method === "project.items") {
      for (const l of listeners) l({ seq: 0, ts: Date.now(), type: "project.items", subject: String(m.params?.repo ?? ""), data: {} });
      // One of them closed or open again, perhaps: a question about a hold on it leaves the lists or comes back.
      reconcile(false);
      return;
    }
    // Reads this board shows that may have another answer now (query.ts).
    if (m.method === "stale") { for (const l of staleness) l(Array.isArray(m.params?.ids) ? m.params.ids : []); return; }
    // Whether the lead listens; how far this person read a room (on another of their boards).
    if (m.method === "presence") return set({ lead: !!(m.params?.lead ?? m.params?.brain) });
    if (m.method === "lead.status" && (m.params?.state === "ok" || m.params?.state === "unavailable")) return set({ leadStatus: m.params as LeadStatus });
    if (m.method === "lead.activity" && typeof m.params?.at === "number") return set({ leadActivity: acted(m.params) });
    if (m.method === "advisor.activity" && typeof m.params?.at === "number") return set({ advisorActivity: acted(m.params) });
    if (m.method === "lead.turn" && Array.isArray(m.params?.messages)) return set({ leadTurn: m.params as LeadTurn });
    if (m.method === "room.typing" && typeof m.params?.room === "string" && typeof m.params.login === "string") {
      const { room, login } = m.params as { room: string; login: string };
      return set({ typing: new Map(state.typing).set(room, new Map(state.typing.get(room)).set(login, Date.now())) });
    }
    if (m.method === "room.seen") return seenTo(m.params);
    // Another of this person's boards took an entry off their "Needs you".
    if (m.method === "needs.dismissed") {
      gone.add(m.params?.seq);
      return set({ waiting: state.waiting.filter((w) => w.request !== m.params?.seq) });
    }
    if (m.method !== "hello") return;
    if (typeof m.params?.now === "number") skew = m.params.now - Date.now();
    try {
      if (sess.user) {
        try {
          await call("auth", { session: sess.user.csrf });
        } catch (e) {
          // A transport failure during a reconnect is not a session refusal.
          if (!(e instanceof HubError) || (e.code !== 4003 && e.code !== 4001)) return;
          // The session ended or is not good here: the hub closes the socket, and the next one is signed out.
          sessionRefused = true;
          set({ session: { ...sess, user: null } });
          return;
        }
      }
      signed = { socket, at: Date.now() };
      for (const [room, at] of unsaid) sayRead(room, at);
      // Somebody else's now (signed out, perhaps): nothing the board has is for them.
      const me = sess.user?.login ?? null;
      const resume = state.ready && seq > 0 && loadedFor === me;
      if (!resume) {
        const asked = Date.now() + skew, snap = await call<Snapshot>("snapshot");
        load(snap, asked);
        seq = snap.seq;
        loadedFor = me;
      }
      // Signed in, also the nodes this person may see (their own; an operator's, all).
      const topics = ["public", "rooms", "tasks", "roles", ...(state.viewer.kind === "person" ? ["nodes"] : [])];
      const r = await call<{ seq: number; more: boolean }>("subscribe", { topics, since: seq });
      if (r.more) {
        // Too much was missed to replay: start from a fresh snapshot.
        const asked = Date.now() + skew, snap = await call<Snapshot>("snapshot");
        load(snap, asked);
        seq = snap.seq;
        await call("subscribe", { topics, since: seq });
      }
      backoff = 500;
      set({ status: "live", error: null });
      // The replay has the messages missed, not what else changed: an item closed, a room read on another board.
      // Nor has a snapshot that did not wait for GitHub what its answer opens, and no event brings that: the board asks once more.
      if ((resume && !r.more) || state.viewer.unconfirmed?.length) reconcile();
    } catch (e) {
      set({ error: (e as Error).message });
    }
  };
  const ended = () => {
    if (ws !== socket) return;
    ws = null;
    for (const p of pending.values()) p.reject(new HubError(0, "Connection closed"));
    pending.clear();
    reconnect();
  };
  socket.onclose = ended;
  // Not waited for: the close of a dead connection comes only after minutes.
  lost = () => { try { socket.close(); } catch { /* already */ } ended(); };
}

export function start() {
  void open();
}

/** What this tab keeps of the person is dropped with the session. */
function forgetOnSignOut() {
  try { for (const k of Object.keys(sessionStorage)) if (k.startsWith("kinetic.board.draft ")) sessionStorage.removeItem(k); } catch { /* private mode */ }
}

/** Signs out: the hub ends the session and closes this board's connection, which reconnects signed out. */
export async function signOut() {
  const csrf = state.session.user?.csrf;
  if (!csrf) return;
  forgetOnSignOut();
  await fetch("/auth/logout", { method: "POST", credentials: "same-origin", headers: { "x-kinetic-csrf": csrf } });
  location.reload();
}

export const signInUrl = () => `/auth/github?return=${encodeURIComponent(location.pathname)}`;
