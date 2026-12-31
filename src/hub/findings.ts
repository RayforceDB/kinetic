import {AUDIT} from './catalog';
import {Refused} from './coordinator';
import {findingsSaid,normalized,SEVERITIES,type Severity} from './quality';
import type {ProjectItems} from './project-items';
import type {Store} from './store';
import {ci,oneOf,raw,type Where} from './rdb';

// Findings (HUB.md, Findings; design/1.3.0-plan.md Q4): problems agents notice outside their task and
// report on FINDING lines (quality.ts, findingsSaid) instead of fixing them on the side. The hub keeps
// them per project, one per (path, normalized title): the same problem reported again counts another
// report on the finding, with the highest severity said. A person merges two that are the same. What an
// audit proved (audit.ts) and what a check found to stand (finding-checks.ts) is filed by itself where the project has audit
// on. Else a maintainer of the project or an operator files one as a GitHub issue (finding_file, the board), or the lead proposes it and an operator approves (proposals.ts);
// or they dismiss it, saying why. A filed finding keeps its issue's URL. A filed issue is an ordinary
// plain issue: like any other, it becomes work only when someone gives it to agents.
//
// finding.reported  subject the finding id, data {repo, finding, task, new, severity, path, title}
// finding.filed     subject the finding id, data {repo, finding, url, number, why?, by}
// finding.dismissed subject the finding id, data {repo, finding, why, by}
// finding.reopened  subject the finding id, data {repo, finding, by}
// finding.lowered   subject the finding id, data {repo, finding, was, why, by}   a check found it minor: its severity is low
// finding.merged    subject the finding id, data {repo, finding, into, by}

export type FindingState='open'|'filed'|'dismissed'|'merged';
export type Finding={id:number,repo:string,path:string|null,line:number|null,severity:Severity,title:string,evidence:string|null,
 state:FindingState,merged_into:number|null,issue_url:string|null,why:string|null,decided_by:Record<string,unknown>|null,reports:number,
 first_task:number|null,last_task:number|null,created_at:number,updated_at:number};
type Row=Omit<Finding,'decided_by'>&{key:string,decided_by:string|null};
export type By={login:string}|{token:string,scope:string};
const rank=(s:string)=>SEVERITIES.indexOf(s as Severity);
const view=(r:Row):Finding=>{const {key:_k,decided_by,...rest}=r;return {...rest,decided_by:decided_by?JSON.parse(decided_by):null}};
// What makes two reports the same finding: where (without the line, which moves) and the normalized title.
export const findingKey=(path:string|null,title:string)=>`${path??''}\n${normalized(title)}`;
// state ('all': any) and lower(repo) in repos (null: any).
const where=(state:string,repos:string[]|null):Where=>{const w:Where=repos?raw('(in (lower repo) @repos)',{repos}):{};if(state!=='all')w.state=state;return w};

