import {outcome,type Outcome,type Requirement} from './outcomes';
import {kindOf} from './catalog';
import {eventsOf,repliedTo} from './drafts';
import {repliedTo as answered} from './settle';
import {itemOf as roomItem,itemRoom,taskOf as roomTask,taskRoom} from './room-names';
import {ci,like,notNull,oneOf,raw,type Cond,type FindOptions,type Rdb,type Row,type Where} from './rdb';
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
const checksOf=(ref:Ref)=>{const m=/^checks:(.+)#(\d{1,9})$/.exec(ref);return m?{repo:m[1]!,number:Number(m[2])}:null};
const questionOf=(ref:Ref)=>{const m=/^question:(\d{1,15})$/.exec(ref);return m?Number(m[1]):null};
const revisionOf=(ref:Ref)=>{const m=revisionRe.exec(ref);return m?{draft:Number(m[1]),n:Number(m[2])}:null};

export class GraphError extends Error{}

/** What the graph's rules read one row at a time from: the database, or rows read ahead for many vertices (ahead). */
type Reader=Pick<Rdb,'get'|'exists'>;
// What the batch read (hop) takes of each table: all that the rules for edges, open and outcomes look at.
const COLS:Record<string,string[]>={
 item:['repo','number','kind','state','merged','pr_observation','head'],
 task:['id','repo','number','parent','role','draft','draft_rev','state','stale_at','ended_at','failures','verdict'],
 plan:['id','repo','number','state','task'],draft:['id','repo','number','state','pull_url'],draft_revision:['draft','n','task'],
 pr_hold:['repo','number','why'],pr_state:['repo','number','status'],memory:['id'],
};
/** The rows on any of these items (and some beside them: any of the repositories with any of the numbers). */
const onItems=(items:readonly {repo:string,number:number}[]):Where=>
 ({number:oneOf([...new Set(items.map(i=>i.number))]),...raw('(in (lower repo) @repos)',{repos:[...new Set(items.map(i=>i.repo.toLowerCase()))]})});
/** Rows read for many keys in one fetch, then given one at a time as the database gives them. A key not read ahead is asked of the database. */
function ahead(db:Rdb){
 const kept=new Map<string,Map<string,Row|null>>();
 const keyOf=(where:Where)=>Object.values(where).map(c=>String(typeof c==='object'&&c!==null?(c as {v:unknown}).v:c).toLowerCase()).join('#');
 const of=(table:string)=>kept.get(table)??kept.set(table,new Map()).get(table)!;
 const row=(table:string,where:Where)=>{const k=keyOf(where),m=of(table);return m.has(k)?m.get(k)!:db.get<Row>(table,where,{cols:COLS[table]})};
 return {
  /** The rows where admits, kept too; none, and no fetch, when it asks for one of an empty list. */
  find<T=Row>(table:string,where:Where,order?:FindOptions['order']):T[]{
   if(Object.values(where).some(c=>typeof c==='object'&&c!==null&&'op' in c&&c.op==='in'&&!c.v.length))return [];
   const rows=db.find<Row>(table,where,{cols:COLS[table],...order?{order}:{}}),m=of(table),key=db.tables[table]!.key;
   for(const r of rows){const k=keyOf(Object.fromEntries(key.map(c=>[c,r[c]])));if(!m.get(k))m.set(k,r)}
   return rows as T[];
  },
  /** Reads the rows of these keys not read yet, in one fetch. */
  load(table:string,keys:readonly Where[]){
   const m=of(table),left=new Map(keys.map(w=>[keyOf(w),w] as const).filter(([k])=>!m.has(k)));
   if(!left.size)return;
   const all=[...left.values()];
   this.find(table,'repo' in all[0]!?onItems(all.map(w=>({repo:(w.repo as {v:string}).v,number:w.number as number})))
    :Object.fromEntries(Object.keys(all[0]!).map(c=>[c,oneOf([...new Set(all.map(w=>w[c] as number))]) as Cond])));
   for(const k of left.keys())if(!m.has(k))m.set(k,null);
  },
  get:<T=Row>(table:string,where:Where)=>row(table,where) as T|null,
  exists:(table:string,where:Where)=>row(table,where)!==null,
 };
}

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
 function open(ref:Ref,read:Reader=db):boolean{
  const i=itemOf(ref);
  if(i){const r=read.get<{state:string}>('item',{repo:ci(i.repo),number:i.number},{cols:['state']});return !r||r.state==='open'}
  const t=taskOf(ref);
  if(t!==null){const r=read.get<{state:string}>('task',{id:t},{cols:['state']});return !!r&&live.has(r.state)}
  // A planned step is open until the task it opened is done (plans.ts): what waits for it waits for that work
  // to be finished, not for a task that was abandoned or cancelled (the lead plans again). A cancelled step is closed.
  const p=planOf(ref);
  if(p!==null){
   const r=read.get<{state:string,task:number|null}>('plan',{id:p},{cols:['state','task']});
   if(!r||r.state==='cancelled')return false;
   if(r.state!=='opened'||r.task===null)return true;
   return read.get<{state:string}>('task',{id:r.task},{cols:['state']})?.state!=='done';
  }
  // A revision is open while it is its open draft's latest: a newer one, or the draft's end, closes it.
  const v=revisionOf(ref);
  if(v)return read.get<{state:string}>('draft',{id:v.draft},{cols:['state']})?.state==='open'&&read.exists('draft_revision',{draft:v.draft,n:v.n})&&!read.exists('draft_revision',{draft:v.draft,n:v.n+1});
  // A note holds until it is forgotten; a topic is only a name.
  const n=noteOf(ref);if(n!==null)return read.exists('memory',{id:n});
  if(topicOf(ref))return true;
  // A gate is open while it stands.
  const h=heldItem(ref);if(h)return read.exists('pr_hold',{repo:ci(h.repo),number:h.number});
  const q=questionOf(ref);if(q!==null)return asks({seq:q}).length>0;
  if(/^(checks|time):/.test(ref))return evaluate({from:ref,to:ref,kind:'blocks',why:'',by:null,at:null},read).status!=='satisfied';
  return false;
 }
 const exists=(ref:Ref,read:Reader=db)=>{const m=noteOf(ref);if(m!==null)return read.exists('memory',{id:m});const t=taskOf(ref),p=planOf(ref);const v=revisionOf(ref);return t!==null?read.exists('task',{id:t}):p!==null?read.exists('plan',{id:p}):v?read.exists('draft_revision',v):true};

 const stored=(where:Record<string,any>={})=>db.find<{src:string,dst:string,kind:Kind,why:string,by:string|null,at:number,requirement:Requirement|null,expected_base:string|null}>('edge',where)
  .map(e=>({from:e.src,to:e.dst,kind:e.kind,why:e.why,by:e.by,at:e.at,...e.requirement?{condition:e.requirement,base:e.expected_base??undefined}:{}} as Edge));

 // What a row of the hub's own tables says, as an edge: the same for derived, around some vertices, and for hop, over many.
 const said=(from:Ref,to:Ref,kind:Kind,why:string,source:string):Edge=>({from,to,kind,why,by:null,at:null,derived:source});
 type Rounded={id:number,role:string,draft:number|null,draft_rev:number|null};
 type Numbered={repo:string,number:number};
 type Asked={seq:number,subject:string,data:any};
 const says={
  subtask:(t:{id:number,parent:number})=>said(taskRef(t.id),taskRef(t.parent),'part-of','a subtask','task.parent'),
  work:(t:Numbered&{id:number})=>said(taskRef(t.id),itemRef(t.repo,t.number),'part-of','work on the item','task'),
  // The rounds of a draft: a task makes a revision, a writer continues one, a reader reviews one.
  round(t:Rounded):Edge[]{
   if(!t.draft||!t.draft_rev)return [];
   const writes=kindOf(t.role)==='writes';
   return [said(taskRef(t.id),revisionRef(t.draft,t.draft_rev),writes?'continues':'reviews',writes?'the revision it starts from':'the revision it reads','task.draft_rev')];
  },
  made:(r:{draft:number,n:number,task:number})=>said(taskRef(r.task),revisionRef(r.draft,r.n),'produces','the revision it made','draft_revision'),
  revision:(v:{draft:number,n:number},d:Numbered)=>said(revisionRef(v.draft,v.n),itemRef(d.repo,d.number),'part-of','a revision of the item\'s draft','draft'),
  // A planned step is part of its item; once opened, it produced its task.
  step:(p:Numbered&{id:number})=>said(planRef(p.id),itemRef(p.repo,p.number),'part-of','a planned step on the item','plan'),
  opened:(p:{id:number,task:number})=>said(planRef(p.id),taskRef(p.task),'produces','the task it opened','plan.task'),
  hold:(h:Numbered&{why:string})=>said(holdRef(h.repo,h.number),itemRef(h.repo,h.number),'blocks',h.why,'pr_hold'),
  // A question holds the task of the agent that asked, else what its room is about.
  question:(q:Asked,on:Ref)=>said(`question:${q.seq}`,q.data.from?.kind==='agent'&&q.data.from.task?taskRef(Number(q.data.from.task)):on,'blocks',String(q.data.text??'').split('\n')[0]!.slice(0,200),'room'),
  fixes(d:Numbered&{pull_url:string|null}):Edge[]{
   const pull=Number(/\/pull\/(\d+)$/.exec(d.pull_url??'')?.[1]??0);
   return pull?[said(itemRef(d.repo,pull),itemRef(d.repo,d.number),'fixes','the draft\'s pull request','draft')]:[];
  },
 };
 // The tasks that take part in a draft's rounds.
 const rounded={parent:null,kind:'issue'};

 /** Edges the hub's own tables say, around these vertices. */
 function derived(refs:Ref[]):Edge[]{
  const out:Edge[]=[];
  const tasks=refs.map(taskOf).filter((t):t is number=>t!==null);
  const plans=refs.map(planOf).filter((p):p is number=>p!==null);
  const items=refs.map(itemOf).filter(Boolean) as {repo:string,number:number}[];
  for(const t of tasks.length?db.find<{id:number,repo:string,number:number,parent:number|null}>('task',{id:oneOf(tasks)},{cols:['id','repo','number','parent']}):[]){
   if(t.parent!==null)out.push(says.subtask({id:t.id,parent:t.parent}));
   out.push(says.work(t));
  }
  for(const c of tasks.length?db.find<{id:number,parent:number}>('task',{parent:oneOf(tasks)},{cols:['id','parent'],order:'id'}):[])out.push(says.subtask(c));
  for(const t of tasks.length?db.find<Rounded>('task',{id:oneOf(tasks),...rounded},{cols:['id','role','draft','draft_rev']}):[])out.push(...says.round(t));
  for(const r of tasks.length?db.find<{draft:number,n:number,task:number}>('draft_revision',{task:oneOf(tasks)},{cols:['draft','n','task'],order:[['draft','asc'],['n','asc']]}):[])out.push(says.made(r));
  for(const ref of refs){
   const v=revisionOf(ref),r=v&&db.get<{task:number}>('draft_revision',v,{cols:['task']}),d=r&&db.get<Numbered>('draft',{id:v!.draft},{cols:['repo','number']});
   if(!v||!r||!d)continue;
   out.push(says.revision(v,d),says.made({...v,task:r.task}));
   for(const t of db.find<Rounded>('task',{draft:v.draft,draft_rev:v.n,...rounded},{cols:['id','role','draft','draft_rev'],order:'id'}))out.push(...says.round(t));
  }
  for(const p of plans.length?db.find<{id:number,repo:string,number:number,task:number|null}>('plan',{id:oneOf(plans)},{cols:['id','repo','number','task']}):[]){
   out.push(says.step(p));
   if(p.task!==null)out.push(says.opened({id:p.id,task:p.task}));
  }
  for(const ref of refs){const h=heldItem(ref),r=h&&db.get<{why:string}>('pr_hold',{repo:ci(h.repo),number:h.number},{cols:['why']});if(h&&r)out.push(says.hold({...h,why:r.why}))}
  for(const p of tasks.length?db.find<{id:number,task:number}>('plan',{task:oneOf(tasks)},{cols:['id','task']}):[])out.push(says.opened(p));
  for(const i of items){
   const it=itemRef(i.repo,i.number),h=db.get<{why:string}>('pr_hold',{repo:ci(i.repo),number:i.number},{cols:['why']});
   if(h)out.push(says.hold({...i,why:h.why}));
   for(const q of asks({subject:itemRoom(i.repo,i.number)}))out.push(says.question(q,it));
   for(const p of db.find<{id:number}>('plan',{repo:ci(i.repo),number:i.number},{cols:['id'],order:'id'}))out.push(says.step({...i,id:p.id}));
   for(const t of db.find<{id:number,parent:number|null}>('task',{repo:ci(i.repo),number:i.number},{cols:['id','parent'],order:'id'}))if(t.parent===null)out.push(says.work({...i,id:t.id}));
   for(const d of db.find<Numbered&{pull_url:string|null}>('draft',{repo:ci(i.repo),number:i.number},{cols:['repo','number','pull_url']}))out.push(...says.fixes(d));
  }
  return out;
 }

 // The batch read, for a reader that may see some repositories only (private-graph.ts). Rows are read once per table and
 // way of asking, however many vertices; then the rules above (says, open, evaluate) go over them.
 /** The number 0 is the project as a whole, no item. */
 const nowhere=(ref:Ref)=>/^(item|hold|checks):.+#0$/.test(ref);
 /** Reads what open, exists, evaluate and who may see them look at, for these vertices. */
 function loadAll(read:ReturnType<typeof ahead>,refs:readonly Ref[],rooms:ReadonlyMap<Ref,string>=new Map()){
  const ids=(of:(ref:Ref)=>number|null)=>refs.map(of).filter((n):n is number=>n!==null).map(id=>({id}));
  const plans=ids(planOf),revisions=refs.map(revisionOf).filter(v=>v!==null);
  const keys=(list:({repo:string,number:number}|null)[])=>list.filter(i=>i!==null).map(i=>({repo:ci(i.repo),number:i.number}));
  const checked=refs.map(checksOf);
  read.load('plan',plans);
  read.load('task',[...ids(taskOf),...[...rooms.values()].map(roomTask).filter(t=>t!==null).map(id=>({id})),
   ...plans.map(p=>read.get<{task:number|null}>('plan',p)?.task).filter(t=>typeof t==='number').map(id=>({id}))]);
  read.load('item',keys([...refs.map(itemOf),...checked]));
  read.load('pr_state',keys(checked));
  read.load('pr_hold',keys(refs.map(heldItem)));
  read.load('draft',revisions.map(v=>({id:v.draft})));
  read.load('draft_revision',revisions.flatMap(v=>[v,{draft:v.draft,n:v.n+1}]));
  read.load('memory',ids(noteOf));
 }
 /** Whether a reader of the repositories visible admits may see a vertex. What is of no repository, or not on this hub (null), only one who sees all may; a time says nothing of its own. */
 function mayRead(read:Reader,visible:(repo:string|null)=>boolean,rooms:ReadonlyMap<Ref,string>=new Map()){
  const repoOf=(ref:Ref):string|null|undefined=>{
   const named=itemOf(ref)??heldItem(ref)??checksOf(ref);if(named)return named.repo;
   const t=taskOf(ref);if(t!==null)return read.get<Numbered>('task',{id:t})?.repo;
   const p=planOf(ref);if(p!==null)return read.get<Numbered>('plan',{id:p})?.repo;
   const v=revisionOf(ref);if(v)return read.get<Numbered>('draft',{id:v.draft})?.repo;
   const room=rooms.get(ref);if(room===undefined)return null;
   const on=roomTask(room);return on===null?roomItem(room)?.repo:repoOf(taskRef(on));
  };
  return (ref:Ref)=>ref.startsWith('time:')||visible(repoOf(ref)?.toLowerCase()??null);
 }
 // An item is known by its row; a topic is only a name. Without one, an edge that names it makes it known (hop).
 const recorded=(ref:Ref,read:Reader)=>{const i=itemOf(ref);return i?read.exists('item',{repo:ci(i.repo),number:i.number}):topicOf(ref)===null&&exists(ref,read)};
 /** Whether each of these vertices is open, of those there are and the reader may see, in one read for all. */
 function seen(refs:readonly Ref[],visible:(repo:string|null)=>boolean):Map<Ref,boolean>{
  const read=ahead(db);loadAll(read,refs);
  const may=mayRead(read,visible);
  return new Map(refs.filter(r=>!nowhere(r)&&may(r)&&recorded(r,read)).map(r=>[r,open(r,read)]));
 }
 /**
  * The edges one link from these vertices (as parseRef gives them), in both directions, for a reader of the repositories
  * visible admits (in lower case; null: what is of none): whether each end is open, and what holds each vertex asked for.
  * An edge with an end the reader may not see is left out before it is evaluated, and a vertex there is not, or not for
  * this reader, is absent. held_by names holders the reader may see: none there never says that work may start.
  * Unlike derived it finds every edge from either end, and never the number 0.
  */
 function hop(refs:readonly Ref[],visible:(repo:string|null)=>boolean):{edges:Edge[],open:Map<Ref,boolean>,held_by:Map<Ref,Ref[]>}{
  const want=new Set(refs.filter(r=>!nowhere(r))),asked=[...want],read=ahead(db);
  const tasks=asked.map(taskOf).filter(t=>t!==null),plans=asked.map(planOf).filter(p=>p!==null);
  const items=asked.map(itemOf).filter(i=>i!==null),revisions=asked.map(revisionOf).filter(v=>v!==null);
  const mine=(x:Numbered)=>want.has(itemRef(x.repo,x.number));
  type TaskRow=Rounded&Numbered&{parent:number|null};type PlanRow=Numbered&{id:number,task:number|null};
  type DraftRow=Numbered&{id:number,pull_url:string|null};type Made={draft:number,n:number,task:number};
  const found:Edge[]=[];
  const own=read.find<TaskRow>('task',{id:oneOf(tasks)}),children=read.find<TaskRow>('task',{parent:oneOf(tasks)},'id');
  for(const t of [...own,...children])if(t.parent!==null)found.push(says.subtask({id:t.id,parent:t.parent}));
  for(const t of [...own,...read.find<TaskRow>('task',onItems(items),'id').filter(mine)])found.push(says.work(t));
  const steps=read.find<PlanRow>('plan',{id:oneOf(plans)});
  for(const p of [...steps,...read.find<PlanRow>('plan',onItems(items),'id').filter(mine)])found.push(says.step(p));
  for(const p of [...steps,...read.find<PlanRow>('plan',{task:oneOf(tasks)},'id')])if(p.task!==null)found.push(says.opened({id:p.id,task:p.task}));
  for(const h of read.find<Numbered&{why:string}>('pr_hold',onItems(items)).filter(mine))found.push(says.hold(h));
  // Drafts: the rounds, each revision's item, and the pull request that fixes the item, asked for by either number.
  const order=[['draft','asc'],['n','asc']] as const,drafts=read.find<DraftRow>('draft',onItems(items)).filter(mine);
  read.load('draft',revisions.map(v=>({id:v.draft})));
  const named=read.find<Made>('draft_revision',{draft:oneOf([...new Set(revisions.map(v=>v.draft))]),n:oneOf([...new Set(revisions.map(v=>v.n))])},order).filter(v=>want.has(revisionRef(v.draft,v.n)));
  for(const r of [...read.find<Made>('draft_revision',{task:oneOf(tasks)},order),...named])found.push(says.made(r));
  for(const v of [...named,...read.find<Made>('draft_revision',{draft:oneOf(drafts.map(d=>d.id))},order)]){
   const d=read.get<Numbered>('draft',{id:v.draft});if(d)found.push(says.revision(v,d));
  }
  for(const t of [...read.find<Rounded>('task',{id:oneOf(tasks),...rounded}),
   ...read.find<Rounded>('task',{draft:oneOf([...new Set(named.map(v=>v.draft))]),draft_rev:oneOf([...new Set(named.map(v=>v.n))]),...rounded},'id')])found.push(...says.round(t));
  const pulls=items.length?read.find<DraftRow>('draft',{pull_url:notNull,...raw('(in (lower repo) @repos)',{repos:[...new Set(items.map(i=>i.repo))]})}):[];
  for(const d of [...drafts,...pulls])found.push(...says.fixes(d));
  // Open questions: in the rooms of the items and tasks asked for, and where these tasks' agents asked in an item's or a task's.
  const rooms=new Map<Ref,string>(),asking=tasks.length?db.find<{room:string}>('message',{kind:'question',from_task:oneOf(tasks)},{cols:['room']}).map(m=>m.room):[];
  for(const q of asksIn([...new Set([...items.map(i=>itemRoom(i.repo,i.number)),...tasks.map(taskRoom),...asking.filter(r=>roomItem(r)||roomTask(r)!==null)])])){
   const i=roomItem(q.subject),e=says.question(q,i?itemRef(i.repo,i.number):taskRef(roomTask(q.subject)!));
   rooms.set(e.from,q.subject);found.push(e);
  }

  // The drawn edges, and with them those to the items of the planned steps, whose gates may hold the steps too.
  const key=(e:Edge)=>`${e.from}|${e.to}|${e.kind}`,ofItem=new Map(steps.filter(p=>p.number).map(p=>[planRef(p.id),itemRef(p.repo,p.number)]));
  const drawn=asked.length?[...stored({src:oneOf(asked)}),...stored({dst:oneOf([...new Set([...asked,...ofItem.values()])])})]:[];
  const all=new Map<string,Edge>();
  for(const e of [...drawn,...found])if(!all.has(key(e))&&!nowhere(e.from)&&!nowhere(e.to))all.set(key(e),e);
  loadAll(read,[...new Set([...asked,...[...all.values()].flatMap(e=>[e.from,e.to])])],rooms);
  const may=mayRead(read,visible,rooms),seenEdges=[...all.values()].filter(e=>may(e.from)&&may(e.to));
  const edges=seenEdges.filter(e=>want.has(e.from)||want.has(e.to));

  const ends=new Set(edges.flatMap(e=>[e.from,e.to])),there=asked.filter(r=>ends.has(r)||may(r)&&recorded(r,read));
  const into=new Map<Ref,Edge[]>();
  for(const e of seenEdges)if(e.kind==='blocks')(into.get(e.to)??into.set(e.to,[]).get(e.to)!).push(e);
  // Each drawn edge is evaluated once, whatever it holds. The gates of the hub's own records stand as long as they are there.
  const judged=new Map<Edge,Outcome>();
  const judge=(e:Edge)=>{let o=judged.get(e);if(!o)judged.set(e,o=evaluate(e,read));return o};
  const held_by=new Map<Ref,Ref[]>();
  for(const ref of there){
   const item=ofItem.get(ref);
   held_by.set(ref,[...new Set([...(into.get(ref)??[]).filter(e=>e.derived||judge(e).status!=='satisfied'),
    ...(item?into.get(item)??[]:[]).filter(e=>!e.derived&&passesOn(judge(e))&&judge(e).status!=='satisfied')].map(e=>e.from))]);
  }
  // A question found here is an open one: open() would ask the log for each again.
  const told=new Set([...there,...ends,...[...held_by.values()].flat()]);
  return {edges,held_by,open:new Map([...told].map(r=>[r,rooms.has(r)||open(r,read)]))};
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
 const evaluate=(e:Edge,read:Reader=db)=>outcome(read,e,itemOf(e.from),planOf(e.to)!==null||heldItem(e.to)!==null,{now:store.now(),hold:heldItem(e.to)!==null});
 // Questions nobody answered nor put aside, for the lead or a person.
 const asks=(where:Record<string,any>)=>eventsOf(db,{type:'room.message',...where}).filter(e=>e.data.kind==='question'&&!db.exists('need_dismissed',{seq:e.seq})&&!repliedTo(db,e));
 // The same for many rooms, in one read of the log for the questions and one for their replies.
 const asksIn=(rooms:string[])=>{
  const qs=rooms.length?eventsOf(db,{type:'room.message',subject:oneOf(rooms),data:like('%"kind":"question"%')}).filter(e=>e.data.kind==='question'):[];
  const put=new Set(qs.length?db.find<{seq:number}>('need_dismissed',{seq:oneOf(qs.map(q=>q.seq))},{cols:['seq']}).map(d=>d.seq):[]),had=answered(db,qs);
  return qs.filter(q=>!put.has(q.seq)&&!had.has(q.seq));
 };
 const outcomes=(dst?:Ref)=>stored({kind:'blocks',...dst?{dst}:{}}).map(e=>evaluate(e));
 // Of an item's explicit gates, those that also hold the planned work on it: legacy item links remain backlog-only.
 const passesOn=(gate:Outcome)=>gate.condition!=='closure';
 function dependencies(ref:Ref){
  const id=planOf(ref);
  const step=id===null?null:db.get<{repo:string,number:number}>('plan',{id},{cols:['repo','number']});
  const rows=outcomes(ref);
  if(step){
   // Explicit item gates also hold the planned work on that item (passesOn).
   // Keep the whole path for explanations.
   for(const gate of outcomes(itemRef(step.repo,step.number)))if(passesOn(gate)){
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
  open:(ref:Ref)=>open(ref),holders,outcomes,dependencies,hop,seen,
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
