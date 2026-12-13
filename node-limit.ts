import {Database} from 'bun:sqlite';

// One local database per worker pool. No policy fields come from the network.
export function pool(db:Database){
 db.run('PRAGMA busy_timeout=2000');
 db.run('CREATE TABLE IF NOT EXISTS policy(id INTEGER PRIMARY KEY CHECK(id=1), slots INTEGER NOT NULL)');
 db.run('CREATE TABLE IF NOT EXISTS active(attempt TEXT PRIMARY KEY)');
 db.run('CREATE TABLE IF NOT EXISTS stopped(attempt TEXT PRIMARY KEY)');
 db.run('INSERT OR IGNORE INTO policy VALUES(1,1)');
 const status=()=>readCapacity(db);
 const releaseStopped=db.transaction((attempt:string)=>{
  if(db.query('SELECT 1 FROM stopped WHERE attempt=?').get(attempt))return false;
  if(db.run('DELETE FROM active WHERE attempt=?',attempt).changes!==1)throw Error('Not active');
  db.run('INSERT INTO stopped VALUES(?)',attempt);
  return true;
 });
 return {status,releaseStopped:(attempt:string)=>releaseStopped.immediate(attempt),set(slots:number){
  if(!Number.isInteger(slots)||slots<0||slots>64)throw Error('Invalid local limit');
  db.run('UPDATE policy SET slots=? WHERE id=1',slots);
 },claim(attempt:string){
  if(!db.inTransaction)throw Error('Transaction required');
  if(db.query('SELECT 1 FROM stopped WHERE attempt=?').get(attempt))throw Error('Stopped attempt');
  const {slots,used}=status();
  if(db.query('SELECT 1 FROM active WHERE attempt=?').get(attempt))throw Error('Already active');
  if(used>=slots)return false;
  db.run('INSERT INTO active VALUES(?)',attempt);
  return true;
 },finish(attempt:string){
  if(!db.inTransaction||db.run('DELETE FROM active WHERE attempt=?',attempt).changes!==1)throw Error('Missing local claim');
 }};
}
if(import.meta.main){
 const args=process.argv.slice(2);
 const release=args.length===2&&args[0]==='release-stopped'&&/^(?:[a-f0-9-]{36}|parser:[a-f0-9]{32})$/.test(args[1]);
 if(!release&&(args.length>1||args.length&&!/^(0|[1-9][0-9]?)$/.test(args[0])))throw Error('Expected optional limit 0..64');
 const db=new Database('results.db');
 try{
  const local=pool(db);
  if(release)console.log(JSON.stringify({released:local.releaseStopped(args[1]),...local.status()}));
  else{
   if(args.length)local.set(Number(args[0]));
   console.log(JSON.stringify({...local.status(),active:db.query('SELECT attempt FROM active ORDER BY attempt').all()}));
  }
 }finally{db.close()}
}

export function readCapacity(db:Database){
  const row=db.query('SELECT slots,(SELECT count(*) FROM active) AS used FROM policy WHERE id=1').get() as {slots:number,used:number};
  if(!row||!Number.isInteger(row.slots)||row.slots<0||row.slots>64)throw Error('Invalid local limit');
  return row;
 }
