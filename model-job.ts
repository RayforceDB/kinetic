import {Database} from 'bun:sqlite';
import {mkdirSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {assignment,verify} from './model';

export function modelJob(op:string,id:string,report?:string) {
  const task=assignment(id), prompt=JSON.stringify(task);
  if(!['reserve','status','submit'].includes(op) || (op==='submit')!==(report!==undefined)) throw Error('Invalid operation');
  if(op==='reserve')mkdirSync('.kinetic',{recursive:true,mode:0o700});
  const db=new Database('.kinetic/jobs.db',op==='status'?{readonly:true}:op==='reserve'?{create:true}:{readwrite:true});
  try {
    db.run('PRAGMA busy_timeout=5000');
    const tx=db.transaction(()=>{
      if(op==='reserve')db.run(`CREATE TABLE IF NOT EXISTS parser_jobs(id TEXT PRIMARY KEY, prompt TEXT NOT NULL, report TEXT, digest TEXT)`);
      const row=db.query<{prompt:string,report:string|null,digest:string|null},[string]>('SELECT prompt,report,digest FROM parser_jobs WHERE id=?').get(id);
      if(!row){
        if(op!=='reserve')throw Error('Missing reservation');
        db.run('INSERT INTO parser_jobs(id,prompt) VALUES(?,?)',id,prompt);
        return {created:true,task};
      }
      if(row.prompt!==prompt)throw Error('Assignment changed');
      if((row.report===null)!==(row.digest===null))throw Error('Incomplete receipt');
      if(row.report!==null && report!==undefined && report!==row.report)throw Error('Report conflict');
      const text=row.report??report;
      if(text===undefined)return {id,created:false,state:'unconfirmed'};
      const {cases}=verify(id,text);
      const digest=createHash('sha256').update(text).digest('hex');
      if(row.report===null)db.run('UPDATE parser_jobs SET report=?,digest=? WHERE id=?',text,digest,id);
      else if(row.digest!==digest)throw Error('Receipt mismatch');
      return {id,created:false,state:'verified',digest,cases:cases.length};
    });
    return op==='status'?tx():tx.immediate();
  } finally {db.close()}
}

if(import.meta.main){
  const [op,id,...extra]=Bun.argv.slice(2);
  if(extra.length)throw Error('Expected reserve, submit or status and job ID');
  const chunks:Uint8Array[]=[];
  if(op==='submit'){
    let size=0;
    for await(const chunk of Bun.stdin.stream()){
      if((size+=chunk.length)>4096)throw Error('Response too large');
      chunks.push(chunk);
    }
  }
  console.log(JSON.stringify(modelJob(op,id,op==='submit'?new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(Buffer.concat(chunks)):undefined)));
}
