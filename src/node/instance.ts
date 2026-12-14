import {Database} from 'bun:sqlite';

// One running node per database. The lock is an exclusive SQLite transaction
// on a separate file, so the operating system releases it when the process
// exits for any reason, including SIGKILL. Read-only commands such as
// `kinetic status` do not take it.
export function acquireInstance(path:string):Database{
 const lock=new Database(path,{create:true});
 try{
  lock.run('PRAGMA busy_timeout=0');
  lock.run('PRAGMA locking_mode=EXCLUSIVE');
  lock.run('BEGIN EXCLUSIVE');
  lock.run('CREATE TABLE IF NOT EXISTS instance(pid INTEGER)');
 }catch(e){
  lock.close();
  if(/locked|busy/i.test(String((e as Error)?.message)))throw Error('running');
  throw e;
 }
 return lock;
}
