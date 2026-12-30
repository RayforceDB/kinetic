import {outcome,type Requirement} from './outcomes';
import {kindOf} from './catalog';
import {eventsOf,repliedTo} from './drafts';
import {itemRoom} from './room-names';
import {ci,oneOf,type Rdb} from './rdb';
import type {Store} from './store';

// The work graph (design/work-graph.md): what waits for what. The hub always held a graph without
// saying so (a subtask's parent, the tasks on an item, a draft's pull request fixing its issue); here
// those are read as edges from their own tables, beside the edges the lead or an operator draws
// (`link`): "#120 waits for #118", "rayforce-py#44 waits for the rayforce fix". A `blocks` edge
// holds its target until its condition is satisfied. Rayforce Datalog still works out
// structural reachability and cycles, independently of the current outcomes.

/** A vertex: `item:owner/repo#12` (the repository in lower case), `task:345`, `plan:7` (a planned step, plans.ts),
 * `revision:9/2` (revision 2 of draft 9, drafts.ts). Gates, what work waits on outside of agents: `hold:owner/repo#12`
 * (gates.ts), `question:678` (a message people or the lead are to answer), `checks:owner/repo#12`, `time:ISO`.
 * What the lead keeps in mind (memory.ts): `note:5`, and `topic:joins`, by which notes are grouped. */
export type Ref=string;
export const KINDS=['blocks','part-of','fixes','supersedes','duplicates','relates','produces','about'] as const;
/** What the hub's own records alone say, never drawn: a writer's task `continues` a revision, a reader's `reviews` it. */
export type Kind=typeof KINDS[number]|'continues'|'reviews';
/** A round before a writer's: the task and attempt that made the revision, and that revision. */
export type Round={task:number,attempt:number,draft:number,revision:number};
/** An item a `supersedes` edge names as replacing another (#351), and its state as the hub knows it. */
export type Replacement={repo:string,number:number,state:'open'|'closed'|'merged'};
export const replacementText=(r:Replacement,repo:string)=>`${r.repo===repo.toLowerCase()?'':r.repo}#${r.number} (${r.state==='closed'?'closed unmerged':r.state})`;
export type Edge={from:Ref,to:Ref,kind:Kind,why:string,by:string|null,at:number|null,derived?:string,condition?:Requirement,base?:string};

const live=new Set(['open','assigned','waiting']);
const itemRe=/^(?:item:)?([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100})#(\d{1,9})$/;
const taskRe=/^task:(\d{1,12})$/;
const planRe=/^plan:(\d{1,12})$/;
const noteRe=/^note:(\d{1,12})$/;
const topicRe=/^topic:([a-z0-9][a-z0-9-]{1,39})$/;
const revisionRe=/^revision:(\d{1,12})\/(\d{1,6})$/;

export const itemRef=(repo:string,number:number):Ref=>`item:${repo.toLowerCase()}#${number}`;
export const taskRef=(id:number):Ref=>`task:${id}`;
export const planRef=(id:number):Ref=>`plan:${id}`;
export const noteRef=(id:number):Ref=>`note:${id}`;
export const topicRef=(name:string):Ref=>`topic:${name}`;
export const revisionRef=(draft:number,n:number):Ref=>`revision:${draft}/${n}`;

/** A ref as written by a person or the lead: `owner/repo#12`, `item:owner/repo#12`, `task:345`, `plan:7`, `revision:9/2`; null if it is none. */
export function parseRef(text:string):Ref|null{
 const s=String(text??'').trim();
 const i=itemRe.exec(s);if(i)return itemRef(i[1]!,Number(i[2]));
 const t=taskRe.exec(s);if(t)return taskRef(Number(t[1]));
 const p=planRe.exec(s);if(p)return planRef(Number(p[1]));
 const r=revisionRe.exec(s);if(r)return revisionRef(Number(r[1]),Number(r[2]));
 if(noteRe.test(s)||topicRe.test(s))return s;
 return null;
}
export const noteOf=(ref:Ref)=>{const m=noteRe.exec(ref);return m?Number(m[1]):null};
export const topicOf=(ref:Ref)=>topicRe.exec(ref)?.[1]??null;
export const itemOf=(ref:Ref)=>{const m=itemRe.exec(ref);return m?{repo:m[1]!,number:Number(m[2])}:null};
const taskOf=(ref:Ref)=>{const m=taskRe.exec(ref);return m?Number(m[1]):null};
export const planOf=(ref:Ref)=>{const m=planRe.exec(ref);return m?Number(m[1]):null};

