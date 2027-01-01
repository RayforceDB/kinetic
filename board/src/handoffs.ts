import type { Message } from './types';

// A thread may be filtered by person, task or history window. Never drop the
// only available answer, or infer provenance from identical text or timing.
export function handoffs(all: Message[], named: number | null) {
  const ids = new Set(all.map(m => m.seq));
  const passed = new Map<number, number>();
  const copies = new Map<number, number>();
  const closed = new Set<number>();
  const latest = new Map<string, number>();
  for (const m of all) {
    if (m.copy_of !== undefined) copies.set(m.seq, m.copy_of);
    if (m.reply_to !== undefined && !m.undecided && (m.kind === 'answer' ||
        (m.kind === 'note' && m.from.name === 'hub' && m.text.startsWith('No answer is needed any more:')))) closed.add(m.reply_to);
    if (m.kind !== 'question' || m.passes === undefined) continue;
    passed.set(m.passes, m.seq);
    // Distinct recipients may each need a response. Only replace a repeated
    // request to the same audience, retaining the earlier wording for review.
    const key = JSON.stringify([m.passes, m.mentions.map(x => x.toLowerCase()).sort()]);
    const previous = latest.get(key);
    if (previous !== undefined) passed.set(previous, m.seq);
    latest.set(key, m.seq);
  }
  for (const m of all) if (m.passes !== undefined && closed.has(m.passes)) closed.add(m.seq);
  const messages = all.filter(m => m.copy_of === undefined || !ids.has(m.copy_of) || m.seq === named);
  return { messages, passed, copies, closed };
}
