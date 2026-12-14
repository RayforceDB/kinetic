import { setTimeout as delay } from 'node:timers/promises';
import type { Database } from 'bun:sqlite';
import { visitPull } from './node-pull';

// Node policy allows up to 64 roles. Leave room for one more visit to poll
// for lookups while all slots are held.
const maxVisits = 65;

export async function pollNode(
  db: Database,
  local: Parameters<typeof visitPull>[1],
  port: number,
  generate: Parameters<typeof visitPull>[3],
  options: { signal: AbortSignal; intervalMs: number },
): Promise<void> {
  const { signal, intervalMs } = options;
  if (signal.aborted) return;
  if (!Number.isInteger(intervalMs) || intervalMs < 1 || intervalMs > 2_147_483_647) {
    throw new RangeError('Invalid poll interval');
  }

  const maxRetryMs = Math.max(intervalMs, 5_000);
  let retryMs = intervalMs;
  const visits = new Set<Promise<void>>();

  try {
    while (!signal.aborted) {
      if (visits.size >= maxVisits) {
        await Promise.race(visits);
        continue;
      }

      // Only one visit can be waiting for a dispatch. Once generation starts,
      // the slot is committed and the next visit will see the updated policy.
      const next = Promise.withResolvers<boolean>();
      const visit = visitPull(db, local, port, task => {
        next.resolve(true);
        return generate(task);
      }).then(
        () => next.resolve(true),
        () => next.resolve(false),
      ).finally(() => { visits.delete(visit); });
      visits.add(visit);

      const reachedController = await next.promise;
      retryMs = reachedController ? intervalMs : Math.min(retryMs * 2, maxRetryMs);
      try {
        await delay(retryMs, undefined, { signal });
      } catch (error) {
        if (!signal.aborted) throw error;
      }
    }
  } finally {
    await Promise.all(visits);
  }
}
