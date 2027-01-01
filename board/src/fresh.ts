import { keep, kept } from "./drafts";
import { connected, pendingCalls, probe } from "./hub";
import { restore } from "./scroll";

// A tab stays open for days. It follows the board's new versions by itself, and after a sleep or a lost network it does not
// believe an old connection. Started by main.tsx; outside React.

const PLACE = "kinetic.board.place", TRIED = "kinetic.board.tried", GONE = "kinetic.board.gone";
const everyMs = 10 * 60_000;   // a look at the version where nothing else gives cause
const beatMs = 30_000;         // the connection, while somebody looks
const quietMs = 10_000;        // since the reader's last move, before a page in sight is loaded anew

/** The build this page is (vite.config.ts); none where it is served from its sources. */
const mine = () => document.querySelector<HTMLMetaElement>('meta[name="kinetic-build"]')?.content ?? null;

export type Moment = { hidden: boolean; quiet: number; typed: boolean; busy: boolean };
/** Whether the page may be loaded anew now: nothing under way or typed is lost, and nobody is in the middle of reading. */
export const mayReload = (m: Moment) => !m.typed && !m.busy && (m.hidden || m.quiet >= quietMs);

let wanted: string | null = null;
const watchers = new Set<() => void>();
/** The newer build the page could not take yet, for the line that offers it. */
export const newerBuild = () => wanted;
export function watchBuild(fn: () => void) { watchers.add(fn); return () => { watchers.delete(fn); }; }

/** Loads the page anew where the reader is: a room by the message in sight (its end by itself), another page by its height. */
export function reload() {
  const top = scrollY, end = document.documentElement.scrollHeight - top - innerHeight <= 80;
  if (/^\/(r|lead)(\/|$)/.test(location.pathname)) {
    const seen = end ? undefined : [...document.querySelectorAll('li.msg[id^="m"]')].find((e) => e.getBoundingClientRect().bottom > 80);
    history.replaceState(history.state, "", location.pathname + location.search + (seen ? `#${seen.id}` : ""));
  } else keep(PLACE, JSON.stringify({ path: location.pathname, top }));
  location.reload();
}

/** React draws the page after this module ran. */
function whenDrawn(fn: () => void, tries = 100) {
  if (document.getElementById("main")) fn(); else if (tries) setTimeout(() => whenDrawn(fn, tries - 1), 20);
}

export function keepFresh() {
  let last = Date.now(), looked = 0;
  const typed = new Set<HTMLInputElement | HTMLTextAreaElement>();
  const place = kept(PLACE);
  keep(PLACE, null);
  try { const p = place && JSON.parse(place); if (p && p.path === location.pathname && p.top > 0) whenDrawn(() => restore(p.top)); } catch { /* not ours */ }

  const moment = (): Moment => ({
    hidden: document.hidden, quiet: Date.now() - last, busy: pendingCalls() > 0 || !!document.querySelector("[data-busy], [data-unsaved]"),
    // The composer keeps its own text over a reload (data-kept); anything else typed would be lost.
    typed: [...typed].some((e) => e.isConnected && e.value !== "" && e.dataset.kept === undefined),
  });
  const take = () => { if (wanted && kept(TRIED) !== wanted && connected() && mayReload(moment())) { if (keep(TRIED, wanted)) reload(); } };
  const look = async () => {
    looked = Date.now();
    const own = mine();
    if (!own) return;
    try {
      const r = await fetch("/build.json", { cache: "no-store", signal: AbortSignal.timeout(10_000) });
      const build = r.ok ? ((await r.json()) as { build?: unknown }).build : null;
      if (typeof build !== "string") return;
      const next = build === own ? null : build;
      if (next === null) keep(TRIED, null);
      if (next !== wanted) { wanted = next; for (const w of watchers) w(); }
      take();
    } catch { /* the hub is away: it is asked again when it is back */ }
  };
  const back = () => { if (document.hidden) return; probe(true); if (Date.now() - looked > 5000) void look(); };

  for (const m of ["pointerdown", "keydown", "wheel", "touchmove", "scroll"]) addEventListener(m, () => { last = Date.now(); }, { passive: true, capture: true });
  addEventListener("input", (e) => {
    last = Date.now();
    if (e.target instanceof HTMLInputElement && !["checkbox", "radio", "file"].includes(e.target.type) || e.target instanceof HTMLTextAreaElement) typed.add(e.target);
  }, { capture: true });
  document.addEventListener("visibilitychange", () => { if (document.hidden) take(); else back(); });
  addEventListener("online", back);
  // A view this page has not opened yet, of a build that is gone: the page of now has its own. Once, if that does not help.
  addEventListener("vite:preloadError", (e) => {
    if (Date.now() - Number(kept(GONE) ?? 0) < 60_000) return;
    e.preventDefault();
    keep(GONE, String(Date.now()));
    reload();
  });
  addEventListener("pageshow", (e) => { if (e.persisted) back(); });
  setInterval(() => { if (!document.hidden) probe(); }, beatMs);
  setInterval(() => { for (const e of typed) if (!e.isConnected) typed.delete(e); take(); }, 5000);
  setInterval(() => void look(), everyMs);
  // A hub that was away may be a newer one.
  let was = false;
  setInterval(() => { const now = connected(); if (now && !was) void look(); was = now; }, 1000);
}
