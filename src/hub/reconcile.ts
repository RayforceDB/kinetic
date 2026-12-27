import {isRoom,LEAD_WIRE} from '../shared/bus';
import type {Accounted,PartEvidence} from './backlog';
import {itemOf,planRef} from './graph';
import type {LeadActions} from './lead-actions';
import {ci,gt,oneOf} from './rdb';
import {createRoom,followUpsRoom,itemRoom} from './rooms';
import type {Emit,Store} from './store';

// What the lead gets when the queue drains (HUB.md, Lead actions: at a drain). On the check that finds free agents
// with nothing they may take (capacity.ts, as for hub.idle), whether other work still runs or nothing does, the hub reads lead_actions and the backlog's
// accounted items and writes a private hub.reconcile: follow_ups, the open lead_actions that no task, plan, rule,
// hold or question is taking further, and waits, the items that wait for something named. A project whose
// follow-ups hold an episode the last hub.reconcile did not list gets one @lead note, for the lead's wire, in its
// follow-ups room (#lead/follow-ups/OWNER/REPO), which only the lead and the operators read: a held or approved draft
// that is not published is nobody else's to see. A room of that name that anyone else may read (public, or a task's)
// takes no note, and none goes elsewhere: the follow-ups stay in lead_actions and hub.reconcile. No note either when
// the lead was told of each such episode already while agents sat free (its own wake, the merge's draft.behind
// note, the plan's refusal): one change, one notice. What was told while agents were busy is
// told again once when they are free, which is what the reconciliation is for. The note names only that
// project's items, the public pull requests and counts behind them (never a task or a plan), and the
// lead_actions ids: details and evidence (a hold's why, ACCEPT lines) stay in lead_actions and hub.reconcile. hub.reconcile is written when the follow-ups differ from those it last listed. Episode ids decide
// what is new, so the same follow-ups after a restart, a reconnect, an ack, a slot that frees or the final drain are
// no news, and a new head, revision, merge or a decision that ended is (a new episode).
// Nothing is opened, given, released, published or merged here.

type Row=Awaited<ReturnType<LeadActions['list']>>[number];
type Up={path:string[],state:string};
// Accounted reasons that wait for something named: listed, never a wake. github-draft: a person's pull request
// that is a draft on GitHub is its author's until marked ready, whatever its reviews, head or prerequisites.
const waitReasons=new Set(['in-flight','held','asked','decided','planned','blocked','waits','draft','ready-to-publish','ready-to-merge','fixed-by','status-pending','github-draft']);
const waitsMost=50;
const key=(repo:string,number:number)=>`${repo.toLowerCase()}#${number}`;

