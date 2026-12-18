import { useSyncExternalStore } from "react";
import { currentState, watchState, type State } from "./hub";
import { go, roomPath } from "./route";
import type { From } from "./types";

// What is new for the person, outside the page they look at: the tab says how many things are for them
// (in its title and with a dot on its icon), and, when they turned it on, the system tells them of each
// new one (a reply of the lead, a mention, a question or an approval on their "Needs you") while the
// board is in another tab or the room is not open. Several tabs of the board tell it once: a
// notification is tagged with what it is about, and a later one with the same tag replaces it.

const KEY = "kinetic.notify";
export const notifySupported = typeof window !== "undefined" && "Notification" in window;

let base = document.title;
let favicon: string | null = null;
let shownCount = -1;
const changed = new Set<() => void>();

/** Whether the system's notifications are on for this browser: allowed, and not turned off here. */
export function notifyOn(): boolean {
  return notifySupported && Notification.permission === "granted" && localStorage.getItem(KEY) !== "off";
}

/** Asks the browser (on a click: browsers ask only then), and turns them on here when allowed. */
export async function enableNotify(): Promise<NotificationPermission> {
  const p = await Notification.requestPermission();
  if (p === "granted") localStorage.setItem(KEY, "on");
  for (const f of changed) f();
  return p;
}

export function disableNotify() {
  localStorage.setItem(KEY, "off");
  for (const f of changed) f();
}

/** "on", "off", "blocked" (the browser said no) or "unsupported", kept current for the bell. */
export function useNotifyState(): "on" | "off" | "blocked" | "unsupported" {
  return useSyncExternalStore(
    (cb) => { changed.add(cb); return () => changed.delete(cb); },
    () => !notifySupported ? "unsupported" : Notification.permission === "denied" ? "blocked" : notifyOn() ? "on" : "off",
  );
}

/** The page's own title (App.tsx); the count of what is new goes before it. */
export function setBaseTitle(t: string) {
  base = t;
  shownCount = -1;
  render(currentState());
}

/** How many things are for the person: rooms with unread messages, and what waits in other rooms. */
export function attention(s: State): number {
  const rooms = new Set([...s.rooms.values()].filter((r) => (r.unread ?? 0) > 0).map((r) => r.room));
  return rooms.size + s.waiting.filter((w) => !rooms.has(w.room)).length;
}

function render(s: State) {
  const n = s.viewer.kind === "person" ? attention(s) : 0;
  if (n === shownCount) return;
  shownCount = n;
  document.title = n ? `(${n > 99 ? "99+" : n}) ${base}` : base;
  badge(n > 0);
}

// The tab's icon with a dot when something is new: drawn once, from the icon the page has.
let dotted: string | null = null;
function badge(on: boolean) {
  const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (!link) return;
  favicon ??= link.href;
  if (!on) { link.href = favicon; return; }
  if (dotted) { link.href = dotted; return; }
  const img = new Image();
  img.onload = () => {
    const c = document.createElement("canvas");
    c.width = c.height = 64;
    const g = c.getContext("2d");
    if (!g) return;
    g.drawImage(img, 0, 0, 64, 64);
    g.beginPath();
    g.arc(50, 14, 13, 0, Math.PI * 2);
    g.fillStyle = "#ff3b30";
    g.fill();
    g.lineWidth = 4;
    g.strokeStyle = "#000";
    g.stroke();
    dotted = c.toDataURL("image/png");
    if (shownCount > 0) link.href = dotted;
  };
  img.src = favicon;
}

export const senderName = (f: From | undefined): string =>
  !f ? "Someone" : f.kind === "person" ? `@${f.login}` : f.kind === "agent" ? `An agent${f.task ? ` on task ${f.task}` : ""}` : f.name === "hub" ? "The hub" : "The lead";

const clip = (t: string, n = 180) => { const s = t.replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n - 1) + "…" : s; };

// What was told already, so a reconnect or a second change of the same thing tells nothing again.
const told = new Set<string>();
let primed = false;
let prev: State | null = null;

/** Tells the system, unless the person looks at it now. */
function tell(tag: string, title: string, body: string, to: string) {
  if (told.has(tag)) return;
  told.add(tag);
  if (!notifyOn()) return;
  if (!document.hidden && location.pathname === to) return;
  try {
    const n = new Notification(title, { body, tag, icon: favicon ?? undefined });
    n.onclick = () => { window.focus(); go(to); n.close(); };
  } catch { /* some browsers only notify from a service worker: the title and the dot still say it */ }
}

function check(s: State) {
  render(s);
  if (!s.ready || s.viewer.kind !== "person") { prev = s; return; }
  // The first state with the board loaded is what was there already: nothing to tell of it.
  if (!primed) {
    primed = true;
    for (const w of s.waiting) told.add(`need-${w.request}`);
    for (const r of s.rooms.values()) if (r.last) told.add(`room-${r.room}-${r.last}`);
    prev = s;
    return;
  }
  const was = prev;
  prev = s;
  if (!was) return;
  // The lead connected and its model not answering (a limit, a key, an outage): told once each time it starts.
  const st = s.leadStatus;
  if (st?.state === "unavailable" && was.leadStatus?.state !== "unavailable") {
    const next = typeof st.retry_at === "number" && st.retry_at > Date.now() ? ` Next try in ${Math.max(1, Math.round((st.retry_at - Date.now()) / 60_000))} min.` : "";
    tell(`lead-down-${st.since ?? Date.now()}`, "The lead cannot answer now", `${st.reason ?? "Its model does not answer"}.${next}${st.detail ? ` ${clip(st.detail, 120)}` : ""}`, "/lead");
  }
  if (was.waiting === s.waiting && was.rooms === s.rooms) return;
  const me = s.viewer.login?.toLowerCase();
  const asked = new Set<string>();
  for (const w of s.waiting) {
    if (was.waiting.some((x) => x.request === w.request)) continue;
    asked.add(w.room);
    const what = w.kind === "approval" ? "asks you to approve" : w.kind === "question" ? "asks you" : "mentions you";
    tell(`need-${w.request}`, `${senderName(w.from)} ${what}`, clip(w.text), roomPath(w.room));
  }
  for (const r of s.rooms.values()) {
    const before = was.rooms.get(r.room);
    if (!r.last || (r.unread ?? 0) <= (before?.unread ?? 0) || asked.has(r.room)) continue;
    const m = r.recent.at(-1);
    const lead = !!me && r.room === `#lead/${me}`;
    tell(`room-${r.room}-${r.last}`, lead ? "The lead answered you" : `${senderName(m?.from)} in ${r.room}`, clip(m?.text ?? ""), lead ? "/lead" : roomPath(r.room));
  }
}

watchState(() => check(currentState()));
document.addEventListener("visibilitychange", () => render(currentState()));
