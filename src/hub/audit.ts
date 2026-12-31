import {AUDIT} from './catalog';
import {findingChecks} from './finding-checks';
import {projectWorkOf,type Coordinator} from './coordinator';
import type {Findings} from './findings';
import type {ProjectItems} from './project-items';
import {ci,ge,gt,oneOf} from './rdb';
import {isPaused,projectStates} from './registry';
import {onlyGiven,settingsOf} from './settings';
import type {Store} from './store';

// Audits (HUB.md, Audits). A review sees one change; what was there before it, or came in piece by piece, nobody reads
// again. Where a project has audit on, agents that would sit idle (hub.idle: free, and nothing in the queue or the backlog
// they may take) go through its code, each for one kind of problem, as many kinds at once as agents are free: a task of the built-in role audit on the project
// as a whole (number 0: no issue, nothing on GitHub until something is proved). The whole source the first time, then what changed since that kind was last done,
// and only once something was merged and it has rested. What an audit proves (a finding of medium or high severity with
// its evidence) is filed as an issue, once, and goes the way of any other: a triage reproduces it before anyone fixes it.
// The project's audit setting alone starts and stops them. Until 1.13.12 they were kept on an issue the hub opened, and
// closing it stopped them: a project that had closed it has audit off since (settle), and one still open may be closed.
//
// audit.opened  subject OWNER/REPO, data {repo, kind, task, ref, since?}   since: the commit of the one before
//               (before 1.13.12: subject OWNER/REPO#N, and number)

/** What an audit looks for, one at a time, in this order until each was done once. A project's own terms are its addition to the role. */
export const KINDS:Record<string,{title:string,text:string}>={
 limits:{title:'limits and silent loss',text:'Limits nobody asked for and results that are wrong without a word: a fixed size or a cap on something the user decides (columns, keys, arguments, depth) and what becomes of the surplus, input or output cut short, an error swallowed, a name or a document that promises what the code does not do, code nothing reaches. Look for the same number repeated in several places. A cap whose surplus is refused with a clear error is fragile, not wrong.'},
 portability:{title:'assumptions about the machine',text:'What breaks on another machine than the author\'s: CPU features without a check or a fallback, byte order in loads, files and network messages, page, cache line or core counts taken for granted, one architecture\'s instructions without the other\'s, paths and tools of one system. Say what fails where: a crash, a wrong answer, or only speed (which is a trade-off).'},
 integrity:{title:'special cases for benchmarks',text:'Code that makes a known measurement look good and not the general case better: branches on a known data set\'s sizes, table or column names, stored answers, shortcuts taken only for the shape of a known query. A threshold that helps every input of that size is tuning, not this.'},
 naming:{title:'names of third parties',text:'Names of companies, products and competitors in code, comments, documentation, tests, identifiers and file names, where the project does not allow them: read its rules first, and what they except (licences, citations, the name of a standard or of a benchmark). Report the place, without repeating the name. If the project has no such rule, say so and report nothing.'},
};
/** How long a kind rests after it was done. */
export const restMs=3*24*3600_000;
const by={token:'hub',scope:'hub'};
type Opened={repo:string,kind:string,task:number,ref:string};

