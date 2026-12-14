import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import type { Availability } from './node-policy';

type Slots = Pick<Availability, 'held' | 'limit' | 'available'>;
type PollRow = {
  node_pin: string;
  seen: number;
  held: number | null;
  slot_limit: number | null;
  available: number | null;
};
type PanelNode = {
  node: string;
  seen: number | null;
  provider: 'claude';
  paused: boolean | null;
  held: number | null;
  limit: number | null;
  available: number | null;
};
type JobRow = {
  id: string;
  node_pin: string;
  role: unknown;
  state: 'queued' | 'granted' | 'finished' | 'refused' | 'failed';
};

// Called only after the controller authenticates the pin and validates the poll.
export function recordPoll(db: Database, pin: string, slots: Slots | null, seen = Date.now()): void {
  if (db.inTransaction) throw Error('Pull telemetry requires an independent transaction');
  db.transaction(() => {
    db.run(`CREATE TABLE IF NOT EXISTS panel_poll (
      node_pin TEXT PRIMARY KEY,
      seen INTEGER NOT NULL,
      held INTEGER,
      slot_limit INTEGER,
      available INTEGER
    ) STRICT`);
    db.run(`
      INSERT INTO panel_poll (node_pin, seen, held, slot_limit, available)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (node_pin) DO UPDATE SET
        seen = excluded.seen, held = excluded.held,
        slot_limit = excluded.slot_limit, available = excluded.available
      WHERE excluded.seen >= panel_poll.seen
    `, pin, seen, slots?.held ?? null, slots?.limit ?? null, slots?.available ?? null);
  }).immediate();
}

function redact(kind: 'node' | 'job', id: string): string {
  return createHash('sha256').update(`kinetic.panel.${kind}.v1:`).update(id).digest('hex').slice(0, 16);
}

function panelNode(pin: string, poll?: PollRow): PanelNode {
  const limit = poll?.slot_limit ?? null;
  return {
    node: redact('node', pin),
    seen: poll?.seen ?? null,
    provider: 'claude',
    paused: limit === null ? null : limit === 0,
    held: poll?.held ?? null,
    limit,
    available: poll?.available ?? null,
  };
}

function panelRole(role: unknown): 'code' | 'test' | 'review' | 'unknown' {
  return role === 'code' || role === 'test' || role === 'review' ? role : 'unknown';
}

export function snapshot(db: Database, now = Date.now()) {
  return db.transaction(() => {
    const tables = new Set(db.query<{ name: string }, []>(`
      SELECT name FROM sqlite_schema WHERE type = 'table'
      AND name IN ('panel_poll', 'node_dispatch', 'node_refusal', 'node_failure')
    `).all().map(row => row.name));

    const nodes = new Map<string, PanelNode>();
    if (tables.has('panel_poll')) {
      for (const poll of db.query<PollRow, []>(`
        SELECT node_pin, seen, held, slot_limit, available FROM panel_poll
      `).all()) {
        nodes.set(poll.node_pin, panelNode(poll.node_pin, poll));
      }
    }

    const failure = tables.has('node_failure')
      ? "WHEN EXISTS (SELECT 1 FROM node_failure WHERE id = d.id) THEN 'failed'" : '';
    const refusal = tables.has('node_refusal')
      ? "WHEN EXISTS (SELECT 1 FROM node_refusal WHERE id = d.id) THEN 'refused'" : '';
    const dispatches = tables.has('node_dispatch') ? db.query<JobRow, []>(`
      SELECT d.id, d.node_pin,
        CASE WHEN json_valid(d.task) THEN json_extract(d.task, '$.role') END AS role,
        CASE ${failure} ${refusal}
          WHEN d.state = 'pending' THEN 'granted'
          WHEN d.state = 'finished' THEN 'finished'
          ELSE 'queued'
        END AS state
      FROM node_dispatch AS d ORDER BY d.id
    `).all() : [];

    const jobs = dispatches.map(({ id, node_pin, role, state }) => {
      const node = nodes.get(node_pin) ?? panelNode(node_pin);
      nodes.set(node_pin, node);
      return { id: redact('job', id), node: node.node, role: panelRole(role), state };
    });

    return { now, nodes: [...nodes.values()].sort((a, b) => a.node.localeCompare(b.node)), jobs };
  })();
}
