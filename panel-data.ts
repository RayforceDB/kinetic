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
  base: unknown;
  state: 'queued' | 'granted' | 'finished' | 'refused' | 'failed';
  task_key: string | null;
};
type TaskRow = {
  task_key: string;
  title: string;
  description: string;
  outcome: string | null;
};
type PanelTask = Omit<TaskRow, 'task_key'> & { runs: string[] };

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

// Display text is supplied by the operator. Updates add links and keep existing ones.
export function describeTask(
  db: Database, taskKey: string, title: string, description: string, outcome: string | null, runIds: string[],
): void {
  db.transaction(() => {
    db.run(`CREATE TABLE IF NOT EXISTS panel_task (
      task_key TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      outcome TEXT
    ) STRICT`);
    db.run(`CREATE TABLE IF NOT EXISTS panel_task_run (
      run_id TEXT PRIMARY KEY REFERENCES node_dispatch(id),
      task_key TEXT NOT NULL REFERENCES panel_task(task_key)
    ) STRICT`);
    db.run(`
      INSERT INTO panel_task (task_key, title, description, outcome) VALUES (?, ?, ?, ?)
      ON CONFLICT (task_key) DO UPDATE SET
        title = excluded.title, description = excluded.description, outcome = excluded.outcome
    `, taskKey, title, description, outcome);

    if (runIds.length === 0) return;
    if (!db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'node_dispatch'").get()) {
      throw Error('Unknown dispatch ID');
    }

    const findRun = db.query<{ task_key: string | null }, [string]>(`
      SELECT r.task_key FROM node_dispatch AS d
      LEFT JOIN panel_task_run AS r ON r.run_id = d.id
      WHERE d.id = ?
    `);
    const linkRun = db.query('INSERT INTO panel_task_run (run_id, task_key) VALUES (?, ?)');
    for (const id of runIds) {
      const run = findRun.get(id);
      if (!run) throw Error('Unknown dispatch ID');
      if (run.task_key === null) linkRun.run(id, taskKey);
      else if (run.task_key !== taskKey) throw Error('Dispatch is already linked to another task');
    }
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
      AND name IN ('panel_poll', 'panel_task', 'panel_task_run', 'node_dispatch', 'node_refusal', 'node_failure')
    `).all().map(row => row.name));

    const nodes = new Map<string, PanelNode>();
    if (tables.has('panel_poll')) {
      for (const poll of db.query<PollRow, []>(`
        SELECT node_pin, seen, held, slot_limit, available FROM panel_poll
      `).all()) {
        nodes.set(poll.node_pin, panelNode(poll.node_pin, poll));
      }
    }

    const described = new Map<string, PanelTask>();
    if (tables.has('panel_task')) {
      for (const { task_key, title, description, outcome } of db.query<TaskRow, []>(`
        SELECT task_key, title, description, outcome FROM panel_task ORDER BY task_key
      `).all()) {
        described.set(task_key, { title, description, outcome, runs: [] });
      }
    }

    const failure = tables.has('node_failure')
      ? "WHEN EXISTS (SELECT 1 FROM node_failure WHERE id = d.id) THEN 'failed'" : '';
    const refusal = tables.has('node_refusal')
      ? "WHEN EXISTS (SELECT 1 FROM node_refusal WHERE id = d.id) THEN 'refused'" : '';
    const hasLinks = tables.has('panel_task_run');
    const dispatches = tables.has('node_dispatch') ? db.query<JobRow, []>(`
      SELECT d.id, d.node_pin, ${hasLinks ? 'r.task_key' : 'NULL'} AS task_key,
        CASE WHEN json_valid(d.task) THEN json_extract(d.task, '$.role') END AS role,
        CASE WHEN json_valid(d.task) THEN json_extract(d.task, '$.base') END AS base,
        CASE ${failure} ${refusal}
          WHEN d.state = 'pending' THEN 'granted'
          WHEN d.state = 'finished' THEN 'finished'
          ELSE 'queued'
        END AS state
      FROM node_dispatch AS d
      ${hasLinks ? 'LEFT JOIN panel_task_run AS r ON r.run_id = d.id' : ''}
      ORDER BY d.id
    `).all() : [];

    const tasks = [...described.values()];
    const jobs = dispatches.map(({ id, node_pin, role, base, state, task_key }) => {
      const node = nodes.get(node_pin) ?? panelNode(node_pin);
      nodes.set(node_pin, node);
      const job = { id: redact('job', id), node: node.node, role: panelRole(role), state };
      const task = task_key === null ? undefined : described.get(task_key);
      if (task) {
        task.runs.push(job.id);
      } else {
        const baseLabel = typeof base === 'string' && base.length === 40 && !/[^0-9a-f]/.test(base)
          ? ` on base ${base.slice(0, 7)}` : '';
        tasks.push({
          title: `${job.role} run`, description: `Dispatch ${job.state}${baseLabel}.`,
          outcome: null, runs: [job.id],
        });
      }
      return job;
    });

    return { now, nodes: [...nodes.values()].sort((a, b) => a.node.localeCompare(b.node)), jobs, tasks };
  })();
}
