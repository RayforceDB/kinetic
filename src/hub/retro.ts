import {onlyGiven} from './settings';
import {limits} from '../shared/bus';
import {RETRO} from './catalog';
import {clip,Refused,type Coordinator} from './coordinator';
import {draftById,latestRevision} from './drafts';
import {normalized,recommendationsSaid} from './quality';
import {itemRoom} from './rooms';
import {ci,ne,oneOf,raw,type Where} from './rdb';
import type {Store} from './store';
import type {By} from './findings';

// Retrospectives (HUB.md, Retrospective; design/1.3.0-plan.md Q5). Off by default (KINETIC_HUB_RETRO=on).
// When a draft ends (draft.closed: merged, its pull request closed, or its issue closed) the hub opens
// one task of the built-in role retro (reads) on the draft's issue, once per draft, its instructions the
// record of the work: how it ended, the revisions, every task on the issue and its pull request with
// role, verdict and cost, and the item's room. Its result is a verdict and RECOMMEND lines (quality.ts,
// recommendationsSaid), which the hub collects per project, one per (about, normalized text), and ranks
// by how many items said it. The lead reads them (recommendations) and turns recurring ones into role
// additions or instructions; operators see them on the board. Nothing is changed by a recommendation
// itself. The retro task is the item's: closing the item does not cancel it (coordinator.cancelItem),
// and its cost shows on the item as every task's does (metrics: outcomes.retro).
//
// retro.opened            subject OWNER/REPO#N, data {repo, number, draft, task, why}
// recommendation.said     subject the recommendation id, data {repo, recommendation, task, number, new, about}
// recommendation.decided  subject the recommendation id, data {repo, recommendation, state, note?, into?, by}

export type RecState='open'|'adopted'|'dismissed'|'merged';
type Row={id:number,repo:string,about:string,key:string,text:string,state:RecState,merged_into:number|null,note:string|null,decided_by:string|null,created_at:number,updated_at:number};
const recKey=(about:string,text:string)=>`${about}\n${normalized(text)}`;
// state ('all': any) and lower(repo) in repos (null: any).
const where=(state:string,repos:string[]|null):Where=>{const w:Where=repos?raw('(in (lower repo) @repos)',{repos}):{};if(state!=='all')w.state=state;return w};

