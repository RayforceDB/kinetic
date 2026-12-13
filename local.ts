import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { execute } from './demo';
import { Ledger } from './ledger';
import { round } from './protocol';

// A single operator, one local state directory. Only start may create state.
export async function local(args: string[]) {
  const [op, job] = args;
  if (args.length !== 2 || !['start','status','resume'].includes(op) || !/^[0-9a-f]{32}$/.test(job)) {
    throw Error('Expected start, status or resume and a 32-digit lowercase hex job ID');
  }
  const dir = join(process.cwd(), '.kinetic');
  const path = join(dir, 'jobs.db');
  if (op === 'start') mkdirSync(dir, {recursive:true, mode:0o700});
  if (!existsSync(path) && op !== 'start') throw Error('No local ledger');
  const db = new Ledger(path, op !== 'start');
  try {
    const state = round(job, db).status();
    if (state.state !== 'awaiting-author') {
      if (op !== 'resume' || state.state === 'verified') return {job, nodes:[], ...state};
    } else if (op !== 'start') throw Error('No recorded author result');
  } finally { db.close(); }
  return execute(path, job, [op === 'start' ? 'author' : 'reviewer']);
}

if (import.meta.main) console.log(JSON.stringify(await local(Bun.argv.slice(2))));
