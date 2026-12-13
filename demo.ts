import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from './ledger';
import { round, type Role } from './protocol';

export async function demo() {
  const dir = mkdtempSync(join(tmpdir(), 'kinetic-'));
  const path = join(dir, 'results.db');
  try { return await execute(path, crypto.randomUUID(), ['reviewer','author']); }
  finally { rmSync(dir, {recursive:true, force:true}); }
}

export async function execute(path: string, job: string, roles: Role[], attempt?: string) {
  const db = new Ledger(path);
  const dir = mkdtempSync(join(tmpdir(), 'kinetic-node-'));
  const coordinator = round(job, db, attempt);
  const grants = new Map<string, Role>();
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0, maxRequestBodySize: 8192,
    async fetch(req) {
      const role = grants.get(req.headers.get('authorization') ?? '');
      if (!role || new URL(req.url).pathname !== '/job') return new Response(null, {status:403});
      try {
        if (req.method === 'GET') return Response.json(coordinator.offer(role));
        if (req.method === 'POST') return Response.json(coordinator.record(role, await req.json()));
        return new Response(null, {status:405});
      } catch { return new Response(null, {status:409}); }
    },
  });
  const children: Bun.Subprocess[] = [];
  try {
    for (const role of roles) {
      const grant = crypto.randomUUID();
      grants.set(`Bearer ${grant}`, role);
      children.push(Bun.spawn([process.execPath, join(import.meta.dir, 'node.ts')], {
        cwd: dir, env: {}, timeout: 5000,
        stdin: Buffer.from(JSON.stringify({ port: server.port, role, grant })),
      }));
    }
    const codes = await Promise.all(children.map(c => c.exited));
    if (codes.some(code => code !== 0)) throw Error('Node failed');
    const replay = new Ledger(path);
    try {
      const status = round(job, replay).status();
      if (status.state !== (roles.includes('reviewer') ? 'verified' : 'awaiting-review')) throw Error('Incomplete round');
      return { job, nodes: children.map(c => c.pid), ...status };
    } finally { replay.close(); }
  } finally {
    for (const c of children) if (c.exitCode === null) c.kill();
    server.stop(true);
    db.close();
    rmSync(dir, {recursive:true, force:true});
  }
}
if (import.meta.main) console.log(JSON.stringify(await demo()));
