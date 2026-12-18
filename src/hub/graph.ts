import {ci,oneOf,type Rdb} from './rdb';
import type {Store} from './store';

// The work graph (design/work-graph.md): what waits for what. The hub always held a graph without
// saying so (a subtask's parent, the tasks on an item, a draft's pull request fixing its issue); here
// those are read as edges from their own tables, beside the edges the lead or an operator draws
// (`link`): "#120 waits for #118", "rayforce-py#44 waits for the rayforce fix". A `blocks` edge
// holds its target back while its source is open, and the backlog gives no work on an item held so
// (backlog.ts, reason blocked). Which items are held, and by what through how many links, Rayforce's
// Datalog works out from the edges as facts.

/** A vertex: `item:owner/repo#12` (the repository in lower case), `task:345`, `plan:7` (a planned step, plans.ts). */
export type Ref=string;
export const KINDS=['blocks','part-of','fixes','supersedes','duplicates','relates','produces'] as const;
export type Kind=typeof KINDS[number];
export type Edge={from:Ref,to:Ref,kind:Kind,why:string,by:string|null,at:number|null,derived?:string};

const live=new Set(['open','assigned','waiting']);
const itemRe=/^(?:item:)?([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100})#(\d{1,9})$/;
const taskRe=/^task:(\d{1,12})$/;
const planRe=/^plan:(\d{1,12})$/;

export const itemRef=(repo:string,number:number):Ref=>`item:${repo.toLowerCase()}#${number}`;
export const taskRef=(id:number):Ref=>`task:${id}`;
export const planRef=(id:number):Ref=>`plan:${id}`;

/** A ref as written by a person or the lead: `owner/repo#12`, `item:owner/repo#12`, `task:345`, `plan:7`; null if it is none. */
export function parseRef(text:string):Ref|null{
 const s=String(text??'').trim();
 const i=itemRe.exec(s);if(i)return itemRef(i[1]!,Number(i[2]));
 const t=taskRe.exec(s);if(t)return taskRef(Number(t[1]));
 const p=planRe.exec(s);if(p)return planRef(Number(p[1]));
 return null;
}
export const itemOf=(ref:Ref)=>{const m=itemRe.exec(ref);return m?{repo:m[1]!,number:Number(m[2])}:null};
const taskOf=(ref:Ref)=>{const m=taskRe.exec(ref);return m?Number(m[1]):null};
export const planOf=(ref:Ref)=>{const m=planRe.exec(ref);return m?Number(m[1]):null};

export class GraphError extends Error{}

