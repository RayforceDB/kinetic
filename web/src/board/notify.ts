import { useSyncExternalStore } from "react";
import { needsYou, tabTitle } from "./attention";
import { callWhenLive, currentState, watchState, type State } from "./hub";
import { roomTitle } from "./format";
import { go, roomPath } from "./route";
import type { From, RoomInfo } from "./types";

// What is new for the person, outside the page they look at: the tab says how many entries of "Needs you"
// wait on them (in its title and with a dot on its icon; unread rooms and the lead's replies are counted
// only in the navigation), and, when they turned it on, the system tells them of each new one (a reply
// of the lead, a mention, a question or an approval on their "Needs you") while the board is in another
// tab or the room is not open. Several tabs of the board tell it once: a
// notification is tagged with what it is about, and a later one with the same tag replaces it.
//
// Where the browser can (a service worker and a push service: desktop browsers, and a phone's home-screen app),
// the bell subscribes it with the hub (push.ts), which then tells it itself, even with no board open; the page
// then tells nothing of its own, and the service worker (sw.ts) shows what comes.

const KEY = "kinetic.notify";
export const notifySupported = typeof window !== "undefined" && "Notification" in window;

const pushSupported = notifySupported && "serviceWorker" in navigator && "PushManager" in window;
let swReg: ServiceWorkerRegistration | null = null;
let pushKey: string | null = null;
/** This browser has a push subscription the hub took: the hub tells it, not the page. */
let pushing = false;
const bytes = (b64u: string) => Uint8Array.from(atob(b64u.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((b64u.length + 3) % 4)), (c) => c.charCodeAt(0));
const sameKey = (a: ArrayBuffer | null | undefined, b: Uint8Array) => !!a && a.byteLength === b.length && new Uint8Array(a).every((x, i) => x === b[i]);

/** The service worker and the hub's key, ready before a click (a phone subscribes only in the click itself). */
async function preparePush() {
  if (!pushSupported || swReg) return;
  try {
    swReg = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
    pushKey = (await callWhenLive<{ key: string }>("push.key")).key;
  } catch (e) { swReg = null; console.warn("Notifications: the service worker or the hub's key is not there:", e); }
}

/** Subscribes this browser (asking for the permission, in a click) and gives the hub its subscription. */
async function subscribePush(): Promise<boolean> {
  if (!swReg || !pushKey) return false;
  try {
    const key = bytes(pushKey);
    let sub = await swReg.pushManager.getSubscription();
    // Made for another key (another hub's, or one made again): replaced.
    if (sub && !sameKey(sub.options.applicationServerKey, key)) { await sub.unsubscribe(); sub = null; }
    sub ??= await swReg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    await callWhenLive("push.subscribe", sub.toJSON());
    pushing = true;
  } catch (e) { pushing = false; console.warn("Notifications: this browser could not subscribe:", e); }
  return pushing;
}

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
  // The push subscription first, in the click: it asks for the permission itself.
  const pushed = await subscribePush();
  const p = pushed ? Notification.permission : await Notification.requestPermission();
  if (p === "granted") localStorage.setItem(KEY, "on");
  for (const f of changed) f();
  return p;
}

export function disableNotify() {
  localStorage.setItem(KEY, "off");
  if (swReg) void swReg.pushManager.getSubscription().then(async (sub) => {
    if (!sub) return;
    await callWhenLive("push.unsubscribe", { endpoint: sub.endpoint }).catch(() => {});
    await sub.unsubscribe();
  }).catch(() => {});
  pushing = false;
  for (const f of changed) f();
}

/** An iPhone or iPad in Safari, not the home-screen app: notifications come only to the app. */
const iosBrowser = /iPhone|iPad|iPod/.test(navigator.userAgent) && !(navigator as Navigator & { standalone?: boolean }).standalone && !matchMedia("(display-mode: standalone)").matches;

