import { maskByte } from "./example";
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { execute } from './demo';
import { Ledger, machine, InputConflict } from './ledger';
import { round } from './protocol';

// One shared local state directory. Only start may create state.
export async function local(args: string[], cwd = process.cwd(), launch = execute, beforeClaim?: (role: "author" | "reviewer") => Promise<void>) {
  const [op, job, stopped] = args;
  const mask = ["start","status"].includes(op) && args.length === 3 ? stopped : "ff";
  maskByte(mask);
  const retry = op === 'replace-stopped';
  if (retry ? args.length !== 3 || !/^[a-f0-9]{32}$/.test(job) || !/^[a-f0-9-]{36}$/.test(stopped) : (args.length !== 2 && !(["start","status"].includes(op) && args.length === 3)) || !['start','status','resume'].includes(op) || !/^[0-9a-f]{32}$/.test(job)) {
    throw Error('Expected start, status or resume and a 32-digit lowercase hex job ID');
  }
  const dir = join(cwd, '.kinetic');
  const path = join(dir, 'jobs.db');
  if (op === 'start') mkdirSync(dir, {recursive:true, mode:0o700});
  if (!existsSync(path) && op !== 'start') throw Error('No local ledger');
  const db = new Ledger(path, op === 'status');
  const decide = () => {
    if (op === "status" && args.length === 3 && db.mask(job) !== mask && db.claimed(job,"author")) throw new InputConflict(job,mask);
    if (op === "start") db.bind(job, mask);
    const status = round(job, db).status();
    db.current(job, "author");
    db.current(job, "reviewer");
    if (retry && status.state === 'verified') throw Error('Already verified');
    if (status.state === 'verified') return { job, nodes: [], ...status };
    const role = status.state === 'awaiting-author' ? 'author' : 'reviewer';
    if (retry) return {role, attempt: db.replaceStopped(job,role,stopped)} as const;
    if (db.claimed(job, role)) return { job, nodes: [], state: 'unconfirmed', role, attempt: db.current(job,role) };
    if (role === 'author' && op !== 'start') throw Error('No recorded author result');
    if (role === 'reviewer' && op !== 'resume') return { job, nodes: [], ...status };
    if (beforeClaim) return {wait:role} as const;
    const attempt = db.claim(job, role);
    if (!attempt) return { job, nodes: [], state: "busy", role };
    return {role, attempt} as const;
  };
  const decision = (() => {
    try { return db.decide(op !== 'status', decide); }
    finally { db.close(); }
  })();
  if ('wait' in decision) {
    await beforeClaim!(decision.wait);
    return local(args, cwd, launch);
  }
  if ('state' in decision) return decision;
  return launch(path, job, [decision.role], decision.attempt);
}

if (import.meta.main) await machine(() => local(Bun.argv.slice(2)));