let rulesDefined=false;
// The rules, once for the process (Rayforce keeps rules for its runtime; the facts are each database's own).
function defineRules(db:Rdb){
 if(rulesDefined)return;
 db.run(`(do
  (rule (kg_holds ?x ?t) (?x :blocks ?t) (?x :open 1))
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
  return false;
 }
 const exists=(ref:Ref)=>{const t=taskOf(ref),p=planOf(ref);return t!==null?db.exists('task',{id:t}):p!==null?db.exists('plan',{id:p}):true};

 const stored=(where:Record<string,any>={})=>db.find<{src:string,dst:string,kind:Kind,why:string,by:string|null,at:number}>('edge',where)
  .map(e=>({from:e.src,to:e.dst,kind:e.kind,why:e.why,by:e.by,at:e.at} as Edge));

 /** Edges the hub's own tables say, around these vertices. */
 function derived(refs:Ref[]):Edge[]{
  const out:Edge[]=[];
  const tasks=refs.map(taskOf).filter((t):t is number=>t!==null);
  const plans=refs.map(planOf).filter((p):p is number=>p!==null);
  const items=refs.map(itemOf).filter(Boolean) as {repo:string,number:number}[];
  const said=(from:Ref,to:Ref,kind:Kind,why:string,source:string)=>out.push({from,to,kind,why,by:null,at:null,derived:source});
  for(const t of tasks.length?db.find<{id:number,repo:string,number:number,parent:number|null}>('task',{id:oneOf(tasks)},{cols:['id','repo','number','parent']}):[]){
   if(t.parent!==null)said(taskRef(t.id),taskRef(t.parent),'part-of','a subtask','task.parent');
   said(taskRef(t.id),itemRef(t.repo,t.number),'part-of','work on the item','task');
  }
  for(const c of tasks.length?db.find<{id:number,parent:number}>('task',{parent:oneOf(tasks)},{cols:['id','parent'],order:'id'}):[])
   said(taskRef(c.id),taskRef(c.parent),'part-of','a subtask','task.parent');
  // A planned step is part of its item; once opened, it produced its task.
  for(const p of plans.length?db.find<{id:number,repo:string,number:number,task:number|null}>('plan',{id:oneOf(plans)},{cols:['id','repo','number','task']}):[]){
   said(planRef(p.id),itemRef(p.repo,p.number),'part-of','a planned step on the item','plan');
   if(p.task!==null)said(planRef(p.id),taskRef(p.task),'produces','the task it opened','plan.task');
  }
  for(const p of tasks.length?db.find<{id:number,task:number}>('plan',{task:oneOf(tasks)},{cols:['id','task']}):[])
   said(planRef(p.id),taskRef(p.task),'produces','the task it opened','plan.task');
  for(const i of items){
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

 /** Rayforce facts of the `blocks` edges: entities numbered here, `open` 1 for each open source. */
 function facts(extra:Edge[]=[]){
  const edges=[...stored({kind:'blocks'}),...extra.filter(e=>e.kind==='blocks')];
  const ids=new Map<Ref,number>(),refs:Ref[]=[];
  const id=(r:Ref)=>{let n=ids.get(r);if(n===undefined){n=refs.length+1;ids.set(r,n);refs.push(r)}return n};
  const e:bigint[]=[],a:string[]=[],v:bigint[]=[];
  for(const x of edges){e.push(BigInt(id(x.from)));a.push('blocks');v.push(BigInt(id(x.to)))}
  for(const r of [...refs])if(open(r)){e.push(BigInt(id(r)));a.push('open');v.push(1n)}
  defineRules(db);
  const name=`${db.prefix}kg_facts`;
  db.ray.bind(name,{e:{type:'i64',data:BigInt64Array.from(e)},a:{type:'sym',data:a},v:{type:'i64',data:BigInt64Array.from(v)}});
  const pairs=(rule:string)=>{
   if(!e.length)return [] as [Ref,Ref][];
   const t=db.ray.table(`(query ${name} (find ?x ?t) (where (${rule} ?x ?t)))`);
   const xs=t.columns['?x'] as BigInt64Array,ts=t.columns['?t'] as BigInt64Array;
   return Array.from(xs,(x,k)=>[refs[Number(x)-1]!,refs[Number(ts[k]!)-1]!] as [Ref,Ref]);
  };
  return {holds:()=>pairs('kg_holds'),upstream:()=>pairs('kg_upstream')};
 }

 /** Open vertices holding each vertex back, by `blocks` edges. */
 function holders():Map<Ref,Ref[]>{
  const out=new Map<Ref,Ref[]>();
  for(const [x,t] of facts().holds())(out.get(t)??out.set(t,[]).get(t)!).push(x);
  return out;
 }

 return {
  open,holders,
  /** The open vertices holding an item back, or none. */
  heldBy(repo:string,number:number):Ref[]{return holders().get(itemRef(repo,number))??[]},
  /** Draws an edge. A `blocks` edge that would close a cycle is refused. */
  link(o:{from:string,to:string,kind:string,why:string,by:string}):Edge{
   const from=parseRef(o.from),to=parseRef(o.to);
   if(!from||!to)throw new GraphError('from and to are items (owner/repo#12), tasks (task:345) or planned steps (plan:7)');
   if(from===to)throw new GraphError('An edge joins two different things');
   if(!(KINDS as readonly string[]).includes(o.kind))throw new GraphError(`kind is one of ${KINDS.join(', ')}`);
   if(!exists(from)||!exists(to))throw new GraphError('No such task or planned step');
   const why=String(o.why??'').trim().slice(0,500);
   if(!why)throw new GraphError('why: in a sentence');
   const edge:Edge={from,to,kind:o.kind as Kind,why,by:o.by,at:store.now()};
   if(edge.kind==='blocks'){
    const cycle=facts([edge]).upstream().find(([x,t])=>x===t);
    if(cycle)throw new GraphError(`${to} already waits, through blocks edges, for ${from}: this edge would close a cycle`);
   }
   store.write(emit=>{
    db.upsert('edge',{src:from,dst:to,kind:edge.kind,why,by:o.by,at:edge.at});
    emit('graph.linked',from,{from,to,kind:edge.kind,why,by:o.by},false);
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
  /**
   * A vertex and what is around it, to `depth` links: the edges drawn and those the hub's tables say,
   * whether each vertex is open, and what holds it back now, directly and through other edges.
   */
  around(text:string,depth=2){
   const ref=parseRef(text);
   if(!ref)throw new GraphError('An item (owner/repo#12), a task (task:345) or a planned step (plan:7)');
   const seen=new Set<Ref>([ref]);let frontier=[ref];const edges:Edge[]=[];const key=(e:Edge)=>`${e.from}|${e.to}|${e.kind}`;const have=new Set<string>();
   for(let d=0;d<Math.max(1,Math.min(5,depth))&&frontier.length;d++){
    const next:Ref[]=[];
    const found=[...stored({src:oneOf(frontier)}),...stored({dst:oneOf(frontier)}),...derived(frontier)];
    for(const e of found){if(have.has(key(e)))continue;have.add(key(e));edges.push(e);for(const r of [e.from,e.to])if(!seen.has(r)){seen.add(r);next.push(r)}}
    frontier=next;
   }
   const f=facts();
   const held=f.holds().filter(([,t])=>t===ref).map(([x])=>x);
   const upstream=f.upstream().filter(([,t])=>t===ref).map(([x])=>x);
   return {ref,open:open(ref),held_by:held,waits_for:upstream,
    vertices:[...seen].map(r=>({ref:r,open:open(r)})),edges};
  },
 };
}
export type Graph=ReturnType<typeof graph>;