export function retro(store:Store,coord:Coordinator,o:{enabled?:boolean,log?:(line:Record<string,unknown>)=>void}={}){
 const {db}=store,log=o.log??(()=>{});
 const row=(id:number)=>db.get<Row>('recommendation',{id});
 const resolve=(r:Row)=>{let x=r;for(let i=0;i<8&&x.state==='merged'&&x.merged_into!==null;i++){const n=row(x.merged_into);if(!n)break;x=n}return x};
 const money=(n:number)=>`$${n.toFixed(2)}`;
 const pullNumber=(url:string|null)=>url?Number(/\/pull\/(\d+)$/.exec(url)?.[1]??0)||null:null;

 // The record a retro reads: the draft, its revisions, the tasks on the issue and its pull request, the room.
 function record(draft:number,why:string):string{
  const d=draftById(db,draft)!;
  const numbers=[d.number,...pullNumber(d.pull_url)?[pullNumber(d.pull_url)!]:[]];
  const revs=db.find<{n:number,task:number,files:string,created_at:number}>('draft_revision',{draft:d.id},{order:'n',cols:['n','task','files','created_at']});
  const rows=db.find<{id:number,number:number,kind:string,role:string,state:string,verdict:string|null,stale_at:number|null,attempts:number,why:string|null,parent:number|null}>('task',
   {repo:ci(d.repo),number:oneOf(numbers),role:ne(RETRO)},{order:'id',cols:['id','number','kind','role','state','verdict','stale_at','attempts','why','parent']});
  // Each task's attempts summed (null without any, as SQL's sum).
  const used=new Map<number,{tokens:number,cost:number}>();
  for(const a of db.find<{task:number,input_tokens:number,output_tokens:number,cost_usd:number}>('attempt',{task:oneOf(rows.map(t=>t.id))},{cols:['task','input_tokens','output_tokens','cost_usd']})){
   const u=used.get(a.task)??{tokens:0,cost:0};u.tokens+=a.input_tokens+a.output_tokens;u.cost+=a.cost_usd;used.set(a.task,u);
  }
  const tasks=rows.map(t=>({...t,tokens:used.get(t.id)?.tokens??null,cost:used.get(t.id)?.cost??null}));
  const total=tasks.reduce((s,t)=>({tokens:s.tokens+(t.tokens??0),cost:s.cost+(t.cost??0)}),{tokens:0,cost:0});
  const rooms=numbers.map(n=>itemRoom(d.repo,n));
  const messages=db.find<{data:string,subject:string}>('event',{type:'room.message',subject:oneOf(rooms)},{order:[['seq','desc']],limit:60,cols:['seq','data','subject']})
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
  if(onlyGiven(db,d.repo)||db.exists('task',{draft:d.id,role:RETRO,parent:null}))return null;
  if(!coord.role(RETRO,d.repo)){log({level:'warn',job:'retro',repo:d.repo,number:d.number,skipped:'no retro role'});return null}
  const last=latestRevision(db,d.id);
  const t=last&&db.get<{title:string,body:string|null,base:string|null,target:string|null,author_id:number|null}>('task',{id:last.task},{cols:['title','body','base','target','author_id']});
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
  db.update('task',{id},{draft:d.id,draft_rev:null,patch:''});
  const by={token:'retro',scope:'lead'};
  coord.instruct(id,record(d.id,why),{by});
  coord.explain(id,`the draft ended (${why}): a retrospective of its work, once (KINETIC_HUB_RETRO)`,by);
  store.write(emit=>{emit('retro.opened',`${d.repo}#${d.number}`,{repo:d.repo,number:d.number,draft:d.id,task:id,why},false)});
  return id;
 }

 // A finished retro's RECOMMEND lines, each counted once per item.
 function collect(taskId:number){
  const t=db.get<{id:number,repo:string,number:number,role:string,parent:number|null,output:string|null}>('task',{id:taskId},{cols:['id','repo','number','role','parent','output']});
  if(!t||t.role!==RETRO||t.parent!==null)return [];
  const said=recommendationsSaid(t.output);
  if(!said.length)return [];
  return store.write(emit=>{
   const out:number[]=[];
   for(const s of said){
    const key=recKey(s.about,s.text),now=store.now();
    const had=db.get<Row>('recommendation',{repo:ci(t.repo),key});
    let id:number,isNew=false;
    if(had)id=resolve(had).id;
    else{
     id=db.insert('recommendation',{repo:t.repo,about:s.about,key,text:s.text,state:'open',created_at:now,updated_at:now}).id;
     isNew=true;
    }
    if(!db.insert('recommendation_report',{recommendation:id,task:t.id,number:t.number,at:now},{or:'ignore'}).changes)continue;
    db.update('recommendation',{id},{updated_at:now});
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
 const costs=(repo:string,number:number)=>{
  const ids=db.find<{id:number}>('task',{repo:ci(repo),number,role:RETRO},{cols:['id']}).map(t=>t.id);
  let tokens=0,cost=0;
  for(const a of db.find<{input_tokens:number,output_tokens:number,cost_usd:number}>('attempt',{task:oneOf(ids)},{cols:['input_tokens','output_tokens','cost_usd']})){tokens+=a.input_tokens+a.output_tokens;cost+=a.cost_usd}
  return {tasks:ids.length,tokens,cost_usd:Math.round(cost*1e6)/1e6};
 };

 return {
  enabled:!!o.enabled,open,collect,record,costs,
  // Recommendations of some projects (repos null: every one), ranked by how many items said them.
  // state: open (default), adopted, dismissed, merged or all.
  list(q:{repos?:string[]|null,state?:RecState|'all',limit?:number}={}){
   const state=q.state??'open',limit=Math.min(500,Math.max(1,q.limit??100));
   if(q.repos&&!q.repos.length)return [];
   const repos=q.repos?.map(r=>r.toLowerCase())??null;
   const recs=db.find<Row>('recommendation',where(state,repos),{order:'id'});
   // Each one's reports, newest first: how many items said it, and when last.
   const reports=new Map<number,{task:number,number:number,at:number}[]>();
   for(const x of db.find<{recommendation:number,task:number,number:number,at:number}>('recommendation_report',{recommendation:oneOf(recs.map(r=>r.id))}))
    (reports.get(x.recommendation)??reports.set(x.recommendation,[]).get(x.recommendation)!).push(x);
   for(const l of reports.values())l.sort((a,b)=>b.at-a.at);
   const ranked=recs.map(r=>{const l=reports.get(r.id)??[];return {...r,items:new Set(l.map(x=>x.number)).size,last_at:l.length?l[0]!.at:null}})
    .sort((a,b)=>b.items-a.items||(a.last_at===b.last_at?0:a.last_at===null?1:b.last_at===null?-1:b.last_at-a.last_at)).slice(0,limit);
   return ranked.map(({key:_k,decided_by,...r})=>({...r,decided_by:decided_by?JSON.parse(decided_by):null,
     said_on:(reports.get(r.id)??[]).slice(0,10).map(x=>({task:x.task,number:x.number,retro_cost:costs(r.repo,x.number)}))}));
  },
  // Adopted (turned into an addition to a role, instructions or docs), dismissed, or open again; note says how or why.
  decide(id:number,state:'adopted'|'dismissed'|'open',note:unknown,by:By){
   const r=need(id);
   if(r.state==='merged')throw new Refused('invalid',`Recommendation ${id} is merged into ${r.merged_into}`);
   if(note!==undefined&&note!==null&&(typeof note!=='string'||note.length>500))throw new Refused('invalid','note is at most 500 characters');
   const text=typeof note==='string'&&note.trim()?note.trim():null;
   if(state==='dismissed'&&!text)throw new Refused('invalid','Say why it is dismissed (note)');
   store.write(emit=>{
    db.update('recommendation',{id},{state,...text!==null?{note:text}:{},decided_by:JSON.stringify(by),updated_at:store.now()});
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
    for(const x of db.find('recommendation_report',{recommendation:r.id}))db.insert('recommendation_report',{recommendation:t.id,task:x.task,number:x.number,at:x.at},{or:'ignore'});
    db.update('recommendation',{id:r.id},{state:'merged',merged_into:t.id,decided_by:JSON.stringify(by),updated_at:store.now()});
    emit('recommendation.decided',String(r.id),{repo:r.repo,recommendation:r.id,state:'merged',into:t.id,by});
   });
   return {recommendation:r.id,into:t.id};
  },
  repoOf:(id:number)=>row(id)?.repo??null,
 };
}
export type Retro=ReturnType<typeof retro>;
