import { Database } from 'bun:sqlite';
import { devicePin } from './device-channel';
import { verifyOffline } from './offline-result';
import { pilotTask } from '../shared/pilot-task';
import raw from '../shared/offline-task.json';

const task = pilotTask(raw, 'claude');
import {checkProjectTask} from '../shared/project-packet';
import {checkResult} from '../shared/role-packet';
import {publicPacket} from './project-source';

type Assignment = {
  node_pin: string;
  task: string;
  state: 'queued' | 'pending' | 'finished';
  result: string | null;
};

/** Queue the device-channel pilot after both gateway handlers initialize the ledger. */
export function enqueueStandalonePilot(db: Database, publicKey: string) {return admit(db,publicKey,task)}

export async function enqueuePublic(db:Database, publicKey:string, selection:Parameters<typeof publicPacket>[0], expectedDigest:string){
  const {task:project}=await publicPacket(selection);
  if(project.digest!==expectedDigest)throw Error('Project packet changed');
  return admit(db,publicKey,project);
}
function admit(db:Database, publicKey:string, task:ReturnType<typeof pilotTask>){
  const packet=JSON.stringify(task), identity={id:task.id,digest:task.digest};
  if (db.inTransaction) throw Error('Pilot enqueue requires an independent transaction');
  return db.transaction(() => {
    if (!db.query('SELECT 1 FROM device_pair_keys WHERE public_key = ?').get(publicKey)) {
      return { ...identity, state: 'unapproved' as const };
    }

    const nodePin = devicePin(publicKey);
    const saved = db.query<Pick<Assignment, 'node_pin' | 'task'>, [string]>(
      'SELECT node_pin, task FROM node_dispatch WHERE id = ?',
    ).get(task.id);
    if (saved && (saved.node_pin !== nodePin || saved.task !== packet)) {
      return { ...identity, state: 'conflict' as const };
    }

    if (!saved) {
      // The generic enqueue owns its transaction. Write the assignment and
      // clock here so the approval check is inside the same write transaction.
      db.run(`
        INSERT INTO node_dispatch (id, node_pin, task, state) VALUES (?, ?, ?, 'queued')
      `, [task.id, nodePin, packet]);
      db.run(`
        INSERT INTO panel_clock (id, queued_at) VALUES (?, ?)
        ON CONFLICT (id) DO UPDATE SET queued_at = excluded.queued_at
        WHERE panel_clock.queued_at IS NULL
      `, [task.id, Date.now()]);
    }
    return { ...identity, nodePin, state: saved ? 'existing' as const : 'queued' as const };
  }).immediate();
}

type ReceiptRow = Assignment & {
  refused: string | null;
  refusal_digest: string | null;
  refusal_reason: string | null;
  failed: string | null;
  failure_digest: string | null;
  kind: 'exited' | 'not-started' | null;
};

