import {LEAD_WIRE} from '../shared/bus';
import type {Backlog} from './backlog';
import {agentsOf,draftsOf,takes,toolsOf,type Coordinator,type Task} from './coordinator';
import {eventsOf,latestRevision,liveDraft,repliedTo,revisionAt,reviewsDraft} from './drafts';
import {graph,itemOf,itemRef,planRef,type Ref} from './graph';
import {unresolvedRefusal,type Plan} from './plans';
import {overlap,pathsSaid,triageOf} from './quality';
import {ci,gt,oneOf} from './rdb';
import {createRoom,itemRoom} from './rooms';
import type {Store} from './store';
import type {Until} from './turns';

const steps={
 'lead-decides':'Inspect the last result and decide whether to retry, close or give the next step.',
 'fixed-elsewhere':'Check the fixing pull. Ask an operator for task_scope_correct or draft_waive only if justified.',
 'out-of-rounds':'Review the findings and decide whether another round is justified.',
 'held-green':'Verify pr_status and the hold reason; ask the holder to release or explain the wait.',
 'plan-refused':'Inspect the refusal and replace the plan if still needed.',
 'no-eligible-node':'Restore a compatible worker or correct the task requirements.',
 'hold-overtaken':'Check the held draft against the default branch as it is now, then release it, give a round that brings it up (draft_round), or keep the hold and say why.',
 'draft-blocked':'Check the approved draft against the default branch as it is now and settle what keeps it from publication (a review, a waiver, a consolidation), or give a round that brings it up.',
 'deferred-overlap':'The deferral still stands and the hub gave nothing. Compare the published pull request\'s hunks in the shared paths with what this item needs: give it (item_give) if they are independent, defer it again with why (backlog_decide), or keep it as it is.',
};
// lead-decides after a part of the issue merged (evidence): what is left is a decision, not a writer by default.
const residual='Read the merged part and the unclaimed ACCEPT lines; give a scoped writer (item_give scope), plan it (item_plan), skip or defer it with why (backlog_decide), or close the issue.';
// What keeps an approved draft from publication that no agent settles by itself (drafts.ts blockers).
const leadBlockers=new Set(['approval-before-reopen','consolidation-unreviewed','verdict-unclear','verdict-missing','timeline-unread','publish-refused']);
type Reason=keyof typeof steps;
type Episode={id:number,since:number,acknowledged:boolean};
type Source={repo:string,number:number,reason:Reason,detail:string,task?:number,plan?:number,head?:string|null,revision?:number|null,role?:string,stamp?:number,question?:number,
 evidence?:Record<string,unknown>};

// Read only evidence the hub actually has. In particular a closed vertex is not proof
// of a merge. Keep this adapter separate from the graph's scheduling semantics.
function upstream(store:Store,root:Ref){
 const {db}=store,kg=graph(store);
 const paths:{path:Ref[],state:string}[]=[],seen=new Set<Ref>([root]);
 const queue:Ref[][]=[[root]];
 for(const path of queue){
  // Walk graph paths backwards. Keep the target item in inherited paths without
  // expanding its legacy links, which do not apply to the plan.
  const deps=kg.dependencies(path.at(-1)!).sort((a,b)=>a.path.length-b.path.length||a.path[0].localeCompare(b.path[0]));
  for(const {path:dependency} of deps){
   const src=dependency[0],steps=dependency.slice(0,-1).reverse();
   if(seen.has(src)||steps.some(r=>path.includes(r)))continue;
   seen.add(src);
   const next=[...path,...steps];queue.push(next);
   let state='unknown';
   if(src.startsWith('item:')){
    const i=itemOf(src)!;
    const item=db.get<{state:string,merged:number,kind:string}>('item',{repo:ci(i.repo),number:i.number});
    if(item)state=item.kind==='pr'&&item.merged===1?'merged':item.state;
   }else state=db.get<{state:string}>(src.startsWith('task:')?'task':'plan',{id:Number(src.split(':')[1])})?.state??state;
   paths.push({path:next,state});
   if(paths.length===64)return paths;
  }
 }
 return paths;
}

