import type {Database} from 'bun:sqlite';
import type {Credentials} from './tls-coordinator';
import {requestReport} from './tls-report';
import {identityPin} from './tls-attempt';
import {assignment,verify} from './model';
import {digest} from './protocol';

// A committed reservation consumes the only run grant, even if listening fails.
export function reportStatus(db:Database,id:string,certificate:string,controller:string){
 const binding=digest([assignment(id).input,identityPin(certificate),identityPin(controller)]);
 const row=db.query('SELECT binding,text,checksum FROM report_jobs WHERE id=?').get(id) as
  {binding:string,text:string|null,checksum:string|null}|null;
 if(!row||row.binding!==binding)throw Error('Missing or changed assignment');
 if(row.text===null&&row.checksum===null)return {state:'unconfirmed' as const};
 if(row.text===null||row.checksum!==digest([binding,row.text]))throw Error('Invalid receipt');
 verify(id,row.text);
 return {state:'verified' as const,text:row.text,checksum:row.checksum};
}

export async function collectReport(db:Database,host:Credentials,certificate:string,id:string,op:'run'|'lookup'){
 if(db.inTransaction)throw Error('Independent commit required');
 const controller=host.cert;
 const binding=digest([assignment(id).input,identityPin(certificate),identityPin(controller)]);
 const status=()=>reportStatus(db,id,certificate,controller);
 if(op==='run'){
  db.run('CREATE TABLE IF NOT EXISTS report_jobs(id TEXT PRIMARY KEY,binding TEXT NOT NULL,text TEXT,checksum TEXT)');
  if(!db.run('INSERT OR IGNORE INTO report_jobs(id,binding) VALUES (?,?)',id,binding).changes)throw Error('Already reserved');
 }else status();
 const {port,done}=await requestReport(host,certificate,id,op);
 return {port,done:done.then(text=>db.transaction(()=>{
  const prior=status();
  if(prior.state==='verified'){
   if(prior.text!==text)throw Error('Conflicting receipt');
   return prior;
  }
  db.run('UPDATE report_jobs SET text=?,checksum=? WHERE id=?',text,digest([binding,text]),id);
  return status();
 }).immediate())};
}
