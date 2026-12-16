import {limits} from '../shared/bus';
import {RETRO} from './catalog';
import {clip,Refused,type Coordinator} from './coordinator';
import {draftById,latestRevision} from './drafts';
import {normalized,recommendationsSaid} from './quality';
import {itemRoom} from './rooms';
import type {Store} from './store';
import type {By} from './findings';

// Retrospectives (HUB.md, Retrospective; design/1.3.0-plan.md Q5). Off by default (KINETIC_HUB_RETRO=on).
// When a draft ends (draft.closed: merged, its pull request closed, or its issue closed) the hub opens
// one task of the built-in role retro (reads) on the draft's issue, once per draft, its instructions the
// record of the work: how it ended, the revisions, every task on the issue and its pull request with
// role, verdict and cost, and the item's room. Its result is a verdict and RECOMMEND lines (quality.ts,
// recommendationsSaid), which the hub collects per project, one per (about, normalized text), and ranks
// by how many items said it. The lead reads them (recommendations) and turns recurring ones into role
// proposals or instructions; operators see them on the board. Nothing is changed by a recommendation
// itself. The retro task is the item's: closing the item does not cancel it (coordinator.cancelItem),
// and its cost shows on the item as every task's does (metrics: outcomes.retro).
//
// retro.opened            subject OWNER/REPO#N, data {repo, number, draft, task, why}
// recommendation.said     subject the recommendation id, data {repo, recommendation, task, number, new, about}
// recommendation.decided  subject the recommendation id, data {repo, recommendation, state, note?, into?, by}

export type RecState='open'|'adopted'|'dismissed'|'merged';
type Row={id:number,repo:string,about:string,key:string,text:string,state:RecState,merged_into:number|null,note:string|null,decided_by:string|null,created_at:number,updated_at:number};
const recKey=(about:string,text:string)=>`${about}\n${normalized(text)}`;

