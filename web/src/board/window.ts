// Which of a thread's messages are drawn: a room holds up to 300 and a phone needs the newest few.

/** The messages shown at first, and how many more each "Show earlier" brings. */
export const SHOWN = 40;

/** From which message on a thread is drawn: the newest `limit`, and as far back as any of `must` (the first unread, the
 * one a link names) with a little before it; never later than `drawn`, the first one drawn so far. */
export function windowStart(messages: readonly { seq: number }[], limit: number, must: readonly (number | null | undefined)[] = [], drawn: number | null = null): number {
  let start = Math.max(0, messages.length - limit);
  for (const seq of must) {
    if (seq === null || seq === undefined) continue;
    const at = messages.findIndex((m) => m.seq === seq);
    if (at >= 0) start = Math.min(start, Math.max(0, at - 3));
  }
  const kept = drawn === null ? -1 : messages.findIndex((m) => m.seq === drawn);
  return kept >= 0 ? Math.min(start, kept) : start;
}