/** "on", "off", "blocked" (the browser said no), "install" (an iPhone's Safari: add it to the Home Screen first) or "unsupported", kept current for the bell. */
export function useNotifyState(): "on" | "off" | "blocked" | "install" | "unsupported" {
  return useSyncExternalStore(
    (cb) => { changed.add(cb); return () => changed.delete(cb); },
    () => !notifySupported ? (iosBrowser ? "install" : "unsupported") : Notification.permission === "denied" ? "blocked" : notifyOn() ? "on" : "off",
  );
}

/** The page's own title (App.tsx); the count of "Needs you" goes before it. */
export function setBaseTitle(t: string) {
  base = t;
  shownCount = -1;
  render(currentState());
}

function render(s: State) {
  // Only what waits on the person: unread messages, in rooms or from the lead, ask for no decision.
  const n = needsYou(s);
  if (n === shownCount) return;
  shownCount = n;
  document.title = tabTitle(n, base);
  badge(n > 0);
  // The home-screen app's icon (and an installed one's on a desktop) says it too.
  const nav = navigator as Navigator & { setAppBadge?: (n: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
  if (n) void nav.setAppBadge?.(n).catch(() => {}); else void nav.clearAppBadge?.().catch(() => {});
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

// What was told already, by person, so a reconnect or a second change of the same thing tells nothing again.
const told = new Set<string>();
const whom = () => currentState().viewer.login?.toLowerCase() ?? "";

// The questions this browser showed a person a notification of, newest last: one the lead passes on after that (passes) tells
// them nothing again. Kept over a reload, which may find only the passed one listed; in the page too, for when storing fails.
const ASKED_KEY = "kinetic.notify.asked";
const askedMax = 500;
let askedHere: string[] = [];
function askedOf(): string[] {
  try { const v = JSON.parse(localStorage.getItem(ASKED_KEY) ?? "[]"); return Array.isArray(v) ? v : []; } catch { return []; }
}
function keepAsked(question: number) {
  const key = `${whom()} ${question}`, and = (had: string[]) => [...had.filter((k) => k !== key), key].slice(-askedMax);
  askedHere = and(askedHere);
  try { localStorage.setItem(ASKED_KEY, JSON.stringify(and(askedOf()))); } catch { /* private mode, or full */ }
}
const wasAsked = (question: number) => { const key = `${whom()} ${question}`; return askedHere.includes(key) || askedOf().includes(key); };
let primed = false;
let prev: State | null = null;
// The first paint (its seq, the hub's clock then): what was there before it is not news, also when GitHub's yes comes later.
let painted = { seq: 0, at: 0 };
// The rooms the board showed and no longer does, as it last showed them, by person: when they come back, what they had then
// is not news.
const away = new Map<string, RoomInfo>();

/** Tells the system, unless the person looks at it now. question: the message, when it is one the lead may pass on later. */
function tell(tag: string, title: string, body: string, to: string, question?: number) {
  const key = `${whom()} ${tag}`;
  if (told.has(key)) return;
  told.add(key);
  if (!notifyOn() || pushing) return;
  if (!document.hidden && location.pathname === to) return;
  try {
    const n = new Notification(title, { body, tag, icon: favicon ?? undefined });
    n.onclick = () => { window.focus(); go(to); n.close(); };
    if (question !== undefined) keepAsked(question);
  } catch { /* some browsers only notify from a service worker: the title and the dot still say it */ }
}

function check(s: State) {
  render(s);
  if (!s.ready || s.viewer.kind !== "person") { prev = s; return; }
  // The first state with the board loaded is what was there already: nothing to tell of it.
  if (!primed) {
    primed = true;
    // Notifications on here: the subscription is given to the hub again (it may have dropped a gone one).
    void preparePush().then(() => { if (notifyOn()) void subscribePush(); });
    for (const w of s.waiting) told.add(`${whom()} need-${w.request}`);
    for (const r of s.rooms.values()) if (r.last) told.add(`${whom()} room-${r.room}-${r.last}`);
    painted = s.painted;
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
    tell(`lead-down-${st.since ?? Date.now()}`, "The lead cannot answer now", `${st.reason ?? "Its model does not answer"}.${next}`, "/lead");
  }
  if (was.waiting === s.waiting && was.rooms === s.rooms) return;
  const me = s.viewer.login?.toLowerCase();
  const asked = new Set<string>();
  // GitHub's yes came after the first paint (late, after a failed lookup, or again after a no): what it brings that a
  // first paint with the yes would have had already is not news, whoever it addresses. A question whose lead time ended
  // after that paint is, and so is one put aside that came back after it (as it would be on a board open since; from an
  // older hub, which does not say when, any that is back).
  const granted = s.granted !== was.granted;
  for (const w of s.waiting) {
    if (was.waiting.some((x) => x.request === w.request)) continue;
    const since = w.back === undefined ? undefined : w.back_since ?? Infinity;
    const old = w.request <= painted.seq && !(since !== undefined && since > painted.at) && !(w.lead_until !== undefined && w.lead_until > painted.at);
    // Nor does one that is not told keep its room quiet: something else there may be news.
    if (granted && (old || told.has(`${whom()} need-${w.request}`))) {
      told.add(`${whom()} need-${w.request}`);
      continue;
    }
    asked.add(w.room);
    // Passed on by the lead after they were told of the question it came from: its words are on the list, with no second alert (as push.ts).
    if (w.passes !== undefined && wasAsked(w.passes)) { told.add(`${whom()} need-${w.request}`); continue; }
    const what = w.kind === "approval" ? "asks you to approve" : w.kind === "question" ? "asks you" : "mentions you";
    tell(`need-${w.request}`, `${senderName(w.from)} ${what}`, clip(w.text), roomPath(w.room), w.kind === "question" && w.passes === undefined ? w.request : undefined);
  }
  for (const [room, r] of was.rooms) if (!s.rooms.has(room)) away.set(`${whom()} ${room}`, r);
  for (const r of s.rooms.values()) {
    const before = was.rooms.get(r.room) ?? away.get(`${whom()} ${r.room}`);
    away.delete(`${whom()} ${r.room}`);
    const lead = !!me && r.room === `#lead/${me}`;
    // With GitHub's yes the count alone does not say what is news, the messages do: one posted after the first paint that this
    // board has not looked at yet. One that waits on "Needs you" is told above; a person's answer is never on that list.
    const byMessage = granted && !lead && r.unread_seqs !== undefined;
    const seqs = r === was.rooms.get(r.room) ? [] : r.unread_seqs ?? [], looked = (q: number) => `${whom()} room-${r.room}-${q}`;
    if (byMessage) {
      const news = seqs.filter((q) => q > painted.seq && !told.has(`${whom()} need-${q}`) && !told.has(looked(q))), seq = news.at(-1);
      if (seq !== undefined && !asked.has(r.room)) {
        const m = r.recent.find((x) => x.seq === seq);
        tell(`room-${r.room}-${seq}`, m ? `${senderName(m.from)} in ${roomTitle(r.room)}` : `New for you in ${roomTitle(r.room)}`, clip(m?.text ?? ""), roomPath(r.room));
        // Told with it: "Needs you" may have one of them only later.
        for (const q of news) told.add(`${whom()} need-${q}`);
      }
    }
    // With no new message, a higher count is the hub's correction (a question now people's, or theirs again): its entry of "Needs you" tells it.
    else if (r.last && r.last !== before?.last && (r.unread ?? 0) > (before?.unread ?? 0) && !asked.has(r.room)) {
      const m = r.recent.at(-1);
      tell(`room-${r.room}-${r.last}`, lead ? "The lead answered you" : `${senderName(m?.from)} in ${roomTitle(r.room)}`, clip(m?.text ?? ""), lead ? "/lead" : roomPath(r.room));
    }
    for (const q of seqs) told.add(looked(q));
  }
}

watchState(() => check(currentState()));
document.addEventListener("visibilitychange", () => render(currentState()));