export function retro(store:Store,coord:Coordinator,o:{enabled?:boolean,log?:(line:Record<string,unknown>)=>void}={}){
 const {db}=store,log=o.log??(()=>{});
 const row=(id:number)=>db.query<Row,[number]>('SELECT * FROM recommendation WHERE id=?').get(id)??null;
 const resolve=(r:Row)=>{let x=r;for(let i=0;i<8&&x.state==='merged'&&x.merged_into!==null;i++){const n=row(x.merged_into);if(!n)break;x=n}return x};
 const money=(n:number)=>`$${n.toFixed(2)}`;
 const pullNumber=(url:string|null)=>url?Number(/\/pull\/(\d+)$/.exec(url)?.[1]??0)||null:null;

 // The record a retro reads: the draft, its revisions, the tasks on the issue and its pull request, the room.
 function record(draft:number,why:string):string{
  const d=draftById(db,draft)!;
  const numbers=[d.number,...pullNumber(d.pull_url)?[pullNumber(d.pull_url)!]:[]];
  const revs=db.query<{n:number,task:number,files:string,created_at:number},[number]>('SELECT n,task,files,created_at FROM draft_revision WHERE draft=? ORDER BY n').all(d.id);
  const tasks=db.query<{id:number,number:number,kind:string,role:string,state:string,verdict:string|null,stale_at:number|null,attempts:number,why:string|null,parent:number|null,tokens:number|null,cost:number|null},any[]>(`SELECT t.id,t.number,t.kind,t.role,t.state,t.verdict,t.stale_at,t.attempts,t.why,t.parent,
   (SELECT sum(input_tokens+output_tokens) FROM attempt WHERE task=t.id) AS tokens,(SELECT sum(cost_usd) FROM attempt WHERE task=t.id) AS cost
   FROM task t WHERE lower(t.repo)=lower(?) AND t.number IN (${numbers.map(()=>'?').join(',')}) AND t.role<>? ORDER BY t.id`).all(d.repo,...numbers,RETRO);
  const total=tasks.reduce((s,t)=>({tokens:s.tokens+(t.tokens??0),cost:s.cost+(t.cost??0)}),{tokens:0,cost:0});
  const rooms=numbers.map(n=>itemRoom(d.repo,n));
  const messages=db.query<{data:string,subject:string},any[]>(`SELECT data,subject FROM event WHERE type='room.message' AND subject IN (${rooms.map(()=>'?').join(',')}) ORDER BY seq DESC LIMIT 60`).all(...rooms)
   .map(r=>({room:r.subject,...JSON.parse(r.data) as {from?:Record<string,unknown>,kind?:string,text?:string}})).reverse();
  const who=(f:Record<string,unknown>|undefined)=>!f?'?':f.kind==='person'?`@${f.login}`:f.kind==='agent'?`agent of @${f.login??'?'} (task ${f.task??'?'})`:f.name==='hub'?'hub':'lead';
  const text=[
   `## The record of ${d.repo}#${d.number} (draft ${d.id})`,'',
   `Ended: ${why}.${d.pull_url?` Pull request: ${d.pull_url}.`:' Never published as a pull request.'}`,
   `Revisions: ${revs.length} (writer rounds after the first: ${Math.max(0,revs.length-1)}${d.granted?`, ${d.granted} more granted by people`:''}). Tasks: ${tasks.filter(t=>t.parent===null).length} (${tasks.length} with subtasks), ${total.tokens} tokens, ${money(total.cost)}.`,
   '','### Revisions',
   ...revs.map(r=>{const f=JSON.parse(r.files) as string[];return `- revision ${r.n}: task ${r.task}, ${f.length} file${f.length===1?'':'s'}${f.length?`: ${f.slice(0,8).join(', ')}${f.length>8?', …':''}`:''}`}),
   '','### Tasks',
   ...tasks.map(t=>`- task ${t.id}${t.parent!==null?` (subtask of ${t.parent})`:''} on ${t.kind==='pr'?'pull request':'issue'} #${t.number}: ${t.role}, ${t.state}${t.verdict?`, verdict ${t.verdict}`:''}${t.stale_at?', stale':''}, ${t.attempts} attempt${t.attempts===1?'':'s'}, ${t.tokens??0} tokens, ${money(t.cost??0)}${t.why?`; why: ${t.why.slice(0,200)}`:''}`),
   '','### The room (newest last)',
   ...messages.map(m=>`- ${m.room===rooms[0]?'':`[${m.room}] `}${who(m.from)}${m.kind&&m.kind!=='message'?` (${m.kind})`:''}: ${String(m.text??'').replace(/\s+/g,' ').slice(0,300)}`),
  ].join('\n');
  return clip(text,limits.instructions);
 }

 // Opens the retro of a draft that ended, once per draft. Returns its task id, or null.
 function open(draft:number,why:string):number|null{
  const d=draftById(db,draft);
  if(!d||d.state!=='closed')return null;
  if(db.query('SELECT 1 FROM task WHERE draft=? AND role=? AND parent IS NULL').get(d.id,RETRO))return null;
  if(!coord.role(RETRO,d.repo)){log({level:'warn',job:'retro',repo:d.repo,number:d.number,skipped:'no retro role'});return null}
  const last=latestRevision(db,d.id);
  const t=last&&db.query<{title:string,body:string|null,base:string|null,target:string|null,author_id:number|null},[number]>('SELECT title,body,base,target,author_id FROM task WHERE id=?').get(last.task);
  let id:number;
  try{
   const r=coord.open({repo:d.repo,kind:'issue',number:d.number,ref:d.base_ref,base:t?.base??null,target:t?.target??null,role:RETRO,title:t?.title??`${d.repo}#${d.number}`,body:t?.body??null,authorId:t?.author_id??null});
   if(!r.created)return null;
   id=r.id;
  }catch(e){
   log({level:'info',job:'retro',repo:d.repo,number:d.number,skipped:String((e as Error)?.message??e).slice(0,200)});
   return null;
  }
  // The retro belongs to the ended draft (never to a later one), and reviews no revision.
  db.run("UPDATE task SET draft=?,draft_rev=NULL,patch='' WHERE id=?",[d.id,id]);
  const by={token:'retro',scope:'lead'};
  coord.instruct(id,record(d.id,why),{by});
  coord.explain(id,`the draft ended (${why}): a retrospective of its work, once (KINETIC_HUB_RETRO)`,by);
  store.write(emit=>{emit('retro.opened',`${d.repo}#${d.number}`,{repo:d.repo,number:d.number,draft:d.id,task:id,why},false)});
  return id;
 }

 // A finished retro's RECOMMEND lines, each counted once per item.
 function collect(taskId:number){
  const t=db.query<{id:number,repo:string,number:number,role:string,parent:number|null,output:string|null},[number]>('SELECT id,repo,number,role,parent,output FROM task WHERE id=?').get(taskId);
  if(!t||t.role!==RETRO||t.parent!==null)return [];
  const said=recommendationsSaid(t.output);
  if(!said.length)return [];
  return store.write(emit=>{
   const out:number[]=[];
   for(const s of said){
    const key=recKey(s.about,s.text),now=store.now();
    const had=db.query<Row,[string,string]>('SELECT * FROM recommendation WHERE lower(repo)=lower(?) AND key=?').get(t.repo,key);
    let id:number,isNew=false;
    if(had)id=resolve(had).id;
    else{
     id=db.query<{id:number},any[]>("INSERT INTO recommendation (repo,about,key,text,state,created_at,updated_at) VALUES (?,?,?,?,'open',?,?) RETURNING id").get(t.repo,s.about,key,s.text,now,now)!.id;
     isNew=true;
    }
    if(!db.run('INSERT OR IGNORE INTO recommendation_report (recommendation,task,number,at) VALUES (?,?,?,?)',[id,t.id,t.number,now]).changes)continue;
    db.run('UPDATE recommendation SET updated_at=? WHERE id=?',[now,id]);
    emit('recommendation.said',String(id),{repo:t.repo,recommendation:id,task:t.id,number:t.number,new:isNew,about:s.about});
    out.push(id);
   }
   return out;
  });
 }

 store.listen(e=>{
  if(e.type==='draft.closed'&&o.enabled&&Number.isSafeInteger(e.data?.draft))open(e.data.draft,String(e.data.why??'closed'));
  else if(e.type==='task.done')collect(Number(e.subject));
 });

 const need=(id:number)=>{const r=row(id);if(!r)throw new Refused('not-found',`No recommendation ${id}`);return r};
 // What the retros of an item cost.
 const costs=(repo:string,number:number)=>db.query<{tasks:number,tokens:number,cost_usd:number},[string,number,string]>(`SELECT COUNT(DISTINCT t.id) AS tasks,coalesce(sum(a.input_tokens+a.output_tokens),0) AS tokens,
  round(coalesce(sum(a.cost_usd),0),6) AS cost_usd FROM task t LEFT JOIN attempt a ON a.task=t.id WHERE lower(t.repo)=lower(?) AND t.number=? AND t.role=?`).get(repo,number,RETRO)!;

 return {
  enabled:!!o.enabled,open,collect,record,costs,
  // Recommendations of some projects (repos null: every one), ranked by how many items said them.
  // state: open (default), adopted, dismissed, merged or all.
  list(q:{repos?:string[]|null,state?:RecState|'all',limit?:number}={}){
   const state=q.state??'open',limit=Math.min(500,Math.max(1,q.limit??100));
   if(q.repos&&!q.repos.length)return [];
   const repos=q.repos?.map(r=>r.toLowerCase())??null;
   return db.query<Row&{items:number,last_at:number|null},[string,string|null,number]>(`SELECT r.*,(SELECT COUNT(DISTINCT number) FROM recommendation_report WHERE recommendation=r.id) AS items,
    (SELECT max(at) FROM recommendation_report WHERE recommendation=r.id) AS last_at FROM recommendation r
    WHERE (?1='all' OR r.state=?1) AND (?2 IS NULL OR lower(r.repo) IN (SELECT value FROM json_each(?2))) ORDER BY items DESC,last_at DESC LIMIT ?3`).all(state,repos?JSON.stringify(repos):null,limit)
    .map(({key:_k,decided_by,...r})=>({...r,decided_by:decided_by?JSON.parse(decided_by):null,
     said_on:db.query<{task:number,number:number},[number]>('SELECT task,number FROM recommendation_report WHERE recommendation=? ORDER BY at DESC LIMIT 10').all(r.id).map(x=>({...x,retro_cost:costs(r.repo,x.number)}))}));
  },
  // Adopted (turned into a role proposal, instructions or docs), dismissed, or open again; note says how or why.
  decide(id:number,state:'adopted'|'dismissed'|'open',note:unknown,by:By){
   const r=need(id);
   if(r.state==='merged')throw new Refused('invalid',`Recommendation ${id} is merged into ${r.merged_into}`);
   if(note!==undefined&&note!==null&&(typeof note!=='string'||note.length>500))throw new Refused('invalid','note is at most 500 characters');
   const text=typeof note==='string'&&note.trim()?note.trim():null;
   if(state==='dismissed'&&!text)throw new Refused('invalid','Say why it is dismissed (note)');
   store.write(emit=>{
    db.run('UPDATE recommendation SET state=?,note=coalesce(?,note),decided_by=?,updated_at=? WHERE id=?',[state,text,JSON.stringify(by),store.now(),id]);
    emit('recommendation.decided',String(id),{repo:r.repo,recommendation:id,state,...text?{note:text}:{},by});
   });
   return {recommendation:id,state};
  },
  // The same recommendation said twice in other words: id's items count on into.
  merge(id:number,into:number,by:By){
   const r=need(id),t=resolve(need(into));
   if(r.id===t.id)throw new Refused('invalid','A recommendation is not merged into itself');
   if(r.repo.toLowerCase()!==t.repo.toLowerCase())throw new Refused('invalid',`Recommendations ${id} and ${into} are of different projects`);
   if(r.state==='merged')throw new Refused('invalid',`Recommendation ${id} is merged already`);
   store.write(emit=>{
    db.run('INSERT OR IGNORE INTO recommendation_report (recommendation,task,number,at) SELECT ?,task,number,at FROM recommendation_report WHERE recommendation=?',[t.id,r.id]);
    db.run("UPDATE recommendation SET state='merged',merged_into=?,decided_by=?,updated_at=? WHERE id=?",[t.id,JSON.stringify(by),store.now(),r.id]);
    emit('recommendation.decided',String(r.id),{repo:r.repo,recommendation:r.id,state:'merged',into:t.id,by});
   });
   return {recommendation:r.id,into:t.id};
  },
  repoOf:(id:number)=>row(id)?.repo??null,
 };
}
export type Retro=ReturnType<typeof retro>;
