import {createHash} from 'node:crypto';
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
// on. Else a maintainer of the project, an operator, the lead or the advisor files one as a GitHub issue (controls.ts);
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
 // The list's order as a key compared left to right: open ones first, then by severity, reports (most first) and recency
 // (newest first), and the id last, so no two findings tie. The order list() always had: it sorted rows read by id with a
 // stable sort.
 const keyOf=(r:Row):PageKey=>[r.state==='open'?0:1,severityOrder(r.severity),-r.reports,-r.updated_at,r.id];
 const sorted=(state:string,repos:string[]|null)=>db.find<Row>('finding',where(state,repos),{order:'id'})
  .map(r=>({r,k:keyOf(r)})).sort((a,b)=>compareKeys(a.k,b.k));
 const shown=(r:Row)=>({...view(r),reported_by:reportsOf(r.id).slice(0,5)});

 const api={
  record,
  get(id:number){const r=row(id);return r?{...view(r),reported_by:reportsOf(id)}:null},
  // A project's findings (or several projects', or every one's with repos null), open ones first, then by
  // severity, reports and recency. state: open (default), filed, dismissed, merged or all.
  list(o:{repos?:string[]|null,state?:FindingState|'all',limit?:number}={}){
   const state=o.state??'open',limit=Math.min(500,Math.max(1,o.limit??200));
   if(o.repos&&!o.repos.length)return [];
   const repos=o.repos?.map(r=>r.toLowerCase())??null;
   return sorted(state,repos).slice(0,limit).map(x=>shown(x.r));
  },
  // The same list in pages (HUB.md, Findings, Reading findings in pages): each page its findings in list()'s order, at most
  // limit of them and at most budget characters of JSON with its cursor, and next_cursor to go on from (null: that was the
  // last). A cursor holds the last finding's place in the order and which query it is of; it is refused with another state
  // or repo. Each page reads the findings as they are then: what does not change while pages are read comes exactly once.
  page(o:{repos?:string[]|null,state?:FindingState|'all',limit?:number,cursor?:string|null,budget:number}){
   const state=o.state??'open',limit=Math.min(500,Math.max(1,o.limit??200));
   const repos=o.repos?.map(r=>r.toLowerCase())??null,query=queryOf(state,repos);
   const after=o.cursor==null?null:cursorKey(o.cursor,query);
   const rows=repos&&!repos.length?[]:sorted(state,repos).filter(x=>!after||compareKeys(x.k,after)>0);
   const findings:ReturnType<typeof shown>[]=[];
   let used=pageOverhead,last:PageKey|null=null;
   for(const x of rows){
    if(findings.length>=limit)break;
    const f=shown(x.r),n=JSON.stringify(f).length+1;
    // At least one a page, or reading would never go on; one finding is far below any budget given (about 5,000 at most).
    if(findings.length&&used+n>o.budget)break;
    findings.push(f);used+=n;last=x.k;
   }
   return {findings,next_cursor:findings.length<rows.length&&last?cursorOf(query,last):null};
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

// Cursors of findings pages: base64url of {"v":1,"q":<query>,"k":<key>}, where query is a digest of the state and
// repositories asked for and key the last finding's place in the order (keyOf). Nothing secret is in one and it reads
// nothing it names, so it is not signed: one not made here, or made for another query, is refused.
type PageKey=[number,number,number,number,number];
const compareKeys=(a:PageKey,b:PageKey)=>{for(let i=0;i<5;i++)if(a[i]!==b[i])return a[i]!<b[i]!?-1:1;return 0};
const queryOf=(state:string,repos:string[]|null)=>createHash('sha256').update(JSON.stringify([state,repos?[...new Set(repos)].sort():null])).digest('hex').slice(0,16);
const cursorOf=(query:string,k:PageKey)=>Buffer.from(JSON.stringify({v:1,q:query,k})).toString('base64url');
const cursorMax=256;
// {"findings":[],"next_cursor":""} with a cursor as long as one can be, and room to spare.
const pageOverhead=64+cursorMax;
function cursorKey(cursor:unknown,query:string):PageKey{
 const bad=()=>new Refused('invalid','cursor is the next_cursor of an earlier page, unchanged: start again without cursor');
 if(typeof cursor!=='string'||!cursor.length||cursor.length>cursorMax||!/^[A-Za-z0-9_-]+$/.test(cursor))throw bad();
 let v:unknown;
 try{v=JSON.parse(Buffer.from(cursor,'base64url').toString('utf8'))}catch{throw bad()}
 if(!v||typeof v!=='object'||Array.isArray(v))throw bad();
 const {v:version,q,k,...rest}=v as Record<string,unknown>;
 if(version!==1||typeof q!=='string'||!/^[0-9a-f]{16}$/.test(q)||Object.keys(rest).length||!Array.isArray(k)||k.length!==5||!k.every(Number.isSafeInteger))throw bad();
 const [open,severity,reports,updated,id]=k as PageKey;
 if(open!==0&&open!==1||severity<0||severity>2||reports>0||updated>0||id<1)throw bad();
 if(q!==query)throw new Refused('invalid','This cursor is of another query (state or repo): give the state and repo of its first page, or start again without cursor');
 return [open,severity,reports,updated,id];
}