export function leadActions(store:Store,coord:Coordinator,work:Backlog,log:(line:Record<string,unknown>)=>void){
 const {db}=store;
 // A cold status cache (read budget or GitHub outage) isn't evidence that a
 // decision cleared. Keep its receipt privately until we can classify again.
 const decision=(a:Source)=>a.reason==='lead-decides'?itemRef(a.repo,a.number):null;
 let active=new Map<string,{episode:Episode,decision:Ref|null}>();
 // The opening event's sequence is the episode id. A resolved condition recurring at
 // the very same head therefore gets a fresh id. Replay never sends a message.
 for(const e of eventsOf(db,{type:oneOf(['hub.actionable','hub.action_ack','hub.action_end'])})){
  const {key,id,since}=e.data;
  if(e.type==='hub.actionable')active.set(key,{episode:{id:e.seq,since,acknowledged:false},decision:decision(e.data)});
  else if(active.get(key)?.episode.id===id){
   if(e.type==='hub.action_end')active.delete(key);
   else active.get(key)!.episode.acknowledged=true;
  }
 }
 let stopped=false,generation=0;
 async function scan(){
  const start=generation;
  const report=await work.list(); // before match/report truncation and regardless of idle agents
  if(stopped||start!==generation)return null;
  const projects=new Set(report.projects.map(p=>p.repo.toLowerCase()));
  const live=db.find<Task>('task',{state:oneOf(['open','assigned','waiting'])});
  const busy=new Set(live.map(t=>itemRef(t.repo,t.number)));
  const plans=db.find<Plan>('plan',{}, {order:'id'});
  const planned=new Set(plans.filter(p=>p.state==='planned').map(p=>itemRef(p.repo,p.number)));
  const nodes=db.find<{projects:string,account:number|null,detail:string}>('node',{online:1,hold:0,agents:gt(0)})
   .map(n=>({chosen:JSON.parse(n.projects),account:n.account,tools:toolsOf(n.detail),ready_agents:agentsOf(n.detail),drafts:draftsOf(n.detail)}));
  const questions=(room:string)=>eventsOf(db,{type:'room.message',subject:room})
   .filter(q=>q.data.kind==='question'&&!db.exists('need_dismissed',{seq:q.seq})&&!repliedTo(db,q));
  const pending=new Map<string,Source>();
  function add(a:Source){
   const {repo,number,reason}=a,ref=itemRef(repo,number);
   // A refused step is itself what the planned steps on its item may be waiting for: planning does not hide it.
   if(!projects.has(repo.toLowerCase())||(!a.task&&(busy.has(ref)||planned.has(ref)&&reason!=='plan-refused')))return;
   const item=db.get<{head:string|null,state:string}>('item',{repo:ci(repo),number});
   if(!a.task&&item?.state==='closed')return;
   const d=liveDraft(db,repo,number);
   const head=a.head??item?.head??work.peek(repo,number)?.s?.head.sha??null;
   const revision=a.revision??(d?latestRevision(db,d.id)?.n:null)??null;
   const key=JSON.stringify([ref,reason,head,d?.id,revision,a.task,a.plan,a.stamp]);
   pending.set(key,{...a,head,revision});
  }
  // An approved draft that is not published (held, or blocked by what only the lead or a person settles) and that
  // something overtook: a merge into the default branch changing its files (draft.behind) at its latest revision
  // after the hold, or for a hold a newer revision. Unchanged since, it waits and is not listed. stamp: the newest
  // such merge, so each new one is an episode of its own.
  function overtaken(repo:string,number:number,hold:{at:number}|null,why:string){
   const d=liveDraft(db,repo,number);
   if(!d||d.state!=='open')return;
   const last=latestRevision(db,d.id);
   if(!last||!db.exists('task',{credit_selection:null,draft:d.id,draft_rev:last.n,parent:null,state:'done',verdict:'approve',stale_at:null}))return;
   const since=hold?.at??last.created_at;
   const merges=db.find<{seq:number,data:string}>('event',{type:'draft.behind',subject:`${d.repo}#${d.number}`,ts:gt(since)},{order:'seq',cols:['seq','data']})
    .map(e=>({seq:e.seq,...JSON.parse(e.data)})).filter(e=>e.draft===d.id&&e.revision===last.n);
   const revised=!!hold&&last.created_at>hold.at;
   if(!merges.length&&!revised)return;
   const m=merges.at(-1);
   const after=hold?'after the hold':`after revision ${last.n}`;
   const evidence={draft:d.id,revision:last.n,...merges.length?{merged:merges.map(e=>e.merged?.number).filter(Number.isSafeInteger),files:[...new Set(merges.flatMap(e=>e.files??[]))].slice(0,20)}:{},...revised?{revised_after_hold:true}:{}};
   add({repo,number,reason:hold?'hold-overtaken':'draft-blocked',revision:last.n,stamp:m?.seq??0,evidence,
    detail:`revision ${last.n} of its draft is approved and ${hold?'held':'blocked'} (${why.length>240?why.slice(0,239)+'…':why}); ${m?`#${m.merged?.number} merged ${after} and changes ${(m.files??[]).slice(0,5).join(', ')}`:`revision ${last.n} came ${after}`}`});
  }
  // An item the lead deferred until other items (backlog_decide defer, no time) whose every named item that is still
  // open has a published draft at its latest revision, with nothing live on the issue or its pull request, and at
  // least one in the same project whose published revision's files touch this item's triage PATHS. The deferral
  // stands; the lead may compare the hunks and give it earlier. Only what the hub recorded is read: the decision's
  // named items, the triage's PATHS and the published revision's files, never the decision's why. stamp: the newest
  // draft.published of an overlapping item, so each new publication is an episode of its own.
  function deferredOverlap(repo:string,number:number,entries:{repo:string,number:number,next_role:string}[]){
   const paths=pathsSaid(triageOf(db,repo,number)?.output)??[];
   if(!paths.length||!entries.length)return;
   const named=new Map<string,Until['items'][number]>();
   for(const e of entries){
    const r=work.turns.row(e);
    if(r?.decision!=='defer'||!r.until)return;
    const u:Until=JSON.parse(r.until);
    // A time is an explicit wait: not to be reassessed early.
    if(u.at!==null||!u.items.length)return;
    for(const i of u.items)named.set(itemRef(i.repo,i.number),i);
   }
   const shared:{number:number,pull:number,revision:number,paths:string[]}[]=[];
   let stamp=0;
   for(const i of named.values()){
    const state=db.get<{state:string}>('item',{repo:ci(i.repo),number:i.number},{cols:['state']})?.state;
    if(state!==undefined&&state!=='open')continue;
    const d=liveDraft(db,i.repo,i.number);
    const pull=Number(/\/pull\/(\d+)$/.exec(d?.pull_url??'')?.[1]);
    if(!d||d.state!=='published'||d.published_rev===null||d.pending_rev!==null||!Number.isSafeInteger(pull))return;
    // A newer revision not published yet, or work live on the issue or its pull request: still in flight.
    if(latestRevision(db,d.id)?.n!==d.published_rev||busy.has(itemRef(i.repo,i.number))||busy.has(itemRef(i.repo,pull)))return;
    const published=eventsOf(db,{type:'draft.published',subject:`${d.repo}#${d.number}`}).filter(e=>e.data.draft===d.id&&e.data.revision===d.published_rev).at(-1);
    if(!published)return;
    if(i.repo.toLowerCase()!==repo.toLowerCase())continue;
    const files:string[]=JSON.parse(revisionAt(db,d.id,d.published_rev)?.files??'[]');
    const both=overlap(paths,files);
    if(!both.length)continue;
    shared.push({number:i.number,pull,revision:d.published_rev,paths:both});
    stamp=Math.max(stamp,published.seq);
   }
   if(!shared.length)return;
   add({repo,number,reason:'deferred-overlap',stamp,evidence:{deferred_until:shared},
    detail:`deferred until ${[...named.values()].map(i=>i.repo.toLowerCase()===repo.toLowerCase()?`#${i.number}`:`${i.repo}#${i.number}`).join(', ')}; ${shared.map(s=>`#${s.number} is published as #${s.pull} (revision ${s.revision}) with no live work and shares ${s.paths.slice(0,5).join(', ')}`).join('; ')}`});
  }
  const unknown=new Set<Ref>();
  for(const a of report.accounted){
   const {repo,number,reason,detail}=a;
   if(reason==='status-pending')unknown.add(itemRef(repo,number));
   if(reason==='asked'){
    // Questions remain authoritative: surface the underlying decision, but never
    // send another wake or turn receipt into an answer, grant or scope change.
    for(const q of questions(itemRoom(repo,number))){
     const why=q.data.about==='rounds'?'out-of-rounds':q.data.about;
     if(why==='fixed-elsewhere'||why==='lead-decides'||why==='out-of-rounds')
      add({repo,number,reason:why,detail:q.data.text,question:q.seq});
    }
   }
   if(reason==='decided')deferredOverlap(repo,number,report.decided.filter(d=>d.repo.toLowerCase()===repo.toLowerCase()&&d.number===number));
   if(reason==='draft'&&a.blockers?.length&&a.blockers.every(b=>leadBlockers.has(b)))overtaken(repo,number,null,a.detail);
   if(reason==='lead-decides'||reason==='fixed-elsewhere'||reason==='out-of-rounds'){
    if(a.head!==undefined){
     // Failed reads retain the previous status. Never relabel that decision
     // with a newer head (including the pull behind a published draft).
     const current=db.get<{head:string|null}>('item',{repo:ci(repo),number:a.ref??number})?.head;
     if(!a.head||current&&current!==a.head)continue;
    }
    add({repo,number,reason,detail,head:a.head,...a.evidence?{evidence:a.evidence}:{}});
   }
  }
  for(const t of live)if(t.state==='open'){
   const needs=coord.needs(t),run=coord.runNeeds(t);
   if(coord.role(t.role,t.repo)&&nodes.some(n=>takes(n,{...t,needs,run,reviews:reviewsDraft(t)})))continue;
   add({repo:t.repo,number:t.number,task:t.id,role:t.role,reason:'no-eligible-node',detail:`Task ${t.id} (${t.role}) needs ${needs.join(', ')||'a compatible agent'}`,
    head:t.kind==='pr'?t.ref:null,revision:t.draft_rev});
  }
  // A replacement or later work answers a refusal, except while a planned step still waits for it (blocks):
  // only plan_cancel (or unlinking) lets that go (plans.ts).
  const due=new Set(plans.filter(p=>p.state==='planned').map(p=>planRef(p.id)));
  const waited=new Set(db.find<{src:string,dst:string}>('edge',{kind:'blocks'},{cols:['src','dst']}).filter(e=>due.has(e.dst)).map(e=>e.src));
  for(const p of plans)if(unresolvedRefusal(db,p)||p.state==='refused'&&waited.has(planRef(p.id))){
   add({repo:p.repo,number:p.number,role:p.role,plan:p.id,reason:'plan-refused',detail:p.detail??p.why});
  }
  for(const h of db.find<{repo:string,number:number,why:string,at:number}>('pr_hold',{})){
   const {repo,number}=h;
   // A draft hold (draft_hold, under the issue's number) on an approved draft that something overtook since.
   overtaken(repo,number,h,h.why);
   const row=db.get<{status:string}>('pr_state',{repo:ci(repo),number});
   if(!row)continue;
   const s=JSON.parse(row.status);
   if(s.blockers?.length!==1||s.blockers[0]!=='held')continue;
   const head=db.get<{head:string}>('item',{repo:ci(repo),number})?.head;
   if(head&&head!==s.head)continue;
   add({repo,number,head:s.head,reason:'held-green',detail:h.why,stamp:h.at});
  }
  const now=store.now();
  const updated=new Map(active);
  const rows=store.write(emit=>{
   for(const [key,{episode:{id},decision}] of active)if(!pending.has(key)&&!(decision&&unknown.has(decision))){
    emit('hub.action_end',String(id),{key,id});updated.delete(key);
   }
   return Array.from(pending,([key,a])=>{
    const {repo,number,reason}=a,room=itemRoom(repo,number);
    const root=a.plan?planRef(a.plan):itemRef(repo,number);
    const action={...a,owner:'lead',next:a.reason==='lead-decides'&&a.evidence?residual:steps[reason],upstream:upstream(store,root)};
    let episode=active.get(key)?.episode;
    if(!episode){
     const e=emit('hub.actionable',root,{key,since:now,...action});
     episode={id:e.seq,since:now,acknowledged:false};updated.set(key,{episode,decision:decision(a)});
     // plans already directs its refusal; prs directs the transition to only a lead hold.
     const told=reason==='held-green'&&eventsOf(db,{type:'room.message',subject:room}).some(m=>m.data.hold_at===a.stamp&&m.data.head===a.head)
      // draft.behind told the lead of that merge in this room already.
      ||(reason==='hold-overtaken'||reason==='draft-blocked')&&!!a.stamp
      // A deferral's reassessment is private: told only in the drain's note in the follow-ups room (reconcile.ts),
      // never in the item's room, which others may read.
      ||reason==='deferred-overlap';
     if(!a.question&&!told&&!a.plan){
      createRoom(emit,store,room,false);
      emit('room.message',room,{from:{kind:LEAD_WIRE,name:'hub'},kind:'note',mentions:['lead'],for:LEAD_WIRE,action:e.seq,
       text:`@lead ${repo}#${number}: ${reason}. ${action.next} See lead_actions #${e.seq}.`});
     }
    }
    return {...action,...episode,age_ms:Math.max(0,now-episode.since)};
   });
  });
  active=updated;
  return rows;
 }
 let running:ReturnType<typeof scan>|null=null;
 async function list(){
  for(;;){
   const rows=await (running??=scan().finally(()=>{running=null}));
   if(rows||stopped)return rows??[];
  }
 }
 let timer:ReturnType<typeof setTimeout>|undefined;
 function schedule(ms:number){
  if(stopped)return;
  if(timer)clearTimeout(timer);
  timer=setTimeout(()=>{timer=undefined;void list().catch(error=>log({level:'warn',job:'lead-actions',error:String(error)}))
   .finally(()=>{if(!timer)schedule(60_000)})},ms);
  timer.unref();
 }
 const off=store.listen(e=>{
  if(!/^(task|node|project|role|plan|item|pr|draft|graph|backlog|room)\./.test(e.type)||
   /^(task\.(journal|usage|checkpoint|instructed)|room\.created)$/.test(e.type)||(e.data?.action||e.data?.reconcile)&&e.type==='room.message')return;
  generation++;schedule(1500);
 });
 schedule(1500);
 return {list,ack(id:number,by:string){
  for(const [key,{episode:e}] of active)if(e.id===id){
   if(!e.acknowledged){store.write(emit=>emit('hub.action_ack',String(id),{id,key,by}));e.acknowledged=true}
   return true;
  }
  return false;
 },stop(){stopped=true;off();if(timer)clearTimeout(timer)}};
}
export type LeadActions=ReturnType<typeof leadActions>;
