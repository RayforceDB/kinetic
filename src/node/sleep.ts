import {existsSync,readdirSync,rmSync} from 'node:fs';
import {isAbsolute,join,relative} from 'node:path';
import {le} from './rdb';
import type {Rdb} from './rdb';
import {agentHome,isAgentName,type AgentName} from './harness';

// An agent that handed in its work sleeps (HUB.md, Participants): what stays is its CLI's session, no process, slot or
// checkout. When the next round of the same draft comes to this node (task.assign resume), the agent is woken in the same
// session and at the same path, and remembers what it did and why. A session is kept SLEEP_MS, at most SLEEP_MOST of them.

export const SLEEP_MS=5*86400_000,SLEEP_MOST=100;
export type Asleep={task:string,repo:string,agent:AgentName,session:string,dir:string,at:number};

export function sleep(db:Rdb,work:string,state:string,s:Omit<Asleep,'at'>,now:number){
 // An id from the CLI's own output: nothing but an id goes on a command line later.
 if(!/^[A-Za-z0-9_-]{8,128}$/.test(s.session)||s.session.startsWith('-'))return;
 db.upsert('sleeping',{...s,at:now},['repo','agent','session','dir','at']);
 tidy(db,work,state,now);
}
/** The session of a task this node ran, when it may still be gone on with. */
export function asleep(db:Rdb,work:string,a:{repo:string,resume?:string},now:number):Asleep|null{
 const r=a.resume===undefined?null:db.get<Asleep>('sleeping',{task:a.resume,repo:a.repo});
 return r&&isAgentName(r.agent)&&now-r.at<SLEEP_MS&&inside(work,r.dir)?r:null;
}
const inside=(work:string,dir:string)=>{const p=relative(work,dir);return isAbsolute(dir)&&!!p&&!p.startsWith('..')&&!p.includes('/')};
/** Forgets a session once its agent was woken (the new round's takes its place) or its time is over. */
export function forget(db:Rdb,task:string){db.delete('sleeping',{task})}
/** Removes what Codex kept of a session nobody will go on with: it keeps a thread only when asked to (harness/codex.ts), so
 * what was asked for is removed here, files named after it alone. */
export function drop(db:Rdb,state:string,agent:AgentName,session:string){
 if(agent==='codex'&&/^[A-Za-z0-9_-]{8,128}$/.test(session)&&!db.exists('sleeping',{session}))removeNamed(join(agentHome('codex',state),'sessions'),session);
}
export function tidy(db:Rdb,work:string,state:string,now:number){
 const over=[...db.find<Asleep>('sleeping',{at:le(now-SLEEP_MS)}),...db.find<Asleep>('sleeping',{},{order:[['at','desc']]}).slice(SLEEP_MOST)];
 for(const r of over){
  forget(db,r.task);
  drop(db,state,r.agent,r.session);
 }
}
function removeNamed(dir:string,id:string){
 if(!existsSync(dir))return;
 try{for(const f of readdirSync(dir,{recursive:true}) as string[])if(f.endsWith(`${id}.jsonl`))rmSync(join(dir,f),{force:true})}catch{}
}
