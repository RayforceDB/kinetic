import {AUDIT} from './catalog';
import type {Coordinator} from './coordinator';
import type {Findings} from './findings';
import type {ProjectItems} from './project-items';
import {ci,ge,gt,oneOf} from './rdb';
import {projectStates} from './registry';
import {auditIssue,settingsOf} from './settings';
import type {Store} from './store';

// Audits (HUB.md, Audits). A review sees one change; what was there before it, or came in piece by piece, nobody reads
// again. Where a project has audit on, agents that would sit idle (hub.idle: free, and nothing in the queue or the backlog
// they may take) go through its code for one kind of problem at a time: a task of the built-in role audit on one issue
// kept for that, which the hub opens. The whole source the first time, then what changed since that kind was last done,
// and only once something was merged and it has rested. What an audit proves (a finding of medium or high severity with
// its evidence) is filed as an issue, once, and goes the way of any other: a triage reproduces it before anyone fixes it.
// Closing the audits' issue stops them for the project; opening it again lets them go on.
//
// audit.opened  subject OWNER/REPO#N, data {repo, number, kind, task, ref, since?}   since: the commit of the one before

/** What an audit looks for, one at a time, in this order until each was done once. A project's own terms are its addition to the role. */
export const KINDS:Record<string,{title:string,text:string}>={
 limits:{title:'limits and silent loss',text:'Limits nobody asked for and results that are wrong without a word: a fixed size or a cap on something the user decides (columns, keys, arguments, depth) and what becomes of the surplus, input or output cut short, an error swallowed, a name or a document that promises what the code does not do, code nothing reaches. Look for the same number repeated in several places. A cap whose surplus is refused with a clear error is fragile, not wrong.'},
 portability:{title:'assumptions about the machine',text:'What breaks on another machine than the author\'s: CPU features without a check or a fallback, byte order in loads, files and network messages, page, cache line or core counts taken for granted, one architecture\'s instructions without the other\'s, paths and tools of one system. Say what fails where: a crash, a wrong answer, or only speed (which is a trade-off).'},
 integrity:{title:'special cases for benchmarks',text:'Code that makes a known measurement look good and not the general case better: branches on a known data set\'s sizes, table or column names, stored answers, shortcuts taken only for the shape of a known query. A threshold that helps every input of that size is tuning, not this.'},
 naming:{title:'names of third parties',text:'Names of companies, products and competitors in code, comments, documentation, tests, identifiers and file names, where the project does not allow them: read its rules first, and what they except (licences, citations, the name of a standard or of a benchmark). Report the place, without repeating the name. If the project has no such rule, say so and report nothing.'},
};
/** How long a kind rests after it was done. */
export const restMs=3*24*3600_000;
export const auditTitle='Kinetic: audits of the code';
const issueBody=['While Kinetic\'s agents have nothing else to do here, they go through the code for one kind of problem at a time: limits and silent loss, assumptions about the machine, special cases for benchmarks, names of third parties.','',
 'What an audit proves becomes an issue of its own. This one only keeps them together and asks for no change. Close it to stop the audits; open it again to let them go on.'].join('\n');
const by={token:'hub',scope:'hub'};
type Opened={repo:string,number:number,kind:string,task:number,ref:string};

