import {join} from 'node:path';
import {batch} from './batch';
import {Ledger, machine} from './ledger';
import {round, type Role} from './protocol';

// One outstanding assignment at a time; each role keeps its own outbound node.
export async function session(items: string[], cwd = process.cwd(), afterResult?: (role: Role, child: Bun.Subprocess) => Promise<void>) {
  const roles = new Map<string,Role>();
  const children = new Map<Role,Bun.Subprocess>();
  type Pending = {role:Role, attempt:string, task:ReturnType<typeof round>, done:ReturnType<typeof Promise.withResolvers<void>>};
  let pending: Pending | undefined;
  let closing = false;
  let waiting: {role:Role, ready:ReturnType<typeof Promise.withResolvers<void>>, assigned:ReturnType<typeof Promise.withResolvers<void>>} | undefined;
  async function beforeClaim(role:Role) {
    const child = worker(role);
    const gate = {role,ready:Promise.withResolvers<void>(),assigned:Promise.withResolvers<void>()};
    waiting = gate;
    await Promise.race([gate.ready.promise,child.exited.then(()=>{throw Error('Node disconnected before claim')})]);
    // Let local recheck the ledger and publish pending before answering this poll.
    setImmediate(()=>gate.assigned.resolve());
  }
  const server = Bun.serve({
    hostname:'127.0.0.1', port:0, maxRequestBodySize:8192,
    async fetch(req) {
      const role = roles.get(req.headers.get('authorization') ?? '');
      if (!role || new URL(req.url).pathname !== '/job') return new Response(null,{status:403});
      if (req.method === 'GET' && waiting?.role === role) {
        const gate = waiting;
        waiting = undefined;
        gate.ready.resolve();
        await gate.assigned.promise;
      }
      const slot = pending;
      try {
        if (req.method === 'GET') {
          if (closing) return Response.json({state:'done'});
          if (!slot || slot.role !== role) return Response.json({state:'waiting'});
          return Response.json({...slot.task.offer(role),attempt:slot.attempt});
        }
        if (req.method !== 'POST' || !slot || slot.role !== role) return new Response(null,{status:409});
        const body = await req.json();
        if (pending !== slot || body.attempt !== slot.attempt) return new Response(null,{status:409});
        const receipt = slot.task.record(role,body);
        slot.done.resolve();
        return Response.json(receipt);
      } catch { return new Response(null,{status:409}); }
    },
  });
  function worker(role:Role) {
    const existing = children.get(role);
    if (existing) return existing;
    const grant = crypto.randomUUID();
    roles.set(`Bearer ${grant}`,role);
    const child = Bun.spawn([process.execPath,join(import.meta.dir,'node.ts')],{
      cwd,env:{},timeout:30000,
      stdin:Buffer.from(JSON.stringify({port:server.port,role,grant,persistent:true})),
    });
    children.set(role,child);
    return child;
  }
  try {
    return await batch(['1',...items],cwd,async(path,job,[role],attempt)=>{
      if (!attempt || pending) throw Error('Invalid session assignment');
      const db = new Ledger(path);
      try {
        const child = worker(role);
        const task = round(job,db,attempt);
        const done = Promise.withResolvers<void>();
        pending = {role,attempt,task,done};
        await Promise.race([done.promise,child.exited.then(()=>{throw Error('Node disconnected')})]);
        await afterResult?.(role, child);
        return {job,nodes:[child.pid],...task.status()};
      } finally { pending=undefined; db.close(); }
    },beforeClaim);
  } finally {
    closing=true;
    await Promise.all([...children.values()].map(child=>child.exited));
    server.stop(true);
  }
}
if (import.meta.main) await machine(async()=>{
  const rows = await session(Bun.argv.slice(2));
  if (rows.some((r:any)=>r.state!=='verified')) process.exitCode=1;
  return rows;
});
