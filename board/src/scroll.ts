import { useCallback, useEffect, useRef, useState } from "react";

// Where the page stands. A room keeps to a place (its end, or one message) while what is above it still
// loads, until the reader moves; a page left by a link is found again where it was on the way back.

/** What scrolls: the page, or the conversation by itself where something stands beside it (style.css, .room.has-rail). */
export const root = (): Element => document.querySelector(".room.has-rail > .room-main") ?? document.scrollingElement ?? document.documentElement;
const gap = () => root().scrollHeight - root().scrollTop - root().clientHeight;
/** What grows as more of it is drawn. */
const flow = () => document.querySelector(".room-flow") ?? document.getElementById("main");
/** So near the end that the reader is there. */
const NEAR = 80;
/** How long one message is kept in sight while the page settles. */
const HOLD_MS = 3000;
const MOVES = ["wheel", "touchmove", "keydown", "pointerdown"] as const;

export type Stick = {
  /** Goes to the end, or to an element by its id, and stays there: at the end until the reader scrolls up, at an element while the page settles. */
  to: (place: "end" | { id: string }) => void;
  /** The reader is somewhere above the end. */
  away: boolean;
};

/** Keeps the page at its end or at a message, as its height changes. The reader's own move always wins. */
export function useStick(): Stick {
  const place = useRef<"end" | { id: string } | null>(null);
  const until = useRef(0);
  const put = useRef<number | null>(null); // where the page was last brought to a message; null: not yet
  const [away, setAway] = useState(false);
  const apply = useCallback(() => {
    const p = place.current;
    if (p === "end") root().scrollTop = root().scrollHeight;
    else if (p) {
      // The time runs from the first drawing: a page opened in a tab behind is drawn when somebody looks at it.
      if (put.current === null) until.current = Date.now() + HOLD_MS;
      if (Date.now() > until.current) place.current = null;
      else { document.getElementById(p.id)?.scrollIntoView({ block: "center" }); put.current = root().scrollTop; }
    }
    setAway(gap() > NEAR);
  }, []);
  useEffect(() => {
    let last = root().scrollTop;
    const moved = () => { if (place.current !== "end") place.current = null; };
    const scrolled = () => {
      const top = root().scrollTop, near = gap() <= NEAR;
      // Moved by something that sends none of MOVES (a scroll bar).
      if (place.current && place.current !== "end" && put.current !== null && Math.abs(top - put.current) > 2) place.current = null;
      if (near) place.current ??= "end";
      // Only upwards: the page growing under a reader at its end is no move of theirs.
      else if (place.current === "end" && top < last - 2) place.current = null;
      last = top;
      setAway(!near);
    };
    const size = new ResizeObserver(apply);
    const main = flow();
    if (main) size.observe(main);
    // Captured: the scrolling of an element does not reach the window otherwise.
    addEventListener("scroll", scrolled, { passive: true, capture: true });
    // Something opens under the reader: even at the end, the page stays where it is.
    const reads = () => { place.current = null; };
    addEventListener("board:read", reads);
    for (const m of MOVES) addEventListener(m, moved, { passive: true });
    return () => { size.disconnect(); removeEventListener("board:read", reads); removeEventListener("scroll", scrolled, { capture: true }); for (const m of MOVES) removeEventListener(m, moved); };
  }, [apply]);
  const to = useCallback((p: "end" | { id: string }) => {
    place.current = p;
    put.current = null; // the event of an earlier scroll may still come before the frame below
    // Once what this change shows is on the page.
    requestAnimationFrame(apply);
  }, [apply]);
  return { to, away };
}

/** Brings the page back to where it was, as soon as it is long enough again, unless the reader moves first. */
export function restore(top: number) {
  const main = flow();
  const stop = () => { size.disconnect(); clearTimeout(timer); for (const m of MOVES) removeEventListener(m, stop); };
  const go = () => { root().scrollTop = top; if (Math.abs(root().scrollTop - top) < 2) stop(); };
  const size = new ResizeObserver(go);
  const timer = setTimeout(stop, HOLD_MS);
  for (const m of MOVES) addEventListener(m, stop, { passive: true });
  if (main) size.observe(main);
  go();
}

/** Whether the window is at most so wide; follows a turn of the phone. */
export function useNarrow(px: number): boolean {
  const q = `(max-width: ${px}px)`;
  const [is, set] = useState(() => matchMedia(q).matches);
  useEffect(() => {
    const m = matchMedia(q), on = () => set(m.matches);
    on();
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, [q]);
  return is;
}
