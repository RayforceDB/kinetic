import {Database} from 'bun:sqlite';

// One local database per worker pool. No policy fields come from the network.
export function pool(db:Database){
 db.run('PRAGMA busy_timeout=2000');
 db.run('CREATE TABLE IF NOT EXISTS policy(id INTEGER PRIMARY KEY CHECK(id=1), slots INTEGER NOT NULL)');
 db.run('CREATE TABLE IF NOT EXISTS active(attempt TEXT PRIMARY KEY)');
 db.run('INSERT OR IGNORE INTO policy VALUES(1,1)');
 function status(){
  const row=db.query('SELECT slots,(SELECT count(*) FROM active) AS used FROM policy WHERE id=1').get() as {slots:number,used:number};
  if(!row||!Number.isInteger(row.slots)||row.slots<0||row.slots>64)throw Error('Invalid local limit');
  return row;
 }
 return {status,set(slots:number){
  if(!Number.isInteger(slots)||slots<0||slots>64)throw Error('Invalid local limit');
  db.run('UPDATE policy SET slots=? WHERE id=1',slots);
 },claim(attempt:string){
  if(!db.inTransaction)throw Error('Transaction required');
  const {slots,used}=status();
  if(used>=slots)throw Error('Local capacity unavailable');
  db.run('INSERT INTO active VALUES(?)',attempt);
 },finish(attempt:string){
  if(!db.inTransaction||db.run('DELETE FROM active WHERE attempt=?',attempt).changes!==1)throw Error('Missing local claim');
 }};
}
if(import.meta.main){
 const args=process.argv.slice(2);
 if(args.length>1||args.length&&!/^(0|[1-9][0-9]?)$/.test(args[0]))throw Error('Expected optional limit 0..64');
 const db=new Database('results.db');
 try{const local=pool(db);if(args.length)local.set(Number(args[0]));console.log(JSON.stringify(local.status()))}finally{db.close()}
}
