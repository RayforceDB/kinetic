import { local } from './local';

// A slot covers one job through review. Never refill a slot by timing out a claim.
export async function batch(args: string[], run = local) {
  const [width, ...jobs] = args;
  if (!/^[1-8]$/.test(width) || jobs.length < 1 || jobs.length > 64 ||
      new Set(jobs).size !== jobs.length || jobs.some(job => !/^[0-9a-f]{32}$/.test(job))) {
    throw Error('Expected parallelism 1-8 and 1-64 distinct lowercase hex job IDs');
  }
  const results: unknown[] = new Array(jobs.length);
  let next = 0;
  async function lane() {
    while (next < jobs.length) {
      const index = next++;
      const job = jobs[index];
      try {
        const author = await run(['start', job]);
        if (author.state !== 'awaiting-review') {
          results[index] = author;
          continue;
        }
        const review = await run(['resume', job]);
        results[index] = {...review, nodes: [...author.nodes, ...review.nodes]};
      } catch (error) {
        results[index] = { job, state: 'error', message: String(error) };
      }
    }
  }
  await Promise.all(Array.from({length: Math.min(Number(width), jobs.length)}, lane));
  return results;
}

if (import.meta.main) {
  const results = await batch(Bun.argv.slice(2));
  console.log(JSON.stringify(results));
  if (results.some((r: any) => r.state !== 'verified')) process.exitCode = 1;
}