export function findings(store:Store,o:{items?:ProjectItems|null}={}){
 const {db}=store;
 const row=(id:number)=>db.get<Row>('finding',{id});
 // A finding merged into another stands for that one (at most a few hops).
 const resolve=(r:Row)=>{let x=r;for(let i=0;i<8&&x.state==='merged'&&x.merged_into!==null;i++){const n=row(x.merged_into);if(!n)break;x=n}return x};
 const filing=new Set<number>();

 // Of a task given on a project as a whole (task_open), or a subtask of one: its report is for who asked, and what it finds
 // stays in it. On the list, a free agent would check it and the hub file it on GitHub.
 function internal(id:number):boolean{
  for(let at:number|null=id;at!==null;){
   const t:{number:number,parent:number|null,origin:string|null}|null=db.get('task',{id:at},{cols:['number','parent','origin']});
   if(!t||t.number!==0)return false;
   if(t.parent===null)return t.origin==='lead'||t.origin==='operator';
   at=t.parent;
  }
  return false;
 }
 // A finished task's FINDING lines, recorded on its project's findings (in their own write, after task.done).
 function record(taskId:number):number[]{
  const t=db.get<{id:number,repo:string,output:string|null}>('task',{id:taskId},{cols:['id','repo','output']});
  if(!t||internal(t.id))return [];
  const said=findingsSaid(t.output);
  if(!said.length)return [];
  return store.write(emit=>{
   const out:number[]=[];
   for(const f of said){
    const key=findingKey(f.path,f.title),now=store.now();
    const had=db.get<Row>('finding',{repo:ci(t.repo),key});
    if(had){
     const r=resolve(had);
     if(db.exists('finding_report',{finding:r.id,task:t.id})){out.push(r.id);continue}
     db.insert('finding_report',{finding:r.id,task:t.id,at:now});
     const reports=db.count('finding_report',{finding:r.id});
     db.update('finding',{id:r.id},x=>({reports,severity:rank(f.severity)>rank(r.severity)?f.severity:r.severity,last_task:t.id,updated_at:now,
      evidence:x.evidence??f.evidence??null,line:x.line??f.line??null}));
     emit('finding.reported',String(r.id),{repo:r.repo,finding:r.id,task:t.id,new:false,severity:f.severity,path:r.path,title:r.title});
     out.push(r.id);
     continue;
    }
    const id=db.insert('finding',{repo:t.repo,key,path:f.path,line:f.line,severity:f.severity,title:f.title,evidence:f.evidence,state:'open',reports:1,
     first_task:t.id,last_task:t.id,created_at:now,updated_at:now}).id;
    db.insert('finding_report',{finding:id,task:t.id,at:now});
    emit('finding.reported',String(id),{repo:t.repo,finding:id,task:t.id,new:true,severity:f.severity,path:f.path,title:f.title});
    out.push(id);
   }
   return out;
  });
 }
 store.listen(e=>{
  if(e.type!=='task.done')return;
  const id=Number(e.subject);
  if(Number.isSafeInteger(id))record(id);
 });

 const need=(id:number)=>{
  const r=row(id);
  if(!r)throw new Refused('not-found',`No finding ${id}`);
  return r;
 };
 const whyText=(v:unknown,required:boolean)=>{
  if(v===undefined||v===null||(typeof v==='string'&&!v.trim()&&!required))return null;
  if(typeof v!=='string'||!v.trim()||v.length>500)throw new Refused('invalid','why is 1 to 500 characters');
  return v.trim();
 };
 // Where the finding was reported from: the tasks, newest first, with their item and role.
 const reportsOf=(id:number)=>{
  const reports=db.find<{task:number,at:number}>('finding_report',{finding:id},{order:[['at','desc']],cols:['task','at']});
  const tasks=new Map(db.find<{id:number,number:number,kind:string,role:string}>('task',{id:oneOf(reports.map(r=>r.task))},{cols:['id','number','kind','role']}).map(t=>[t.id,t]));
  return reports.flatMap(r=>{const t=tasks.get(r.task);return t?[{task:r.task,number:t.number,kind:t.kind,role:t.role,at:r.at}]:[]}).slice(0,20);
 };
 const severityOrder=(s:string)=>s==='high'?0:s==='medium'?1:2;

 const api={
  record,
  get(id:number){const r=row(id);return r?{...view(r),reported_by:reportsOf(id)}:null},
  // A project's findings (or several projects', or every one's with repos null), open ones first, then by
  // severity, reports and recency. state: open (default), filed, dismissed, merged or all.
  list(o:{repos?:string[]|null,state?:FindingState|'all',limit?:number}={}){
   const state=o.state??'open',limit=Math.min(500,Math.max(1,o.limit??200));
   if(o.repos&&!o.repos.length)return [];
   const repos=o.repos?.map(r=>r.toLowerCase())??null;
   // Open ones first, then by severity, reports and recency.
   const rows=db.find<Row>('finding',where(state,repos),{order:'id'})
    .sort((a,b)=>Number(b.state==='open')-Number(a.state==='open')||severityOrder(a.severity)-severityOrder(b.severity)||b.reports-a.reports||b.updated_at-a.updated_at).slice(0,limit);
   return rows.map(r=>({...view(r),reported_by:reportsOf(r.id).slice(0,5)}));
  },
  // Files an open finding as a GitHub issue of its project, through the App. The caller decided it may.
  async file(id:number,by:By,why?:string|null){
   const r=need(id);
   if(r.state==='filed')return {finding:id,url:r.issue_url,already:true};
   if(r.state!=='open')throw new Refused('invalid',`Finding ${id} is ${r.state}${r.state==='merged'?` into ${r.merged_into}`:''}: only an open finding is filed`);
   if(!o.items)throw new Refused('invalid','This hub does not act as a GitHub App: it cannot file issues');
   const reason=whyText(why,false);
   if(filing.has(id))throw new Refused('invalid',`Finding ${id} is being filed`);
   filing.add(id);
   try{
    const reports=reportsOf(id),first=reports.at(-1);
    const body=[
     `**Severity:** ${r.severity}${r.path?` · **Where:** \`${r.path}${r.line?`:${r.line}`:''}\``:''}`,
     ...r.evidence?['','```',r.evidence.replace(/```/g,"'''"),'```']:[],
     '',first?.role===AUDIT?`Kinetic's audit of the code found this.`:`Kinetic's agents noticed this outside their task${r.reports>1?` ${r.reports} times`:''}${first?.number?`, first while working on #${first.number} (${first.role})`:''}.`,
     ...reason?['',`Filed because: ${reason}`]:[],
    ].join('\n');
    const made=await o.items.createIssue(r.repo,r.title,body);
    store.write(emit=>{
     db.update('finding',{id},{state:'filed',issue_url:made.url,...reason!==null?{why:reason}:{},decided_by:JSON.stringify(by),updated_at:store.now()});
     emit('finding.filed',String(id),{repo:r.repo,finding:id,url:made.url,number:made.number,...reason?{why:reason}:{},by});
    });
    return {finding:id,url:made.url,number:made.number};
   }finally{filing.delete(id)}
  },
  dismiss(id:number,why:unknown,by:By){
   const r=need(id),reason=whyText(why,true)!;
   if(r.state!=='open')throw new Refused('invalid',`Finding ${id} is ${r.state}: only an open finding is dismissed`);
   store.write(emit=>{
    db.update('finding',{id},{state:'dismissed',why:reason,decided_by:JSON.stringify(by),updated_at:store.now()});
    emit('finding.dismissed',String(id),{repo:r.repo,finding:id,why:reason,by});
   });
   return {finding:id,state:'dismissed' as const};
  },
  // Real, but not worth an issue: it stays on the list as low.
  lower(id:number,why:unknown,by:By){
   const r=need(id),reason=whyText(why,true)!;
   if(r.state!=='open'||r.severity==='low')return {finding:id,severity:r.severity};
   store.write(emit=>{
    db.update('finding',{id},{severity:'low',why:reason,updated_at:store.now()});
    emit('finding.lowered',String(id),{repo:r.repo,finding:id,was:r.severity,why:reason,by});
   });
   return {finding:id,severity:'low'};
  },
  // A dismissed finding back on the list.
  reopen(id:number,by:By){
   const r=need(id);
   if(r.state!=='dismissed')throw new Refused('invalid',`Finding ${id} is ${r.state}: only a dismissed finding is reopened`);
   store.write(emit=>{
    db.update('finding',{id},{state:'open',decided_by:JSON.stringify(by),updated_at:store.now()});
    emit('finding.reopened',String(id),{repo:r.repo,finding:id,by});
   });
   return {finding:id,state:'open' as const};
  },
  // Two findings that are the same problem: id's reports go to into, and later reports of id's path and
  // title count on into.
  merge(id:number,into:number,by:By){
   const r=need(id),t=resolve(need(into));
   if(r.id===t.id)throw new Refused('invalid','A finding is not merged into itself');
   if(r.repo.toLowerCase()!==t.repo.toLowerCase())throw new Refused('invalid',`Findings ${id} and ${into} are of different projects`);
   if(r.state!=='open')throw new Refused('invalid',`Finding ${id} is ${r.state}: only an open finding is merged into another`);
   store.write(emit=>{
    const now=store.now();
    for(const x of db.find('finding_report',{finding:r.id}))db.insert('finding_report',{finding:t.id,task:x.task,at:x.at},{or:'ignore'});
    const reports=db.count('finding_report',{finding:t.id});
    db.update('finding',{id:t.id},x=>({reports,severity:rank(r.severity)>rank(t.severity)?r.severity:t.severity,evidence:x.evidence??r.evidence,updated_at:now}));
    db.update('finding',{id:r.id},{state:'merged',merged_into:t.id,decided_by:JSON.stringify(by),updated_at:now});
    emit('finding.merged',String(r.id),{repo:r.repo,finding:r.id,into:t.id,by});
   });
   return {finding:r.id,into:t.id};
  },
  // The repository of a finding, for permissions.
  repoOf:(id:number)=>row(id)?.repo??null,
  counts:(repo?:string|null)=>db.count('finding',{state:'open',...repo!=null?{repo:ci(repo)}:{}}),
 };
 return api;
}
export type Findings=ReturnType<typeof findings>;
