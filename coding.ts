import {Database} from 'bun:sqlite';
import {mkdirSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {snapshot,inspect} from './snapshot';

const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
function actor(name:string){
  if(typeof name!=='string'||!/^[a-z][a-z0-9-]{0,47}$/.test(name))throw Error('Invalid participant');
  return name;
}
function assignment(id:string,args:string[]){
  const [author,base,...paths]=args;
  return {id,author:actor(author),...snapshot('.',base,paths)};
}
function proposal(a:ReturnType<typeof assignment>,head:string){
  return inspect('.',a.base,a.paths,a.binding,head);
}
function review(a:ReturnType<typeof assignment>,p:ReturnType<typeof proposal>,args:string[]){
  const [reviewer,head,digest,verdict,report]=args;
  if(args.length!==5||actor(reviewer)===a.author||head!==p.head||digest!==p.digest||
    !['PASS','FAIL'].includes(verdict)||!report?.trim()||Buffer.byteLength(report)>4096)throw Error('Review mismatch');
  return {reviewer,head,digest,verdict,report};
}

type Row={body:string,pin:string};
export function coding([op,id,...args]:string[]){
  const stages=['assign','submit','review'];
  if(!/^[a-f0-9]{32}$/.test(id)||(!stages.includes(op)&&op!=='status')||
    (op==='status'&&args.length)||(op==='submit'&&args.length!==1))throw Error('Invalid coding request');
  if(op==='assign')mkdirSync('.kinetic',{recursive:true,mode:0o700});
  const db=new Database('.kinetic/jobs.db',op==='status'?{readonly:true}:op==='assign'?{create:true}:{readwrite:true});
  try {
    db.run('PRAGMA busy_timeout=5000');
    const tx=db.transaction(()=>{
      if(op==='assign')db.run('CREATE TABLE IF NOT EXISTS coding(id TEXT PRIMARY KEY,body TEXT NOT NULL,pin TEXT NOT NULL)');
      const row=db.query<Row,[string]>('SELECT body,pin FROM coding WHERE id=?').get(id);
      if(!row&&op!=='assign')throw Error('Unknown assignment');
      if(row&&row.pin!==hash(row.body))throw Error('Damaged coding evidence');
      const history:string[][]=row?JSON.parse(row.body):[];
      if(row&&(!Array.isArray(history)||!history.length||history.length>3))throw Error('Invalid history');
      const index=stages.indexOf(op);
      if(index>history.length)throw Error('Missing prerequisite');
      const created=index===history.length;
      if(created)history.push(args);
      else if(index>=0&&JSON.stringify(args)!==JSON.stringify(history[index]))throw Error('Conflicting retry');
      const a=assignment(id,history[0]);
      const p=history[1]?proposal(a,history[1][0]):undefined;
      const r=p&&history[2]?review(a,p,history[2]):undefined;
      const body=JSON.stringify(history);
      if(created)db.run('INSERT OR REPLACE INTO coding VALUES(?,?,?)',id,body,hash(body));
      return {created,assignment:a,proposal:p,review:r,state:r?r.verdict:p?'submitted':'assigned'};
    });
    return op==='status'?tx():tx.immediate();
  } finally {db.close()}
}
if(import.meta.main)console.log(JSON.stringify(coding(Bun.argv.slice(2))));
