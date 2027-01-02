import type {HubEvent} from './store';
import type {Watched} from '../shared/bus';

// What a client has on its screen stays current (HUB.md, Live answers): it names the reads it shows (watch), and the hub
// says when one of them may have another answer (stale). Only that; the client asks again, and sees what it may see.
// A read that watches nothing here would go stale unseen: live.test.ts holds the board's reads against this table.

/** An event, and where it belongs as far as it says: lowercase repository, item, task. */
export type Touch={type:string,subject:string,data:any,repo:string|null,number:number|null,task:number|null};
type Params=Record<string,unknown>;
type Read={touches(e:Touch,p:Params):boolean,
 /** At most once in so many ms: what the answer costs the hub, and how soon anybody would notice. */
 every:number};

const of=(...families:string[])=>{const s=new Set(families);return (e:Touch)=>s.has(e.type.slice(0,e.type.indexOf('.')))};
const lower=(v:unknown)=>typeof v==='string'?v.toLowerCase():null;
/** Of the project asked about, or of none named. */
const here=(e:Touch,p:Params)=>!p.repo||e.repo===null||e.repo===lower(p.repo);
const item=(e:Touch,p:Params)=>here(e,p)&&(e.number===null||e.number===p.number);
const moves=new Set(['task.opened','task.started','task.released','task.waiting','task.resumed','task.done','task.abandoned','task.cancelled','task.superseded','task.reopened','task.stale','task.published','task.publish_failed']);
const moved=(e:Touch)=>moves.has(e.type);
// Whether writers wait for a readiness record there (readiness.ts).
const confirmed=(e:Touch)=>e.type==='project.setting'&&e.data?.key==='readiness';
const github=(e:Touch)=>e.type==='project.items';
const work=of('draft','item','pr','result','project','plan','backlog','finding','rule','graph','action');
const nodes=of('node'),roles=of('role','rule'),memory=of('memory'),findings=of('finding'),advice=of('recommendation','retro'),drafts=of('draft','action'),decisions=of('decision'),plans=of('plan','draft'),pulls=of('pr','draft','result');

const reads:Record<string,Read>={
 'task.get':{every:400,touches:(e,p)=>{
  const id=Number(p.task);
  // Its journal comes to the board entry by entry.
  return confirmed(e)||e.type!=='task.journal'&&(e.type.startsWith('task.')&&(e.task===id||Number(e.data?.parent)===id)||e.type==='room.message'&&(Number(e.data?.task)===id||e.subject===`#task/${id}`)||e.type==='draft.evidence'&&Number(e.data?.task)===id);
 }},
 'nodes.list':{every:4000,touches:e=>nodes(e)||moved(e)},
 'node.get':{every:4000,touches:(e,p)=>nodes(e)?e.subject===p.pin:moved(e)},
 'roles.list':{every:1000,touches:e=>roles(e)||moved(e)},
 'role.history':{every:300,touches:(e,p)=>roles(e)&&e.subject===p.name},
 // Also why a writer there waits (readiness.ts).
 'project.items':{every:1500,touches:(e,p)=>here(e,p)&&(github(e)||moved(e)||e.type==='task.readiness'||e.type==='task.unready'||confirmed(e))},
 'project.prs':{every:2000,touches:(e,p)=>here(e,p)&&(github(e)||pulls(e)||moved(e))},
 'pr.status':{every:2000,touches:(e,p)=>here(e,p)&&(github(e)||pulls(e)||moved(e))},
 'pr.held':{every:300,touches:(e,p)=>(e.type==='pr.held'||e.type==='pr.released')&&item(e,p)},
 'project.settings':{every:300,touches:(e,p)=>here(e,p)&&(e.type.startsWith('project.')&&!github(e)||e.type.startsWith('rule.')&&e.type!=='rule.fired')},
 'project.backlog':{every:20_000,touches:(e,p)=>nodes(e)||here(e,p)&&(work(e)||moved(e))},
 'hub.backlog':{every:20_000,touches:e=>nodes(e)||work(e)||moved(e)},
 'metrics':{every:600_000,touches:(e,p)=>here(e,p)&&(moved(e)||e.type==='item.closed'||e.type==='draft.closed')},
 'findings.list':{every:500,touches:(e,p)=>findings(e)&&here(e,p)},
 'recommendations.list':{every:500,touches:e=>advice(e)},
 'memory.list':{every:500,touches:e=>memory(e)},
 'decisions.list':{every:300,touches:(e,p)=>decisions(e)&&(!p.room||lower(e.subject)===lower(p.room))},
 'plans.list':{every:1000,touches:(e,p)=>here(e,p)&&(plans(e)||moved(e)||e.type==='item.closed')},
 'advisor.list':{every:2000,touches:e=>e.type==='room.message'},
 'messages.by':{every:1000,touches:(e,p)=>e.type==='room.message'&&lower(e.data?.from?.login)===lower(p.login)},
 'draft.migration':{every:500,touches:(e,p)=>drafts(e)&&item(e,p)},
 // Not of the bus: /api/v1/contributors, the people page.
 'contributors':{every:10_000,touches:e=>e.type==='task.done'||e.type==='task.released'||e.type==='task.published'},
};
export const canWatch=(method:string)=>Object.hasOwn(reads,method);

