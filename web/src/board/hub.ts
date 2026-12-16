import { useSyncExternalStore } from "react";
import type { Card, Column, HubEvent, Lead, Message, RoomInfo, Session, Snapshot, Viewer, Waiting } from "./types";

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
  work: Map<number, Card>;
  projects: string[];
  rooms: Map<string, RoomInfo>;
  waiting: Waiting[];
  pulse: Map<string, number>; // room -> when its latest message arrived live
  /** Whether the lead (its brain) is connected and listening to rooms. */
  brain: boolean;
  /** The hub's agent lead, from the snapshot. */
  lead: Lead;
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
  projects: [],
  rooms: new Map(),
  waiting: [],
  pulse: new Map(),
  brain: false,
  lead: { name: "", title: "Kinetic agent lead" },
  error: null,
});

export const columnOf = (state: string): Column =>
  state === "open" ? "todo" : state === "assigned" ? "doing" : state === "waiting" ? "waiting" : state === "done" ? "done" : "closed";

let state = empty();
const watchers = new Set<() => void>();
const listeners = new Set<(e: HubEvent) => void>();
let ws: WebSocket | null = null;
let ids = 0;
let seq = 0;
let backoff = 500;
let sessionRefused = false; // the hub refused this page's session: carry on signed out
const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

function set(next: Partial<State>) {
  state = { ...state, ...next };
  for (const w of watchers) w();
}

export function useHub(): State {
  return useSyncExternalStore(
    (cb) => {
      watchers.add(cb);
      return () => watchers.delete(cb);
    },
    () => state,
  );
}

/** Hear every event the hub sends this board (views use it for their own detail). */
export function onEvent(fn: (e: HubEvent) => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export class HubError extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
  }
}

export function call<T = any>(method: string, params: unknown = {}): Promise<T> {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return reject(new HubError(0, "Not connected to the hub"));
    const id = ++ids;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  });
}

/** Waits for the connection (or gives up after a while), then calls. */
export async function callWhenLive<T = any>(method: string, params: unknown = {}): Promise<T> {
  for (let i = 0; i < 40 && !(state.ready && ws?.readyState === WebSocket.OPEN); i++) await new Promise((r) => setTimeout(r, 250));
  return call<T>(method, params);
}

