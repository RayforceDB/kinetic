import { CONTROL_ROOM, speakerOf } from "./format";
import type { Message, RoomInfo, Viewer, Waiting } from "./types";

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

/** The room where the viewer talks with the lead: the control room for an operator, else their own conversation with it. */
export const leadRoomFor = (operator: boolean, login: string) => (operator ? CONTROL_ROOM : `#lead/${login.toLowerCase()}`);

/** The navigation's counts: entries waiting on the viewer, unread messages where they talk with the lead, rooms with unread messages. */
export function navCounts(s: { viewer: Viewer; waiting: Waiting[]; rooms: Map<string, RoomInfo> }, login: string | null | undefined): { needs: number; lead: number; rooms: number } {
  let rooms = 0;
  for (const r of s.rooms.values()) if ((r.unread ?? 0) > 0) rooms++;
  return { needs: s.waiting.length, lead: (login && s.rooms.get(leadRoomFor(s.viewer.operator, login))?.unread) || 0, rooms };
}

const some = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
/** What each count is of, said in words (for screen readers and on hover). */
export const countUnit = {
  needs: (n: number) => some(n, "item waiting on you", "items waiting on you"),
  unread: (n: number) => some(n, "unread message", "unread messages"),
  rooms: (n: number) => some(n, "room with unread messages", "rooms with unread messages"),
} as const;

/** The messages of a room that are a person's part of it: what they said, what is said to them, and what each of those answers. */
export function withMe(messages: Message[], me: string): Message[] {
  const own = (m: Message) => m.from.kind === "person" && m.from.login?.toLowerCase() === me;
  const byMe = new Set(messages.filter(own).map((m) => m.seq));
  const part = messages.filter((m) => own(m) || m.mentions.some((x) => x.toLowerCase() === me || x.toLowerCase() === "operators") || (m.reply_to !== undefined && byMe.has(m.reply_to)));
  const answers = new Set(part.map((m) => m.reply_to));
  return messages.filter((m) => part.includes(m) || answers.has(m.seq));
}

/** The hub's own notes (rounds given, revisions pushed, jobs re-run, notes for the lead): its record of what it did,
 * folded on the board so a room reads as people, the lead and agents talking. Its questions stay in the open. */
export const isHubNote = (m: Message) => m.kind === "note" && (m.from.kind === "brain" || m.from.kind === "lead") && speakerOf(m.from).kind === "hub";
