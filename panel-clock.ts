import type { Database } from 'bun:sqlite';

type JobClock = {
  queuedAt: number | null;
  grantedAt: number | null;
  endedAt: number | null;
};

// Read the controller's recorded events in Unix milliseconds. Legacy events remain null.
export function readClocks(db: Database): Map<string, JobClock> {
  return db.transaction(() => {
    const tables = new Set(db.query<{ name: string }, []>(`
      SELECT name FROM sqlite_schema WHERE type = 'table'
      AND name IN ('node_dispatch', 'panel_clock')
    `).all().map(row => row.name));
    const clocks = new Map<string, JobClock>();
    if (!tables.has('node_dispatch')) return clocks;

    const rows = db.query<JobClock & { id: string }, []>(tables.has('panel_clock') ? `
      SELECT d.id, c.queued_at AS queuedAt, c.granted_at AS grantedAt, c.ended_at AS endedAt
      FROM node_dispatch AS d LEFT JOIN panel_clock AS c ON c.id = d.id
    ` : `
      SELECT id, NULL AS queuedAt, NULL AS grantedAt, NULL AS endedAt FROM node_dispatch
    `).all();
    for (const { id, ...clock } of rows) clocks.set(id, clock);
    return clocks;
  })();
}
