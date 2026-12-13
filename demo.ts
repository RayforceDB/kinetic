import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from './ledger';
import { round, type Role } from './protocol';

export async function demo() {
  const dir = mkdtempSync(join(tmpdir(), 'kinetic-'));
  const path = join(dir, 'results.db');
  const job = crypto.randomUUID();
  const db = new Ledger(path);
  const coordinator = round(job, db);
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
    for (const role of ['reviewer', 'author'] as const) {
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
      if (status.state !== 'verified') throw Error('Incomplete round');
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