/** The hold on an item (pr_hold): a gate its conditions close. */
export const holdRef=(repo:string,number:number):Ref=>`hold:${repo.toLowerCase()}#${number}`;
const heldItem=(ref:Ref)=>{const m=/^hold:(.+)#(\d{1,9})$/.exec(ref);return m?{repo:m[1]!,number:Number(m[2])}:null};
const questionOf=(ref:Ref)=>{const m=/^question:(\d{1,15})$/.exec(ref);return m?Number(m[1]):null};
const revisionOf=(ref:Ref)=>{const m=revisionRe.exec(ref);return m?{draft:Number(m[1]),n:Number(m[2])}:null};

export class GraphError extends Error{}

let rulesDefined=false;
// The rules, once for the process (Rayforce keeps rules for its runtime; the facts are each database's own).
function defineRules(db:Rdb){
 if(rulesDefined)return;
 db.run(`(do
  (rule (kg_upstream ?x ?t) (?x :blocks ?t))
  (rule (kg_upstream ?x ?t) (?x :blocks ?y) (kg_upstream ?y ?t))
  0)`);
 rulesDefined=true;
}

export function graph(store:Store){
 const {db}=store;

 /** Whether a vertex is open: an item not closed on GitHub, a task not ended. An item the hub has not seen is open. */
 function open(ref:Ref):boolean{
  const i=itemOf(ref);
  if(i){const r=db.get<{state:string}>('item',{repo:ci(i.repo),number:i.number},{cols:['state']});return !r||r.state==='open'}
  const t=taskOf(ref);
  if(t!==null){const r=db.get<{state:string}>('task',{id:t},{cols:['state']});return !!r&&live.has(r.state)}
  // A planned step is open until the task it opened is done (plans.ts): what waits for it waits for that work
  // to be finished, not for a task that was abandoned or cancelled (the lead plans again). A cancelled step is closed.
  const p=planOf(ref);
  if(p!==null){
   const r=db.get<{state:string,task:number|null}>('plan',{id:p},{cols:['state','task']});
   if(!r||r.state==='cancelled')return false;
   if(r.state!=='opened'||r.task===null)return true;
   return db.get<{state:string}>('task',{id:r.task},{cols:['state']})?.state!=='done';
  }
  // A revision is open while it is its open draft's latest: a newer one, or the draft's end, closes it.
  const v=revisionOf(ref);
  if(v)return db.get<{state:string}>('draft',{id:v.draft},{cols:['state']})?.state==='open'&&db.exists('draft_revision',{draft:v.draft,n:v.n})&&!db.exists('draft_revision',{draft:v.draft,n:v.n+1});
  // A note holds until it is forgotten; a topic is only a name.
  const n=noteOf(ref);if(n!==null)return db.exists('memory',{id:n});
  if(topicOf(ref))return true;
  // A gate is open while it stands.
  const h=heldItem(ref);if(h)return db.exists('pr_hold',{repo:ci(h.repo),number:h.number});
  const q=questionOf(ref);if(q!==null)return asks({seq:q}).length>0;
  if(/^(checks|time):/.test(ref))return evaluate({from:ref,to:ref,kind:'blocks',why:'',by:null,at:null}).status!=='satisfied';
  return false;
 }
 const exists=(ref:Ref)=>{const m=noteOf(ref);if(m!==null)return db.exists('memory',{id:m});const t=taskOf(ref),p=planOf(ref);const v=revisionOf(ref);return t!==null?db.exists('task',{id:t}):p!==null?db.exists('plan',{id:p}):v?db.exists('draft_revision',v):true};

 const stored=(where:Record<string,any>={})=>db.find<{src:string,dst:string,kind:Kind,why:string,by:string|null,at:number,requirement:Requirement|null,expected_base:string|null}>('edge',where)
  .map(e=>({from:e.src,to:e.dst,kind:e.kind,why:e.why,by:e.by,at:e.at,...e.requirement?{condition:e.requirement,base:e.expected_base??undefined}:{}} as Edge));

 /** Edges the hub's own tables say, around these vertices. */
 function derived(refs:Ref[]):Edge[]{
  const out:Edge[]=[];
  const tasks=refs.map(taskOf).filter((t):t is number=>t!==null);
  const plans=refs.map(planOf).filter((p):p is number=>p!==null);
  const items=refs.map(itemOf).filter(Boolean) as {repo:string,number:number}[];
  const said=(from:Ref,to:Ref,kind:Kind,why:string,source:string)=>out.push({from,to,kind,why,by:null,at:null,derived:source});
  type Rounded={id:number,role:string,draft:number|null,draft_rev:number|null};
  const round=(t:Rounded)=>{
   if(!t.draft||!t.draft_rev)return;
   const writes=kindOf(t.role)==='writes';
   said(taskRef(t.id),revisionRef(t.draft,t.draft_rev),writes?'continues':'reviews',writes?'the revision it starts from':'the revision it reads','task.draft_rev');
  };
  for(const t of tasks.length?db.find<{id:number,repo:string,number:number,parent:number|null}>('task',{id:oneOf(tasks)},{cols:['id','repo','number','parent']}):[]){
   if(t.parent!==null)said(taskRef(t.id),taskRef(t.parent),'part-of','a subtask','task.parent');
   said(taskRef(t.id),itemRef(t.repo,t.number),'part-of','work on the item','task');
  }
  for(const c of tasks.length?db.find<{id:number,parent:number}>('task',{parent:oneOf(tasks)},{cols:['id','parent'],order:'id'}):[])
   said(taskRef(c.id),taskRef(c.parent),'part-of','a subtask','task.parent');
  // The rounds of a draft: a task makes a revision, a writer continues one, a reader reviews one.
  for(const t of tasks.length?db.find<Rounded>('task',{id:oneOf(tasks),parent:null,kind:'issue'},{cols:['id','role','draft','draft_rev']}):[])round(t);
  for(const r of tasks.length?db.find<{draft:number,n:number,task:number}>('draft_revision',{task:oneOf(tasks)},{cols:['draft','n','task'],order:[['draft','asc'],['n','asc']]}):[])
   said(taskRef(r.task),revisionRef(r.draft,r.n),'produces','the revision it made','draft_revision');
  for(const ref of refs){
   const v=revisionOf(ref),r=v&&db.get<{task:number}>('draft_revision',v,{cols:['task']}),d=r&&db.get<{repo:string,number:number}>('draft',{id:v!.draft},{cols:['repo','number']});
   if(!v||!r||!d)continue;
   said(ref,itemRef(d.repo,d.number),'part-of','a revision of the item\'s draft','draft');
   said(taskRef(r.task),ref,'produces','the revision it made','draft_revision');
   for(const t of db.find<Rounded>('task',{draft:v.draft,draft_rev:v.n,parent:null,kind:'issue'},{cols:['id','role','draft','draft_rev'],order:'id'}))round(t);
  }
  // A planned step is part of its item; once opened, it produced its task.
  for(const p of plans.length?db.find<{id:number,repo:string,number:number,task:number|null}>('plan',{id:oneOf(plans)},{cols:['id','repo','number','task']}):[]){
   said(planRef(p.id),itemRef(p.repo,p.number),'part-of','a planned step on the item','plan');
   if(p.task!==null)said(planRef(p.id),taskRef(p.task),'produces','the task it opened','plan.task');
  }
  for(const ref of refs){const h=heldItem(ref),r=h&&db.get<{why:string}>('pr_hold',{repo:ci(h.repo),number:h.number},{cols:['why']});if(h&&r)said(ref,itemRef(h.repo,h.number),'blocks',r.why,'pr_hold')}
  for(const p of tasks.length?db.find<{id:number,task:number}>('plan',{task:oneOf(tasks)},{cols:['id','task']}):[])
   said(planRef(p.id),taskRef(p.task),'produces','the task it opened','plan.task');
  for(const i of items){
   const it=itemRef(i.repo,i.number),h=db.get<{why:string}>('pr_hold',{repo:ci(i.repo),number:i.number},{cols:['why']});
   if(h)said(holdRef(i.repo,i.number),it,'blocks',h.why,'pr_hold');
   for(const q of asks({subject:itemRoom(i.repo,i.number)}))
    said(`question:${q.seq}`,q.data.from?.kind==='agent'&&q.data.from.task?taskRef(Number(q.data.from.task)):it,'blocks',String(q.data.text??'').split('\n')[0]!.slice(0,200),'room');
   for(const p of db.find<{id:number}>('plan',{repo:ci(i.repo),number:i.number},{cols:['id'],order:'id'}))
    said(planRef(p.id),itemRef(i.repo,i.number),'part-of','a planned step on the item','plan');
   for(const t of db.find<{id:number,parent:number|null}>('task',{repo:ci(i.repo),number:i.number},{cols:['id','parent'],order:'id'}))
    if(t.parent===null)said(taskRef(t.id),itemRef(i.repo,i.number),'part-of','work on the item','task');
   for(const d of db.find<{repo:string,number:number,pull_url:string|null}>('draft',{repo:ci(i.repo),number:i.number},{cols:['repo','number','pull_url']})){
    const pull=Number(/\/pull\/(\d+)$/.exec(d.pull_url??'')?.[1]??0);
    if(pull)said(itemRef(d.repo,pull),itemRef(d.repo,d.number),'fixes','the draft\'s pull request','draft');
   }
  }
  return out;
 }

 /** Rayforce facts of the `blocks` edges for structural reachability and cycle checks. */
 function facts(extra:Edge[]=[]){
  const edges=[...stored({kind:'blocks'}),...extra.filter(e=>e.kind==='blocks')];
  const ids=new Map<Ref,number>(),refs:Ref[]=[];
  const id=(r:Ref)=>{let n=ids.get(r);if(n===undefined){n=refs.length+1;ids.set(r,n);refs.push(r)}return n};
  const e:bigint[]=[],a:string[]=[],v:bigint[]=[];
  for(const x of edges){e.push(BigInt(id(x.from)));a.push('blocks');v.push(BigInt(id(x.to)))}

  defineRules(db);
  const name=`${db.prefix}kg_facts`;
  db.ray.bind(name,{e:{type:'i64',data:BigInt64Array.from(e)},a:{type:'sym',data:a},v:{type:'i64',data:BigInt64Array.from(v)}});
  const pairs=(rule:string)=>{
   if(!e.length)return [] as [Ref,Ref][];
   const t=db.ray.table(`(query ${name} (find ?x ?t) (where (${rule} ?x ?t)))`);
   const xs=t.columns['?x'] as BigInt64Array,ts=t.columns['?t'] as BigInt64Array;
   return Array.from(xs,(x,k)=>[refs[Number(x)-1]!,refs[Number(ts[k]!)-1]!] as [Ref,Ref]);
  };
  return {upstream:()=>pairs('kg_upstream')};
 }

 // Satisfaction belongs to an edge: two targets can require different outcomes of one source.
 const evaluate=(e:Edge)=>outcome(db,e,itemOf(e.from),planOf(e.to)!==null||heldItem(e.to)!==null,{now:store.now(),hold:heldItem(e.to)!==null});
 // Questions nobody answered nor put aside, for the lead or a person.
 const asks=(where:Record<string,any>)=>eventsOf(db,{type:'room.message',...where}).filter(e=>e.data.kind==='question'&&!db.exists('need_dismissed',{seq:e.seq})&&!repliedTo(db,e));
 const outcomes=(dst?:Ref)=>stored({kind:'blocks',...dst?{dst}:{}}).map(evaluate);
 function dependencies(ref:Ref){
  const id=planOf(ref);
  const step=id===null?null:db.get<{repo:string,number:number}>('plan',{id},{cols:['repo','number']});
  const rows=outcomes(ref);
  if(step){
   // Explicit item gates also hold the planned work on that item. Legacy
   // item links remain backlog-only. Keep the whole path for explanations.
   for(const gate of outcomes(itemRef(step.repo,step.number)))if(gate.condition!=='closure'){
    gate.path.push(ref);rows.push(gate);
   }
  }
  return rows;
 }
 // A replacement as the hub knows it now: one it has not seen is open. A known issue cannot replace a pull request.
 function replacement(repo:string,number:number):Replacement|null{
  const r=db.get<{kind:string,state:string,merged:number|null}>('item',{repo:ci(repo),number},{cols:['kind','state','merged']});
  if(r?.kind==='issue')return null;
  return {repo,number,state:!r||r.state==='open'?'open':r.merged===1?'merged':'closed'};
 }
 function holders(rows=outcomes()):Map<Ref,Ref[]>{
  const out=new Map<Ref,Ref[]>();
  for(const {status,path:[x,t]} of rows)if(status!=='satisfied'){
   const by=out.get(t)??[];by.push(x);out.set(t,by);
  }
  return out;
 }

 return {
  open,holders,outcomes,dependencies,
  /** The rounds a writer's task builds on, the latest first: back along `continues` to a revision and `produces` to the task
   * that made it. Empty for a reader, and for the first writer. */
  roundsBefore(task:number):Round[]{
   const out:Round[]=[],seen=new Set<Ref>([taskRef(task)]);
   for(let at=taskRef(task);;){
    const on=derived([at]).find(e=>e.kind==='continues'&&e.from===at)?.to;
    if(!on||seen.has(on))return out;
    seen.add(on);
    const made=derived([on]).find(e=>e.kind==='produces'&&e.to===on)?.from,v=revisionOf(on)!;
    if(!made||seen.has(made))return out;
    seen.add(made);
    const r=db.get<{task:number,attempt:number}>('draft_revision',v,{cols:['task','attempt']})!;
    out.push({task:r.task,attempt:r.attempt,draft:v.draft,revision:v.n});
    at=made;
   }
  },
  /** The dependencies holding an item back, or none. */
  heldBy(repo:string,number:number):Ref[]{const ref=itemRef(repo,number);return holders(outcomes(ref)).get(ref)??[]},
  /** The items a drawn `supersedes` edge names as replacing this one, oldest edge first. Only edges drawn (`link`), never inferred. */
  supersededBy(repo:string,number:number):Replacement[]{
   return stored({dst:itemRef(repo,number),kind:'supersedes'}).sort((a,b)=>(a.at??0)-(b.at??0)).map(e=>itemOf(e.from)).map(i=>i&&replacement(i.repo,i.number)).filter(r=>r!==null);
  },
  /** The items this one supersedes by a drawn edge. */
  supersedes(repo:string,number:number):{repo:string,number:number}[]{
   return stored({src:itemRef(repo,number),kind:'supersedes'}).map(e=>itemOf(e.to)).filter((i):i is {repo:string,number:number}=>!!i);
  },
  /** Draws an edge. A `blocks` edge that would close a cycle is refused. */
  link(o:{from:string,to:string,kind:string,why:string,by:string,condition?:Requirement,base?:string}):Edge{
   const from=parseRef(o.from),to=parseRef(o.to);
   if(!from||!to)throw new GraphError('from and to are items (owner/repo#12), tasks (task:345), planned steps (plan:7) or notes (note:5)');
   if(from===to)throw new GraphError('An edge joins two different things');
   if(!(KINDS as readonly string[]).includes(o.kind))throw new GraphError(`kind is one of ${KINDS.join(', ')}`);
   // A note is about things, or relates to another note; it holds nothing back.
   const noted=noteOf(from)!==null,ends=noted||noteOf(to)!==null||topicOf(from)!==null||topicOf(to)!==null;
   if(o.kind==='about'?!noted:ends&&!(o.kind==='relates'&&noted&&noteOf(to)!==null))throw new GraphError('A note is about an item, a task or a topic (from the note), or relates to another note');
   if(!exists(from)||!exists(to))throw new GraphError('No such task, planned step or note');
   const why=String(o.why??'').trim().slice(0,500);
   if(!why)throw new GraphError('why: in a sentence');
   const edge:Edge={from,to,kind:o.kind as Kind,why,by:o.by,at:store.now()};
   if(o.condition!==undefined||o.base!==undefined){
    if(edge.kind!=='blocks')throw new GraphError('Only blocks edges have conditions');
    if(o.condition==='task_success'&&taskOf(from)!==null&&o.base===undefined)edge.condition=o.condition;
    else if(o.condition==='pr_merged'&&itemOf(from)&&typeof o.base==='string'&&o.base.length<=255&&/^\S+$/.test(o.base)){
     edge.condition=o.condition;edge.base=o.base;
    }else throw new GraphError('Use task_success on a task or pr_merged with an exact base on an item');
   }
   if(edge.kind==='blocks'){
    const old=stored({src:from,dst:to,kind:'blocks'})[0];
    if(old?.condition){
     if(edge.condition&&(edge.condition!==old.condition||edge.base!==old.base))throw new GraphError('Unlink before changing an outcome condition');
     edge.condition=old.condition;edge.base=old.base;
    }
    const cycle=facts([edge]).upstream().find(([x,t])=>x===t);
    if(cycle)throw new GraphError(`${to} already waits, through blocks edges, for ${from}: this edge would close a cycle`);
   }
   store.write(emit=>{
    db.upsert('edge',{src:from,dst:to,kind:edge.kind,why,by:o.by,at:edge.at,requirement:edge.condition??null,expected_base:edge.base??null});
    emit('graph.linked',from,edge,false);
   });
   return edge;
  },
  /** Removes an edge; false if there was none. */
  unlink(o:{from:string,to:string,kind:string,by:string}):boolean{
   const from=parseRef(o.from),to=parseRef(o.to);
   if(!from||!to)throw new GraphError('from and to are items (owner/repo#12) or tasks (task:345)');
   return store.write(emit=>{
    const n=db.delete('edge',{src:from,dst:to,kind:o.kind});
    if(n)emit('graph.unlinked',from,{from,to,kind:o.kind,by:o.by},false);
    return n>0;
   });
  },
  /** The vertices within depth links of one, itself left out, nearest first: around without its outcomes. */
  neighbours(ref:Ref,depth=1):Ref[]{
   const seen=new Set<Ref>([ref]);let at=[ref];
   for(let d=0;d<depth&&at.length;d++){
    const next:Ref[]=[];
    for(const e of [...stored({src:oneOf(at)}),...stored({dst:oneOf(at)}),...derived(at)])for(const r of [e.from,e.to])if(!seen.has(r)){seen.add(r);next.push(r)}
    at=next;
   }
   return [...seen].slice(1);
  },
  /**
   * A vertex and what is around it, to `depth` links: the edges drawn and those the hub's tables say,
   * whether each vertex is open, and what holds it back now, directly and through other edges.
   */
  around(text:string,depth=2){
   const ref=parseRef(text);
   if(!ref)throw new GraphError('An item (owner/repo#12), a task (task:345), a planned step (plan:7) or a revision (revision:9/2)');
   const seen=new Set<Ref>([ref]);let frontier=[ref];const edges:Edge[]=[];const key=(e:Edge)=>`${e.from}|${e.to}|${e.kind}`;const have=new Set<string>();
   for(let d=0;d<Math.max(1,Math.min(5,depth))&&frontier.length;d++){
    const next:Ref[]=[];
    const found=[...stored({src:oneOf(frontier)}),...stored({dst:oneOf(frontier)}),...derived(frontier)];
    for(const e of found){if(have.has(key(e)))continue;have.add(key(e));edges.push(e);for(const r of [e.from,e.to])if(!seen.has(r)){seen.add(r);next.push(r)}}
    frontier=next;
   }
   const notes=[...seen].map(noteOf).filter((n):n is number=>n!==null);
   const f=facts();
   const checks=dependencies(ref);
   // The gates of the hub's own records stand as long as they are there: a hold, a question.
   const held=[...new Set([...checks.filter(x=>x.status!=='satisfied').map(x=>x.path[0]),...edges.filter(e=>e.kind==='blocks'&&e.derived&&e.to===ref).map(e=>e.from)])];
   const upstream=f.upstream().filter(([,t])=>t===ref).map(([x])=>x);
   return {ref,open:open(ref),held_by:held,waits_for:upstream,outcomes:checks,
    ...notes.length?{notes:db.find<{id:number,title:string}>('memory',{id:oneOf(notes)},{cols:['id','title'],order:'id'})}:{},
    vertices:[...seen].map(r=>({ref:r,open:open(r)})),edges:edges.map(e=>e.kind==='blocks'&&!e.derived?{...e,outcome:evaluate(e)}:e)};
  },
 };
}
export type Graph=ReturnType<typeof graph>;