export function audits(store:Store,coord:Coordinator,found:Pick<Findings,'file'|'dismiss'|'merge'|'lower'>,o:{items?:ProjectItems|null,log?:(line:Record<string,unknown>)=>void,
 // How many agents are free for a project now (capacity.ts).
 free?:(repo:string)=>number}={}){
 const {db}=store,log=o.log??(()=>{});
 let stopped=false,running:Promise<void>|null=null,again=false;
 const live=['open','assigned','waiting'];
 // What agents reported outside their task, checked by free agents before it is filed (finding-checks.ts).
 const checks=findingChecks(store,coord,found,{log,wanted:repo=>settingsOf(db,repo).audit});

 /** What was done of each kind, the last one that ended well. */
 function last(repo:string){
  const out=new Map<string,{at:number,ref:string}>();
  const all=db.find<{ts:number,data:string}>('event',{type:'audit.opened'},{order:'seq',cols:['ts','data']}).map(e=>({ts:e.ts,...JSON.parse(e.data) as Opened}))
   .filter(a=>a.repo.toLowerCase()===repo.toLowerCase());
  const done=new Set(db.find<{id:number}>('task',{id:oneOf(all.map(a=>a.task)),state:'done'},{cols:['id']}).map(t=>t.id));
  for(const a of all)if(done.has(a.task))out.set(a.kind,{at:a.ts,ref:a.ref});
  const at=new Set(db.find<{id:number}>('task',{id:oneOf(all.map(a=>a.task)),state:oneOf(live)},{cols:['id']}).map(t=>t.id));
  return {done:out,going:new Set(all.filter(a=>at.has(a.task)).map(a=>a.kind)),tried:new Map(all.map(a=>[a.kind,a.ts]))};
 }
 /** The kinds that are due and not under way: those never done first, then what rested longest, if anything was merged since. */
 function due(repo:string):{kind:string,since:string|null}[]{
  const {done,tried,going}=last(repo),now=store.now();
  const rests=(k:string)=>going.has(k)||now-(tried.get(k)??-Infinity)<restMs;
  const kinds=Object.keys(KINDS).filter(k=>!rests(k)).sort((a,b)=>(done.get(a)?.at??0)-(done.get(b)?.at??0));
  return kinds.flatMap<{kind:string,since:string|null}>(kind=>{
   const was=done.get(kind);
   if(!was)return [{kind,since:null}];
   return db.exists('item',{repo:ci(repo),kind:'pr',merged:1,updated_at:ge(was.at)})?[{kind,since:was.ref}]:[];
  });
 }
 // Audits kept on an issue (before 1.13.12): one closed by now meant no more of them, which is the setting's to say.
 function settle(){
  store.write(emit=>{
   for(const {repo,value} of db.find<{repo:string,value:string}>('project_setting',{key:'audit_issue'},{cols:['repo','value']})){
    if(db.exists('project_setting',{repo,key:'audit_moved'}))continue;
    db.insert('project_setting',{repo,key:'audit_moved',value:'1',updated_at:store.now()});
    if(!settingsOf(db,repo).audit||!db.exists('item',{repo:ci(repo),number:Number(value),state:'closed'}))continue;
    db.upsert('project_setting',{repo,key:'audit',value:'off',updated_at:store.now()},['value','updated_at']);
    emit('project.setting',db.get<{full_name:string}>('projects',{full_name:ci(repo)},{cols:['full_name']})?.full_name??repo,{key:'audit',value:'off',was:'on',why:`the issue its audits were kept on, #${value}, is closed`,by},false);
   }
  });
 }
 /** Work on a project as a whole not given to an agent yet: the free agents it waits for are spoken for. */
 const queued=()=>db.find('task',{number:0,state:'open'},{cols:['id']}).length;
 const spare=(repo:string)=>Math.max(0,(o.free?.(repo)??1)-queued());
 async function open(repo:string){
  if(!settingsOf(db,repo).audit||onlyGiven(db,repo))return;
  // An older node refuses work without an issue: it would only sit in the queue.
  if(!db.find<{detail:string}>('node',{online:1},{cols:['detail']}).some(n=>projectWorkOf(n.detail)))return;
  // As many as agents are free, so none waits in the queue before other work. What was seen already comes before looking for more.
  const verify=!!coord.role('verify',repo),audit=!!coord.role(AUDIT,repo);
  if(!spare(repo)||!(verify&&checks.due(repo).length||audit&&due(repo).length))return;
  const at=await o.items!.wholeProject(repo,'');
  // Turned off, paused or stopped while GitHub answered.
  if(stopped||!settingsOf(db,repo).audit||isPaused(db,repo)||onlyGiven(db,repo))return;
  if(verify)checks.open(repo,spare(repo),{...at,role:'verify'});
  if(audit)for(const next of due(repo).slice(0,spare(repo)))store.write(emit=>{
   const kind=KINDS[next.kind]!,t=coord.open({...at,title:`Audit: ${kind.title}`,role:AUDIT,origin:'hub'});
   coord.instruct(t.id,`Audit: ${kind.title}.\n\n${kind.text}\n\n${next.since?`This kind was last done at ${next.since}: go through what changed since (git log ${next.since}..HEAD; fetch the history if the checkout lacks it) and the code it touches.`:'It was never done here: go through the whole source. Split it into parts and say which you covered; the next one reads only what changes from here.'}`,{by});
   coord.explain(t.id,`agents are free and nothing waits for them: an audit, ${kind.title}${next.since?`, of what changed since ${next.since.slice(0,12)}`:', of the whole source'}`,by);
   emit('audit.opened',at.repo,{repo:at.repo,kind:next.kind,task:t.id,ref:at.ref,...next.since?{since:next.since}:{}},false);
  });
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
  await checks.apply(()=>stopped);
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
 settle();
 const off=store.listen(e=>{
  // After the finding is kept (findings.ts hears the end first).
  if(e.type==='hub.idle'||e.type==='project.setting'&&(e.data?.key==='audit'||e.data?.key==='work')
   ||e.type==='finding.reported'&&e.data?.new===true||e.type==='task.done'&&db.exists('task',{id:Number(e.subject),number:0}))queueMicrotask(look);
 });
 return {look,due,checks,idle:async()=>{while(running)await running},stop(){stopped=true;off()}};
}
export type Audits=ReturnType<typeof audits>;