type Watch={id:number,read:Read,params:Params,last:number,due:number|null};
export type Live<C>={
 /** What this client shows now, in place of what it said before. Gives the ids of reads that tell no change. */
 watch(client:C,list:Watched[]):number[],
 drop(client:C):void,
 heard(e:Pick<HubEvent,'type'|'subject'|'data'>):void,
 stop():void,
};
/** gather: events come in bursts, and one answer does for a burst. repoOf: a task's project. */
export function createLive<C>(send:(client:C,ids:number[])=>void,repoOf:(task:number)=>{repo:string,number:number}|null,gather=300):Live<C>{
 const clients=new Map<C,{watches:Watch[],timer:ReturnType<typeof setTimeout>|null,at:number}>();
 const flush=(c:C)=>{
  const s=clients.get(c);if(!s)return;
  s.timer=null;
  const now=Date.now(),ids:number[]=[];
  // What is due in a moment goes along: the events of one burst are milliseconds apart.
  for(const w of s.watches)if(w.due!==null&&w.due<=now+gather){w.due=null;w.last=now;ids.push(w.id)}
  if(ids.length)send(c,ids);
  arm(c);
 };
 const arm=(c:C)=>{
  const s=clients.get(c)!;
  const next=s.watches.reduce((m,w)=>w.due!==null&&w.due<m?w.due:m,Infinity);
  if(next===Infinity||s.timer&&s.at<=next)return;
  if(s.timer)clearTimeout(s.timer);
  s.at=next;
  s.timer=setTimeout(()=>flush(c),Math.max(0,next-Date.now()));
  s.timer.unref?.();
 };
 const touch=(e:Pick<HubEvent,'type'|'subject'|'data'>):Touch=>{
  const at=/^([^#\s]+\/[^#\s]+?)(?:#(\d+))?$/.exec(e.subject),d=e.data??{};
  const task=e.type.startsWith('task.')?Number(e.subject):null;
  const known=task!==null&&typeof d.repo!=='string'?repoOf(task):null;
  return {type:e.type,subject:e.subject,data:d,task,
   repo:lower(d.repo)??lower(known?.repo)??lower(at?.[1]),
   number:typeof d.number==='number'&&!e.type.startsWith('finding.')?d.number:known?.number??(at?.[2]?Number(at[2]):null)};
 };
 return {
  watch(c,list){
   const before=clients.get(c),had=new Map(before?.watches.map(w=>[w.id,w]));
   const unknown=list.filter(q=>!canWatch(q.method)).map(q=>q.id);
   // One it goes on showing keeps what it is still owed, and its pace.
   const watches=list.filter(q=>canWatch(q.method)).map((q):Watch=>{
    const w=had.get(q.id);
    return w&&w.read===reads[q.method]?{...w,params:q.params??{}}:{id:q.id,read:reads[q.method]!,params:q.params??{},last:0,due:null};
   });
   if(before?.timer)clearTimeout(before.timer);
   if(!watches.length){clients.delete(c);return unknown}
   clients.set(c,{watches,timer:null,at:0});
   arm(c);
   return unknown;
  },
  drop(c){const s=clients.get(c);if(s?.timer)clearTimeout(s.timer);clients.delete(c)},
  heard(e){
   if(!clients.size)return;
   let t:Touch|null=null;
   const now=Date.now();
   for(const [c,s] of clients){
    let any=false;
    for(const w of s.watches)if(w.due===null&&w.read.touches(t??=touch(e),w.params)){w.due=Math.max(now+Math.min(gather,w.read.every),w.last+w.read.every);any=true}
    if(any)arm(c);
   }
  },
  stop(){for(const s of clients.values())if(s.timer)clearTimeout(s.timer);clients.clear()},
 };
}
