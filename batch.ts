import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {Ledger, machine} from './ledger';
import {execute} from './demo';
import { local } from './local';

// A slot covers one job through review. Never refill a slot by timing out a claim.
export async function batch(args: string[], cwd = process.cwd(), launch = execute, beforeClaim?: Parameters<typeof local>[3]) {
  const [width, ...items] = args;
  const jobs = items.map(item => item.split(':')[0]);
  const masks = items.map(item => item.split(':')[1] ?? 'ff');
  if (!/^[1-8]$/.test(width) || jobs.length < 1 || jobs.length > 64 ||
      new Set(jobs).size !== jobs.length || items.some(item => !/^[0-9a-f]{32}(?::[0-9a-f]{2})?$/.test(item))) {
    throw Error('Expected parallelism 1-8 and 1-64 distinct lowercase hex job IDs');
  }
  // Bind the entire list before opening a slot, including delayed jobs.
  const dir = join(cwd,'.kinetic');
  mkdirSync(dir,{recursive:true,mode:0o700});
  const db = new Ledger(join(dir,'jobs.db'));
  try {
    db.decide(true, () => jobs.forEach((job,i) => db.bind(job,masks[i])));
  } finally { db.close(); }
  const results: unknown[] = new Array(jobs.length);
  let next = 0;
  async function lane() {
    while (next < jobs.length) {
      const index = next++;
      const job = jobs[index];
      try {
        const author = await local(['start', job, masks[index]], cwd, launch, beforeClaim);
        if (author.state !== 'awaiting-review') {
          results[index] = author;
          continue;
        }
        const review = await local(['resume', job], cwd, launch, beforeClaim);
        results[index] = {...review, nodes: [...author.nodes, ...review.nodes]};
      } catch (error) {
        results[index] = { job, state: 'error', message: String(error) };
      }
    }
  }
  await Promise.all(Array.from({length: Math.min(Number(width), jobs.length)}, lane));
  return results;
}

if (import.meta.main) await machine(async () => {
  const results = await batch(Bun.argv.slice(2));
  if (results.some((r: any) => r.state !== 'verified')) process.exitCode = 1;
  return results;
});