export function reconciler(store:Store){
 const {db}=store;
 // The episodes the last hub.reconcile listed: what the lead was told already, across restarts (null: none yet, so
 // the first idle check is told, waits alone included).
 const lastRow=db.get<{data:string}>('event',{type:'hub.reconcile'},{order:[['seq','desc']],cols:['data']});
 let told:Set<number>|null=lastRow?new Set((JSON.parse(lastRow.data).follow_ups??[]).map((f:{id:number})=>f.id)):null;
 // A deferred-overlap, pair-testable or brief-too-large episode opened again at the same inputs (earlier: the same key's
 // episodes before it, lead-actions.ts), after work or a reconnect that changed nothing, is no news when any hub.reconcile listed one of those.
 // An episode's answer never changes once it ended, so it is read once per id, here or after a restart.
 const listed=new Map<number,boolean>();
 function toldBefore(r:Row){
  const ids=r.earlier;
  if(!ids?.length)return false;
  if(ids.some(id=>told?.has(id)))return true;
  let found=listed.get(r.id);
  if(found===undefined){
   const want=new Set(ids);
   found=db.find<{data:string}>('event',{type:'hub.reconcile',seq:gt(Math.min(...ids))},{order:'seq',cols:['data']})
    .some(e=>(JSON.parse(e.data).follow_ups??[]).some((f:{id:number})=>want.has(f.id)));
   listed.set(r.id,found);
  }
  return found;
 }

 // heldSince: while the quiet window holds hub.idle back (capacity.ts), the seq from which agents sit free; null when
 // it does not.
 function plan(rows:Row[],accounted:Accounted[],heldSince:number|null=null){
  // A question waits for its answer and a green held pull request for its holder (nudges ask about both):
  // they stay in lead_actions with their own wake, and are waits here.
  // A task whose only compatible nodes drain for an update (node-updating) waits too, with no wake, until it stalls
  // (update-stalled, a follow-up).
  // So does a draft refused more rounds that the hub has not asked about yet (undecided).
  const follow=rows.filter(r=>!r.question&&!r.undecided&&r.reason!=='held-green'&&r.reason!=='node-updating');
  const followed=new Set(follow.map(r=>key(r.repo,r.number)));
  const waits:{repo:string,number:number,reason:string,lead_action?:number}[]=[];
  for(const r of rows)if(!follow.includes(r))waits.push({repo:r.repo,number:r.number,reason:r.question?'asked':r.undecided?'undecided':r.reason==='node-updating'?'node-updating':'held',lead_action:r.id});
  const seen=new Set(waits.map(w=>key(w.repo,w.number)));
  for(const a of accounted){
   const k=key(a.repo,a.number);
   if(!waitReasons.has(a.reason)||followed.has(k)||seen.has(k))continue;
   seen.add(k);waits.push({repo:a.repo,number:a.number,reason:a.reason});
  }
  const counts:Record<string,number>={};
  for(const w of waits)counts[w.reason]=(counts[w.reason]??0)+1;
  // Since when agents sit free with nothing to take (the hub.idle in force, or the spell the quiet window holds it
  // back from), and for each follow-up the notice that already told the lead of it, if one came since then.
  const spell=db.get<{seq:number,type:string}>('event',{type:oneOf(['hub.idle','hub.busy','hub.underused'])},{order:[['seq','desc']],cols:['seq','type']});
  const idleSince=spell?.type==='hub.idle'?spell.seq:heldSince??Infinity;
  const toldIdle=new Map<number,number>();
  for(const r of follow)if(!told?.has(r.id)){
   const n=noticeOf(r);
   if(n!==null&&n>idleSince)toldIdle.set(r.id,n);
  }
  const again=new Set(follow.filter(r=>!told?.has(r.id)&&toldBefore(r)).map(r=>r.id));
  const fresh=follow.filter(r=>!told?.has(r.id)&&!again.has(r.id));
  const changed=!told||follow.some(r=>!told!.has(r.id))||follow.length!==told.size;
  const follow_ups=follow.map(r=>({id:r.id,repo:r.repo,number:r.number,reason:r.reason,detail:r.detail,next:r.next,upstream:r.upstream,
   ...r.evidence?{evidence:r.evidence}:{},...r.head?{head:r.head}:{},...r.revision!=null?{revision:r.revision}:{},
   ...r.task?{task:r.task}:{},...r.plan?{plan:r.plan}:{},age_ms:r.age_ms,acknowledged:r.acknowledged,new:!told?.has(r.id)&&!again.has(r.id),
   ...toldIdle.has(r.id)?{notice:toldIdle.get(r.id)}:{}}));
  return {follow_ups,waits:{counts,items:waits.slice(0,waitsMost),total:waits.length},fresh,changed,summary:{open:follow.length,new:fresh.length}};
 }
 type Plan=ReturnType<typeof plan>;

 // The notice that told the lead of a follow-up when its episode opened: its own wake in the item's room
 // (lead-actions.ts), the merge's draft.behind (stale-drafts.ts writes its @lead note with it), or the plan's
 // refusal (plans.ts). null: none.
 function noticeOf(r:Row):number|null{
  if((r.reason==='hold-overtaken'||r.reason==='draft-blocked')&&r.stamp)return r.stamp;
  if(r.plan)return db.get<{seq:number}>('event',{type:'plan.refused',subject:planRef(r.plan)},{order:[['seq','desc']],cols:['seq']})?.seq??null;
  return db.find<{seq:number,data:string}>('event',{type:'room.message',subject:itemRoom(r.repo,r.number),seq:gt(r.id)},{order:'seq',limit:20,cols:['seq','data']})
   .find(m=>JSON.parse(m.data).action===r.id)?.seq??null;
 }
 // A project's own items only: another project's items, and tasks and plans (whose ids and paths are the
 // lead's, in lead_actions), are counted, never named.
 function upstreamLine(repo:string,ups:Up[]){
  const mine:string[]=[];let steps=0,other=0;
  for(const u of ups){
   const src=u.path.at(-1)!;
   const item=itemOf(src);
   const r=item?.repo??db.get<{repo:string}>(src.startsWith('task:')?'task':'plan',{id:Number(src.split(':')[1])},{cols:['repo']})?.repo;
   if(!r||r.toLowerCase()!==repo.toLowerCase())other++;
   else if(item)mine.push(`#${item.number} (${u.state})`);
   else steps++;
  }
  return mine.length||steps||other?[...mine.slice(0,5),...mine.length>5?[`${mine.length-5} more`]:[],...steps?[`${steps} task${steps===1?'':'s'} or plan${steps===1?'':'s'}`]:[],...other?[`${other} outside this project`]:[]].join(', '):'none';
 }
 function evidenceLine(f:Plan['follow_ups'][number]){
  const e=f.evidence as Partial<PartEvidence>&{merged?:number[],revised_after_hold?:boolean,
   deferred_until?:{number:number,pull:number,revision:number,paths:string[]}[],
   roles?:string[],revision?:number,published?:{pull:number,revision:number},sibling?:{number:number,pull?:number,revision?:number,merged?:boolean,base?:string,head:string},paths?:string[],link?:string[]}|undefined;
  if(!e)return '';
  if(f.reason==='pair-testable'&&e.sibling){
   const s=e.sibling,paths=e.paths??[];
   return ` Revision ${e.revision} is approved and not published${e.published?` (#${e.published.pull} has revision ${e.published.revision})`:''}; ${s.merged?`#${s.number} merged into ${s.base} after its last approving read`:`#${s.number} was published after its last approving read as #${s.pull} (revision ${s.revision})`}, public head ${s.head.slice(0,12)}; `+
    `${paths.length?`both change ${paths.slice(0,5).join(', ')}${paths.length>5?` and ${paths.length-5} more`:''}`:`linked: ${(e.link??[]).join('; ')}`}. Read at revision ${e.revision} by ${e.roles?.length?e.roles.join(', '):'no read role'}. Nothing was given.`;
  }
  // Paths are the project's own, and this note is read only by the lead and the operators.
  if(e.deferred_until)return ` Deferred until ${e.deferred_until.map(d=>`#${d.number}, published as #${d.pull} (revision ${d.revision}) with no live work, which shares ${d.paths.slice(0,5).join(', ')}${d.paths.length>5?` and ${d.paths.length-5} more`:''}`).join('; ')}. The deferral stands.`;
  if(e.part_pulls){
   const counts=['covered','partial','remaining','unknown','conflict'].map(status=>`${e.criteria?.filter(c=>c.status===status).length??0} ${status}`);
   return ` ${e.part_pulls.map(n=>`#${n}`).join(', ')} merged as a part; ${e.unclaimed_accept?.length??0} of ${e.accept_total??0} ACCEPT lines unclaimed (includes legacy quotation matching)${e.accept_left_out?`, ${e.accept_left_out} more past the first ${e.accept_total} left out of the count`:''}. `+
    `Writer reports (unverified): ${counts.join(', ')}${e.claims_omitted?', some records omitted':''}.`;
  }
  const parts=[e.merged?.length?`${e.merged.map(n=>`#${n}`).join(', ')} merged since and change${e.merged.length===1?'s':''} its files`:'',e.revised_after_hold?'a newer revision came after the hold':''].filter(Boolean);
  return parts.length?` ${parts.join('; ')}.`:'';
 }
 // In a write: the hub.reconcile, and the notes of the projects with a new follow-up.
 function write(emit:Emit,p:Plan){
  const e=emit('hub.reconcile','hub',{follow_ups:p.follow_ups,waits:p.waits,...p.summary},false);
  const by=new Map<string,Plan['follow_ups']>();
  for(const f of p.follow_ups)by.set(f.repo.toLowerCase(),[...by.get(f.repo.toLowerCase())??[],f]);
  for(const [lower,list] of by){
   // Told already of every new one while agents sat free: no second notice for the same change.
   if(!list.some(f=>f.new&&!f.notice))continue;
   const repo=db.get<{full_name:string}>('projects',{full_name:ci(lower)},{cols:['full_name']})?.full_name??list[0]!.repo;
   const room=followUpsRoom(repo);
   if(!isRoom(room))continue;
   createRoom(emit,store,room,false);
   // Only a room the lead and the operators alone read; never a public one, a task's, or another in its stead.
   const made=db.get<{public:number,task:number|null}>('room',{name:room},{cols:['public','task']});
   if(!made||made.public||made.task!==null)continue;
   const lines=list.map(f=>`- #${f.number}: ${f.reason}${f.new?' (new)':''}, lead_actions #${f.id}.${evidenceLine(f)} Next: ${f.next} Upstream: ${upstreamLine(repo,f.upstream as Up[])}.`);
   emit('room.message',room,{from:{kind:LEAD_WIRE,name:'hub'},kind:'note',mentions:['lead'],for:LEAD_WIRE,reconcile:e.seq,
    text:`@lead ${repo}: agents are free with nothing they may take and ${list.length===1?'this follow-up has':`these ${list.length} follow-ups have`} no task, plan or rule taking it further. `+
     `The hub opened, gave, released, published and merged nothing for ${list.length===1?'it':'them'}:\n${lines.join('\n')}\n`+
     `Details and evidence are in lead_actions (and hub.reconcile #${e.seq}). Act or decide on each, then lead_actions {ack: id}.`},false);
  }
  told=new Set(p.follow_ups.map(f=>f.id));
 }
 return {plan,write};
}
export type Reconciler=ReturnType<typeof reconciler>;