export function audits(store:Store,coord:Coordinator,found:Pick<Findings,'file'>,o:{items?:ProjectItems|null,log?:(line:Record<string,unknown>)=>void}={}){
 const {db}=store,log=o.log??(()=>{});
 let stopped=false,running:Promise<void>|null=null,again=false;
 const live=['open','assigned','waiting'];

 /** What was done of each kind, the last one that ended well. */
 function last(repo:string){
  const out=new Map<string,{at:number,ref:string}>();
  const all=db.find<{ts:number,data:string}>('event',{type:'audit.opened',subject:ci(`${repo}#${auditIssue(db,repo)}`)},{order:'seq',cols:['ts','data']}).map(e=>({ts:e.ts,...JSON.parse(e.data) as Opened}));
  const done=new Set(db.find<{id:number}>('task',{id:oneOf(all.map(a=>a.task)),state:'done'},{cols:['id']}).map(t=>t.id));
  for(const a of all)if(done.has(a.task))out.set(a.kind,{at:a.ts,ref:a.ref});
  return {done:out,tried:new Map(all.map(a=>[a.kind,a.ts]))};
 }
 /** The kind that is due, or null: one never done first, then the one that rested longest, if anything was merged since. */
 function due(repo:string):{kind:string,since:string|null}|null{
  const {done,tried}=last(repo),now=store.now();
  const rests=(k:string)=>now-(tried.get(k)??-Infinity)<restMs;
  const kinds=Object.keys(KINDS).filter(k=>!rests(k)).sort((a,b)=>(done.get(a)?.at??0)-(done.get(b)?.at??0));
  for(const kind of kinds){
   const was=done.get(kind);
   if(!was)return {kind,since:null};
   if(db.exists('item',{repo:ci(repo),kind:'pr',merged:1,updated_at:ge(was.at)}))return {kind,since:was.ref};
  }
  return null;
 }
 async function issueOf(repo:string):Promise<number|null>{
  const had=auditIssue(db,repo);
  if(had)return db.exists('item',{repo:ci(repo),number:had,state:'closed'})?null:had;
  const made=await o.items!.createIssue(repo,auditTitle,issueBody);
  store.write(()=>db.upsert('project_setting',{repo:repo.toLowerCase(),key:'audit_issue',value:String(made.number),updated_at:store.now()},['value','updated_at']));
  // GitHub may have told of it before it answered: what a rule opened on it meanwhile is not wanted.
  coord.cancelItem(repo,made.number,'This issue keeps the audits: it asks for no change.');
  return made.number;
 }
 async function open(repo:string){
  if(!settingsOf(db,repo).audit||!coord.role(AUDIT,repo))return;
  const had=auditIssue(db,repo);
  if(had&&db.exists('task',{repo:ci(repo),number:had,role:AUDIT,state:oneOf(live)}))return;
  const next=due(repo);
  if(!next)return;
  const number=await issueOf(repo);
  if(number===null)return;
  const kind=KINDS[next.kind]!;
  await o.items!.give(repo,number,AUDIT,undefined,{origin:'hub',handoff:open=>{
   const t=open();
   if(!t.created)return t;
   const ref=db.get<{ref:string}>('task',{id:t.id},{cols:['ref']})!.ref;
   coord.instruct(t.id,`Audit: ${kind.title}.\n\n${kind.text}\n\n${next.since?`This kind was last done at ${next.since}: go through what changed since (git log ${next.since}..HEAD; fetch the history if the checkout lacks it) and the code it touches.`:'It was never done here: go through the whole source. Split it into parts and say which you covered; the next one reads only what changes from here.'}`,{by});
   coord.explain(t.id,`agents are free and nothing waits for them: an audit, ${kind.title}${next.since?`, of what changed since ${next.since.slice(0,12)}`:', of the whole source'}`,by);
   store.write(emit=>emit('audit.opened',`${repo}#${number}`,{repo,number,kind:next.kind,task:t.id,ref,...next.since?{since:next.since}:{}},false));
   return t;
  }});
 }
 /** Files what audits proved and nobody decided on yet. One that fails is tried again on the next look. */
 async function file(){
  const tasks=new Set(db.find<{id:number}>('task',{role:AUDIT,state:'done',ended_at:gt(store.now()-30*24*3600_000)},{cols:['id']}).map(t=>t.id));
  if(!tasks.size)return;
  const said=new Set(db.find<{finding:number}>('finding_report',{task:oneOf([...tasks])},{cols:['finding']}).map(r=>r.finding));
  for(const f of db.find<{id:number,repo:string,evidence:string|null}>('finding',{id:oneOf([...said]),state:'open',severity:oneOf(['medium','high'])},{order:'id',cols:['id','repo','evidence']})){
   if(stopped||!f.evidence||!settingsOf(db,f.repo).audit)continue;
   try{await found.file(f.id,by)}
   catch(e){log({level:'warn',job:'audit',repo:f.repo,finding:f.id,error:String((e as Error)?.message??e).slice(0,200)});return}
  }
 }
 const idle=()=>db.get<{type:string}>('event',{type:oneOf(['hub.idle','hub.busy'])},{order:[['seq','desc']],cols:['type']})?.type==='hub.idle';
 async function once(){
  await file();
  if(!idle())return;
  for(const p of projectStates(db)){
   if(stopped)return;
   if(p.active)try{await open(p.repo)}catch(e){log({level:'warn',job:'audit',repo:p.repo,error:String((e as Error)?.message??e).slice(0,200)})}
  }
 }
 function look(){
  if(stopped||!o.items)return;
  if(running){again=true;return}
  running=once().catch(e=>log({level:'warn',job:'audit',error:String((e as Error)?.message??e).slice(0,200)})).finally(()=>{running=null;if(again){again=false;look()}});
 }
 const off=store.listen(e=>{
  // After the finding is kept (findings.ts hears the end first).
  if(e.type==='hub.idle'||e.type==='project.setting'&&e.data?.key==='audit'||e.type==='item.opened'&&e.data?.action==='reopened'
   ||e.type==='task.done'&&db.exists('task',{id:Number(e.subject),role:AUDIT}))queueMicrotask(look);
 });
 return {look,due,idle:async()=>{while(running)await running},stop(){stopped=true;off()}};
}
export type Audits=ReturnType<typeof audits>;
