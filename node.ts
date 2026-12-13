import { implement, review } from './example';
import { digest } from './protocol';

const { port, role, grant, persistent } = await Bun.stdin.json();
if (!Number.isInteger(port) || !['author','reviewer'].includes(role)) throw Error('Bad bootstrap');
async function request(body?: string) {
  const res = await fetch(`http://127.0.0.1:${port}/job`, {
    method: body ? 'POST' : 'GET', body, headers: { authorization: `Bearer ${grant}` },
    redirect: 'error', signal: AbortSignal.timeout(2000),
  });
  if (!res.ok) throw Error('Exchange failed');
  return res.json();
}
for (;;) {
  const offer = await request();
  if (offer.state === 'done') break;
  if (offer.state === 'waiting') { await Bun.sleep(25); continue; }
  if (offer.state !== 'ready' || offer.role !== role) throw Error('Wrong assignment');
  if (role === 'reviewer' && !review(offer.files, offer.mask)) throw Error('Rejected files');
  const value = role === 'author' ? implement(offer.mask) : digest(offer.files);
  await request(JSON.stringify({ job: offer.job, role, value, attempt: offer.attempt }));
  if (!persistent) break;
}
