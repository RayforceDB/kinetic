import type { RoomInfo, Viewer, Waiting } from "./types";

// What the board counts for the person, and in which unit. The tab's title, the dot on its icon and the
// installed app's badge say one thing only: how many entries wait on them in "Needs you". Rooms with
// unread messages and the lead's unread replies are counted in the navigation, apart and without alarm.
// Neither React nor the browser here: notify.ts and nav.tsx use it, and so do the tests.

/** How many entries of "Needs you" wait on the viewer: the tab's count, its icon's dot and the app's badge. */
export function needsYou(s: { viewer: Viewer; waiting: Waiting[] }): number {
  return s.viewer.kind === "person" ? s.waiting.length : 0;
}

/** The tab's title with the count of "Needs you" before the page's own. */
export const tabTitle = (n: number, base: string): string => (n ? `(${n > 99 ? "99+" : n}) ${base}` : base);

/** The navigation's counts: entries waiting on the viewer, unread messages in their conversation with the lead, rooms with unread messages. */
export function navCounts(s: { waiting: Waiting[]; rooms: Map<string, RoomInfo> }, login: string | null | undefined): { needs: number; lead: number; rooms: number } {
  let rooms = 0;
  for (const r of s.rooms.values()) if ((r.unread ?? 0) > 0) rooms++;
  return { needs: s.waiting.length, lead: (login && s.rooms.get(`#lead/${login.toLowerCase()}`)?.unread) || 0, rooms };
}

const some = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
/** What each count is of, said in words (for screen readers and on hover). */
export const countUnit = {
  needs: (n: number) => some(n, "item waiting on you", "items waiting on you"),
  unread: (n: number) => some(n, "unread message", "unread messages"),
  rooms: (n: number) => some(n, "room with unread messages", "rooms with unread messages"),
} as const;
