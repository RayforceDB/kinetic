import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { execute } from './demo';
import { Ledger } from './ledger';
import { round } from './protocol';

// One shared local state directory. Only start may create state.
export async function local(args: string[], cwd = process.cwd(), launch = execute) {
  const [op, job] = args;
  if (args.length !== 2 || !['start','status','resume'].includes(op) || !/^[0-9a-f]{32}$/.test(job)) {
    throw Error('Expected start, status or resume and a 32-digit lowercase hex job ID');
  }
  const dir = join(cwd, '.kinetic');
  const path = join(dir, 'jobs.db');
  if (op === 'start') mkdirSync(dir, {recursive:true, mode:0o700});
  if (!existsSync(path) && op !== 'start') throw Error('No local ledger');
  const db = new Ledger(path, op === 'status');
  const decide = () => {
    const status = round(job, db).status();
    if (status.state === 'verified') return { job, nodes: [], ...status };
    const role = status.state === 'awaiting-author' ? 'author' : 'reviewer';
    if (db.claimed(job, role)) return { job, nodes: [], state: 'unconfirmed', role };
    if (role === 'author' && op !== 'start') throw Error('No recorded author result');
    if (role === 'reviewer' && op !== 'resume') return { job, nodes: [], ...status };
    if (!db.claim(job, role)) return { job, nodes: [], state: "busy", role };
    return role;
  };
  const decision = (() => {
    try { return db.decide(op !== 'status', decide); }
    finally { db.close(); }
  })();
  if (typeof decision !== 'string') return decision;
  return launch(path, job, [decision]);
}

if (import.meta.main) console.log(JSON.stringify(await local(Bun.argv.slice(2))));
