import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Ledger } from './ledger';

export function capacity(args: string[], cwd = process.cwd()) {
  if (args.length > 1 || (args.length && !/^(?:[0-9]|[1-5][0-9]|6[0-4])$/.test(args[0]))) {
    throw Error('Expected slot limit 0-64');
  }
  const dir = join(cwd, '.kinetic');
  mkdirSync(dir, {recursive:true, mode:0o700});
  const db = new Ledger(join(dir,'jobs.db'));
  try {
    return db.decide(true, () => {
      if (args.length) db.setLimit(Number(args[0]));
      return db.capacity();
    });
  } finally { db.close(); }
}
if (import.meta.main) console.log(JSON.stringify(capacity(Bun.argv.slice(2))));
