import {Refused} from './coordinator';
import {findingsSaid,normalized,SEVERITIES,type Severity} from './quality';
import type {ProjectItems} from './project-items';
import type {Store} from './store';

// Findings (HUB.md, Findings; design/1.3.0-plan.md Q4): problems agents notice outside their task and
// report on FINDING lines (quality.ts, findingsSaid) instead of fixing them on the side. The hub keeps
// them per project, one per (path, normalized title): the same problem reported again counts another
// report on the finding, with the highest severity said. A person merges two that are the same. Nothing
// is filed by itself, under any setting: a maintainer of the project or an operator files one as a
// GitHub issue (finding_file, the board), or the lead proposes it and an operator approves (proposals.ts);
// or they dismiss it, saying why. A filed finding keeps its issue's URL. A filed issue is an ordinary
// unlabelled issue: like any other, it becomes work only when someone gives it to agents.
//
// finding.reported  subject the finding id, data {repo, finding, task, new, severity, path, title}
// finding.filed     subject the finding id, data {repo, finding, url, number, why?, by}
// finding.dismissed subject the finding id, data {repo, finding, why, by}
// finding.reopened  subject the finding id, data {repo, finding, by}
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

export function findings(store:Store,o:{items?:ProjectItems|null}={}){
 const {db}=store;
 const row=(id:number)=>db.query<Row,[number]>('SELECT * FROM finding WHERE id=?').get(id)??null;
 // A finding merged into another stands for that one (at most a few hops).
 const resolve=(r:Row)=>{let x=r;for(let i=0;i<8&&x.state==='merged'&&x.merged_into!==null;i++){const n=row(x.merged_into);if(!n)break;x=n}return x};
 const filing=new Set<number>();

 // A finished task's FINDING lines, recorded on its project's findings (in their own write, after task.done).
 function record(taskId:number):number[]{
  const t=db.query<{id:number,repo:string,output:string|null},[number]>('SELECT id,repo,output FROM task WHERE id=?').get(taskId);
  if(!t)return [];
  const said=findingsSaid(t.output);
  if(!said.length)return [];
  return store.write(emit=>{
   const out:number[]=[];
   for(const f of said){
    const key=findingKey(f.path,f.title),now=store.now();
    const had=db.query<Row,[string,string]>('SELECT * FROM finding WHERE lower(repo)=lower(?) AND key=?').get(t.repo,key);
    if(had){
     const r=resolve(had);
     if(db.query('SELECT 1 FROM finding_report WHERE finding=? AND task=?').get(r.id,t.id)){out.push(r.id);continue}
     db.run('INSERT INTO finding_report (finding,task,at) VALUES (?,?,?)',[r.id,t.id,now]);
     db.run(`UPDATE finding SET reports=(SELECT COUNT(*) FROM finding_report WHERE finding=?1),severity=?2,last_task=?3,updated_at=?4,
      evidence=coalesce(evidence,?5),line=coalesce(line,?6) WHERE id=?1`,[r.id,rank(f.severity)>rank(r.severity)?f.severity:r.severity,t.id,now,f.evidence,f.line]);
     emit('finding.reported',String(r.id),{repo:r.repo,finding:r.id,task:t.id,new:false,severity:f.severity,path:r.path,title:r.title});
     out.push(r.id);
     continue;
    }
    const id=db.query<{id:number},any[]>(`INSERT INTO finding (repo,key,path,line,severity,title,evidence,state,reports,first_task,last_task,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,'open',1,?,?,?,?) RETURNING id`).get(t.repo,key,f.path,f.line,f.severity,f.title,f.evidence,t.id,t.id,now,now)!.id;
    db.run('INSERT INTO finding_report (finding,task,at) VALUES (?,?,?)',[id,t.id,now]);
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
 const reportsOf=(id:number)=>db.query<{task:number,number:number,kind:string,role:string,at:number},[number]>(`SELECT r.task,t.number,t.kind,t.role,r.at
  FROM finding_report r JOIN task t ON t.id=r.task WHERE r.finding=? ORDER BY r.at DESC LIMIT 20`).all(id);

 const api={
  record,
  get(id:number){const r=row(id);return r?{...view(r),reported_by:reportsOf(id)}:null},
  // A project's findings (or several projects', or every one's with repos null), open ones first, then by
  // severity, reports and recency. state: open (default), filed, dismissed, merged or all.
  list(o:{repos?:string[]|null,state?:FindingState|'all',limit?:number}={}){
   const state=o.state??'open',limit=Math.min(500,Math.max(1,o.limit??200));
   if(o.repos&&!o.repos.length)return [];
   const repos=o.repos?.map(r=>r.toLowerCase())??null;
   const rows=db.query<Row,[string,string|null,number]>(`SELECT * FROM finding WHERE (?1='all' OR state=?1) AND (?2 IS NULL OR lower(repo) IN (SELECT value FROM json_each(?2)))
    ORDER BY state='open' DESC,CASE severity WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END,reports DESC,updated_at DESC LIMIT ?3`).all(state,repos?JSON.stringify(repos):null,limit);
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
     '',`Kinetic's agents noticed this outside their task${r.reports>1?` ${r.reports} times`:''}${first?`, first while working on #${first.number} (${first.role})`:''}.`,
     ...reason?['',`Filed because: ${reason}`]:[],
    ].join('\n');
    const made=await o.items.createIssue(r.repo,r.title,body);
    store.write(emit=>{
     db.run("UPDATE finding SET state='filed',issue_url=?,why=coalesce(?,why),decided_by=?,updated_at=? WHERE id=?",[made.url,reason,JSON.stringify(by),store.now(),id]);
     emit('finding.filed',String(id),{repo:r.repo,finding:id,url:made.url,number:made.number,...reason?{why:reason}:{},by});
    });
    return {finding:id,url:made.url,number:made.number};
   }finally{filing.delete(id)}
  },
  dismiss(id:number,why:unknown,by:By){
   const r=need(id),reason=whyText(why,true)!;
   if(r.state!=='open')throw new Refused('invalid',`Finding ${id} is ${r.state}: only an open finding is dismissed`);
   store.write(emit=>{
    db.run("UPDATE finding SET state='dismissed',why=?,decided_by=?,updated_at=? WHERE id=?",[reason,JSON.stringify(by),store.now(),id]);
    emit('finding.dismissed',String(id),{repo:r.repo,finding:id,why:reason,by});
   });
   return {finding:id,state:'dismissed' as const};
  },
  // A dismissed finding back on the list.
  reopen(id:number,by:By){
   const r=need(id);
   if(r.state!=='dismissed')throw new Refused('invalid',`Finding ${id} is ${r.state}: only a dismissed finding is reopened`);
   store.write(emit=>{
    db.run("UPDATE finding SET state='open',decided_by=?,updated_at=? WHERE id=?",[JSON.stringify(by),store.now(),id]);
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
    db.run('INSERT OR IGNORE INTO finding_report (finding,task,at) SELECT ?,task,at FROM finding_report WHERE finding=?',[t.id,r.id]);
    db.run(`UPDATE finding SET reports=(SELECT COUNT(*) FROM finding_report WHERE finding=?1),severity=?2,evidence=coalesce(evidence,?3),updated_at=?4 WHERE id=?1`,
     [t.id,rank(r.severity)>rank(t.severity)?r.severity:t.severity,r.evidence,now]);
    db.run("UPDATE finding SET state='merged',merged_into=?,decided_by=?,updated_at=? WHERE id=?",[t.id,JSON.stringify(by),now,r.id]);
    emit('finding.merged',String(r.id),{repo:r.repo,finding:r.id,into:t.id,by});
   });
   return {finding:r.id,into:t.id};
  },
  // The repository of a finding, for permissions.
  repoOf:(id:number)=>row(id)?.repo??null,
  counts:(repo?:string|null)=>db.query<{open:number},[string|null]>("SELECT COUNT(*) AS open FROM finding WHERE state='open' AND (?1 IS NULL OR lower(repo)=lower(?1))").get(repo??null)!.open,
 };
 return api;
}
export type Findings=ReturnType<typeof findings>;