/** Read the fixed assignment and verify its durable receipt without changing the ledger. */
export function verifyStandalonePilot(db: Database) {return inspect(db,task)}
export function verifyProject(db:Database, expected:unknown, digest:string, pin:string){
  const task=checkProjectTask(expected);
  if(task.digest!==digest||!/^[a-f0-9]{64}$/.test(pin))throw Error('Unexpected project binding');
  return inspect(db,task,pin);
}
// A read-only ledger last initialized before refusal reasons existed has no reason table.
function reasonColumn(db: Database) {
  return db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='node_refusal_reason'").get()
    ? '(SELECT reason FROM node_refusal_reason WHERE id = d.id)' : 'NULL';
}
export function inspectPart(db:Database,task:ReturnType<typeof pilotTask>,pin:string){
  if(task.role!=="review"||!task.instruction.startsWith('["kinetic.review-part.v1",')||!pin)throw Error("Expected pinned review part");
  return inspect(db,task,pin);
}
function inspect(db: Database,task:ReturnType<typeof pilotTask>,pin?:string) {
  const packet=JSON.stringify(task), identity={id:task.id,digest:task.digest};
  const row = db.query<ReceiptRow, [string]>(`
    SELECT d.node_pin, d.task, d.state, d.result,
      r.node_pin AS refused, r.digest AS refusal_digest, ${reasonColumn(db)} AS refusal_reason,
      f.node_pin AS failed, f.digest AS failure_digest, f.kind
    FROM node_dispatch AS d
    LEFT JOIN node_refusal AS r ON r.id = d.id
    LEFT JOIN node_failure AS f ON f.id = d.id
    WHERE d.id = ?
  `).get(task.id);
  if (!row) return { ...identity, state: 'missing' as const };
  if ((pin && row.node_pin!==pin)||row.task !== packet) return { ...identity, state: 'conflict' as const };

  const assignment = { ...identity, nodePin: row.node_pin };
  const invalid = { ...assignment, state: 'invalid' as const };
  if (row.refused !== null || row.failed !== null) {
    if (row.state !== 'pending' || (row.refused !== null && row.failed !== null)) return invalid;
    if (row.refused === row.node_pin && row.refusal_digest === task.digest) {
      // 'unreported': an older device, or the TLS pull path, gave no reason.
      const reason = row.refusal_reason ?? 'unreported';
      if (reason !== 'declined' && reason !== 'lost-grant' && reason !== 'unreported') return invalid;
      return { ...assignment, state: 'refused' as const, reason };
    }
    if (row.failed === row.node_pin && row.failure_digest === task.digest && row.kind !== null) {
      return { ...assignment, state: 'failed' as const, kind: row.kind };
    }
    return invalid;
  }
  if (row.state !== 'finished') return { ...assignment, state: row.state };
  if (row.result === null) return invalid;

  try {
    if(task.role!=='review'){
      const result=checkResult(task,JSON.parse(row.result));
      if(JSON.stringify(result)!==row.result)return invalid;
      return {...assignment,state:'proposal' as const,role:task.role,output:result.output};
    }
    // Keep the stored JSON intact so the verifier can detect duplicate fields.
    const envelope = JSON.parse(row.result);
    const fenced = typeof envelope?.output === "string" && /^```json\r?\n([\s\S]+)\r?\n```[ \t\r\n]*$/.exec(envelope.output);
    if (fenced) {
      const checked = checkResult(task,envelope);
      if (JSON.stringify(checked) !== row.result) return invalid;
      const raw = JSON.stringify({state:"finished",result:{...checked,output:fenced[1]}});
      const review = verifyOffline(task,task.digest,raw);
      return {...assignment,state:"verified" as const,...review};
    }
    const review = verifyOffline(task, task.digest, `{"state":"finished","result":${row.result}}`);
    return { ...assignment, state: 'verified' as const, ...review };
  } catch {
    return invalid;
  }
}

const exitCodes = {
  proposal: 4, existing: 0, verified: 0, unapproved: 2, conflict: 3, invalid: 4, missing: 5,
  pending: 6, refused: 7, failed: 8,
} as const;

function main(args: string[]) {
  const [command, path, key] = args;
  const enqueue = command === 'enqueue' && args.length === 3 && !!key;
  const verify = command === 'verify' && args.length === 2;
  if (!path || (!enqueue && !verify)) {
    console.error('Usage: bun src/coordinator/standalone-pilot.ts enqueue DB PUBLIC_KEY | verify DB');
    return 1;
  }
  try {
    using db = new Database(path, enqueue ? { readwrite: true, create: false } : { readonly: true });
    db.run('PRAGMA busy_timeout = 2000');
    const result = enqueue ? enqueueStandalonePilot(db, key) : verifyStandalonePilot(db);
    console.log(JSON.stringify(result));
    if (result.state === 'queued') return enqueue ? 0 : 6;
    return exitCodes[result.state];
  } catch {
    console.log(JSON.stringify({ state: 'error' }));
    return 1;
  }
}

if (import.meta.main) process.exitCode = main(Bun.argv.slice(2));