function apply(e: HubEvent) {
  seq = Math.max(seq, e.seq);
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
    case "hub.lead":
      // The hub restarted under another name or picture: a board that resumed shows it.
      changed.lead = { name: e.data.name, title: e.data.title, ...(e.data.avatar ? { avatar: e.data.avatar } : {}) };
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
    case "room.created":
      if (!state.rooms.has(e.subject)) {
        const rooms = new Map(state.rooms);
        const t = /^#task\/(\d+)$/.exec(e.subject);
        rooms.set(e.subject, { room: e.subject, public: !!e.data.public, task: t ? Number(t[1]) : null, messages: 0, last_ts: null, recent: [] });
        changed.rooms = rooms;
      }
      break;
    case "room.message": {
      const m = toMessage(e);
      const rooms = new Map(state.rooms);
      const t = /^#task\/(\d+)$/.exec(e.subject);
      const r = rooms.get(e.subject) ?? { room: e.subject, public: false, task: t ? Number(t[1]) : null, messages: 0, last_ts: null, recent: [] };
      const mine = !!state.viewer.login && m.from.kind === "person" && m.from.login?.toLowerCase() === state.viewer.login.toLowerCase();
      const read = mine ? { seen: e.seq, unread: 0 } : { unread: (r.unread ?? 0) + (e.seq > (r.seen ?? 0) ? 1 : 0) };
      rooms.set(e.subject, { ...r, ...read, messages: r.messages + 1, last: e.seq, last_ts: e.ts, recent: [...r.recent, m].slice(-3) });
      if (mine && state.viewer.kind === "anonymous") remember(e.subject, e.seq, r.messages + 1);
      const pulse = new Map(state.pulse);
      pulse.set(e.subject, Date.now());
      let waiting = state.waiting;
      if (m.reply_to !== undefined) waiting = waiting.filter((w) => w.request !== m.reply_to);
      const me = state.viewer.login?.toLowerCase();
      const task = r.task !== null ? state.work.get(r.task) : undefined;
      const decides = state.viewer.operator || (!!task && state.viewer.maintains.some((x) => x.toLowerCase() === task.repo.toLowerCase()));
      if (m.kind === "approval.request" && decides && state.viewer.kind !== "anonymous")
        waiting = [...waiting, { kind: "approval", request: m.seq, ts: m.ts, room: m.room, task: r.task, repo: task?.repo, number: task?.number, from: m.from, text: m.text }];
      if (m.kind === "question" && me && m.mentions.some((x) => x.toLowerCase() === me))
        waiting = [...waiting, { kind: "question", request: m.seq, ts: m.ts, room: m.room, task: r.task, from: m.from, text: m.text }];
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
    ...(e.data.reply_to !== undefined ? { reply_to: e.data.reply_to } : {}), ...(e.data.decision ? { decision: e.data.decision } : {}), ...(e.data.for === "brain" ? { for: "brain" as const } : {}) };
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
/** The viewer has seen a room up to seq (its view is open and visible). */
export function markRead(room: string, seq: number | null | undefined) {
  const r = state.rooms.get(room);
  if (!seq || !r || ((r.seen ?? 0) >= seq && !r.unread)) return;
  setRoom(room, { seen: Math.max(seq, r.seen ?? 0), unread: 0 });
  if (state.viewer.kind === "person") void call("room.seen", { room, seq }).catch(() => {});
  else remember(room, seq, r.messages);
}

async function session(): Promise<Session> {
  try {
    const r = await fetch("/auth/session", { credentials: "same-origin", cache: "no-store" });
    if (r.ok) return (await r.json()) as Session;
  } catch {
    /* the board still works signed out */
  }
  return { signIn: false, user: null };
}

function load(s: Snapshot) {
  const b = s.board;
  let rooms = b.rooms;
  if (b.viewer.kind !== "person") {
    // Signed out: this browser's own cursors. A first visit starts with everything read.
    const mine = local();
    if (mine === null) for (const r of rooms) remember(r.room, r.last ?? 0, r.messages);
    const now = local() ?? {};
    if (mine === null && !rooms.length) try { localStorage.setItem(READ_KEY, "{}"); } catch { /* ignore */ }
    rooms = rooms.map((r) => { const c = now[r.room]; return { ...r, seen: c?.seq ?? 0, unread: Math.min(99, Math.max(0, r.messages - (c?.n ?? 0))) }; });
  }
  set({
    ready: true,
    brain: !!s.brain?.online,
    ...(b.lead ? { lead: b.lead } : {}),
    viewer: b.viewer,
    agents: b.agents,
    today: b.today,
    work: new Map(b.work.map((c) => [c.id, c])),
    projects: b.projects.map((p) => p.repo),
    rooms: new Map(rooms.map((r) => [r.room, r])),
    waiting: b.waiting,
  });
}

async function open() {
  const fetched = await session();
  const sess = sessionRefused ? { ...fetched, user: null } : fetched;
  set({ session: sess });
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(`${proto}//${location.host}/bus/v1`);
  ws = socket;
  socket.onmessage = async (msg) => {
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
      return;
    }
    // Whether the brain listens; how far this person read a room (on another of their boards).
    if (m.method === "presence") return set({ brain: !!m.params?.brain });
    if (m.method === "room.seen") {
      const r = state.rooms.get(m.params?.room);
      if (r && m.params.seq >= (r.seen ?? 0)) setRoom(r.room, { seen: m.params.seq, unread: 0 });
      return;
    }
    if (m.method !== "hello") return;
    try {
      if (sess.user) {
        try {
          await call("auth", { session: sess.user.csrf });
        } catch {
          // The session ended or is not good here: the hub closes the socket, and the next one is signed out.
          sessionRefused = true;
          set({ session: { ...sess, user: null } });
          return;
        }
      }
      const resume = state.ready && seq > 0;
      if (!resume) {
        const snap = await call<Snapshot>("snapshot");
        load(snap);
        seq = snap.seq;
      }
      // Signed in, also the nodes this person may see (their own; an operator's, all).
      const topics = ["public", "rooms", "tasks", "roles", ...(state.viewer.kind === "person" ? ["nodes"] : [])];
      const r = await call<{ seq: number; more: boolean }>("subscribe", { topics, since: seq });
      if (r.more) {
        // Too much was missed to replay: start from a fresh snapshot.
        const snap = await call<Snapshot>("snapshot");
        load(snap);
        seq = snap.seq;
        await call("subscribe", { topics, since: seq });
      }
      backoff = 500;
      set({ status: "live", error: null });
    } catch (e) {
      set({ error: (e as Error).message });
    }
  };
  socket.onclose = () => {
    if (ws !== socket) return;
    for (const p of pending.values()) p.reject(new HubError(0, "Connection closed"));
    pending.clear();
    set({ status: "offline" });
    setTimeout(open, backoff);
    backoff = Math.min(backoff * 2, 15000);
  };
}

export function start() {
  void open();
}

/** Signs out: the hub ends the session and closes this board's connection, which reconnects signed out. */
export async function signOut() {
  const csrf = state.session.user?.csrf;
  if (!csrf) return;
  await fetch("/auth/logout", { method: "POST", credentials: "same-origin", headers: { "x-kinetic-csrf": csrf } });
  location.reload();
}

export const signInUrl = () => `/auth/github?return=${encodeURIComponent(location.pathname)}`;
