import {Database} from 'bun:sqlite';
import {chmodSync,existsSync,renameSync,rmSync,statSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {userVersion} from './schema';

// A consistent copy of a live hub database. VACUUM INTO reads one snapshot
// while the hub keeps writing, and the copy is compact and needs no -wal file.
// The copy is written beside the target and renamed only after it checks out,
// so a target that exists is always a whole backup.
export function backup(db:Database,target:string):{bytes:number,version:number}{
 if(existsSync(target))throw Error(`${target} already exists`);
 const partial=`${target}.partial-${randomBytes(4).toString('hex')}`;
 try{
  db.run('VACUUM INTO ?',[partial]);
  chmodSync(partial,0o600);
  const copy=new Database(partial,{readonly:true});
  let version:number;
  try{
   const check=copy.query<{quick_check:string},[]>('PRAGMA quick_check').get()?.quick_check;
   if(check!=='ok')throw Error(`Backup failed its integrity check: ${check}`);
   version=userVersion(copy);
  }finally{copy.close()}
  renameSync(partial,target);
  return {bytes:statSync(target).size,version};
 }finally{rmSync(partial,{force:true})}
}
