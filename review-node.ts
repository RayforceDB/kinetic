import {connect} from 'node:tls';
import type {Database} from 'bun:sqlite';
import {identityPin} from './tls-attempt';
import {listen,type Credentials} from './tls-coordinator';
import {receive} from './tls-node';
import {checkJob,checkReport} from './review-packet';
import {admit,finish,lookup} from './review-ledger';

type Job=ReturnType<typeof checkJob>;
type Local={key:string,cert:string,controller:string,limit:number,digest:string};
// One pinned controller per local ledger. Allow six bytes per escaped diff byte plus the envelope.
const maxReviewFrame=400*1024;
function line(value:unknown){
 const s=JSON.stringify(value)+'\n';
 if(Buffer.byteLength(s)>maxReviewFrame)throw Error('Review frame too large');
 return s;
}
export function offer(host:Credentials,node:string,input:Job,op:'run'|'lookup'){
 const job=checkJob(input),pin=identityPin(node),request=line({op,job});
 return listen(host,async(socket,peer)=>{
  if(identityPin(peer)!==pin)throw Error('Unexpected reviewer');
  const pending=receive(socket,maxReviewFrame);
  socket.write(request);
  const answer=await pending;
  if(answer?.pending===job.digest&&Object.keys(answer).length===1)return null;
  return checkReport(job,answer);
 });
}
export async function visit(db:Database,local:Local,port:number,provider:(job:Readonly<Job>)=>Promise<unknown>){
 const {key,cert,controller,digest,limit}=local;
 const socket=connect({host:'127.0.0.1',port,key,cert,ca:controller,servername:'localhost',rejectUnauthorized:true});
 let launch:Job|undefined;
 try{
  const msg=await receive(socket,maxReviewFrame);
  if(!socket.authorized||identityPin(socket.getPeerCertificate().raw)!==identityPin(controller))throw Error('Unexpected controller');
  const job=Object.freeze(checkJob(msg.job));
  if(job.digest!==digest||Object.keys(msg).length!==2||!['run','lookup'].includes(msg.op))throw Error('Unexpected assignment');
  if(msg.op==='run'&&admit(db,job.id,digest,limit).created)launch=job;
  const saved=lookup(db,job.id,digest);
  if(!saved)throw Error('No matching admission');
  socket.end(line(saved.report===null?{pending:digest}:checkReport(job,JSON.parse(saved.report))));
 }catch(e){socket.destroy();throw e}
 if(launch){
  const report=checkReport(launch,await provider(launch));
  line(report);
  finish(db,launch.id,digest,JSON.stringify(report));
 }
}
