import {LEAD_WIRE} from '../shared/bus';
import type {Backlog} from './backlog';
import {oversizeText} from './assignment-sections';
import {agentsOf,contextOf,draftsOf,projectWorkOf,takes,toolsOf,type Coordinator,type Task} from './coordinator';
import {blockingFixing,draftOfPull,eventsOf,latestRevision,liveDraft,repliedTo,revisionAt,reviewsDraft,type Draft} from './drafts';
import {knownClosed} from './item-events';
import {inEffect} from './shipped';
import {conditionText,conditionsOf} from './gates';
import {graph,itemOf,itemRef,planRef,type Ref} from './graph';
import {unresolvedRefusal,type Plan} from './plans';
import {overlap,pathsSaid,triageOf} from './quality';
import {ci,gt,like,lt,oneOf,type Rdb} from './rdb';
import {pausedRepos} from './registry';
import {readinessText,unready} from './readiness';
import {countedNodes,drainsForUpdate,exclusion,priorFindings} from './review-claim';
import {isWriter} from './rules';
import {itemRoom,leadNotesRoom} from './rooms';
import type {HubEvent,Store} from './store';
import type {Until} from './turns';
import {currentName,isNamed,keyNamed,keysOf} from './project-identity';

const steps={
 'lead-decides':'Inspect the last result and decide whether to retry, close or give the next step.',
 'fixed-elsewhere':'Check the fixing pull. Ask an operator for task_scope_correct or draft_waive only if justified.',
 'out-of-rounds':'Review the findings and decide whether another round is justified.',
 'held-green':'Verify pr_status and the hold reason; ask the holder to release or explain the wait.',
 'hold-settled':'Check whether that settles the hold: do what is left (such as a correction that waited for it), then release it (pr_release or draft_release), or hold again saying what it still waits for.',
 'hold-failed':'What the hold waits for cannot come any more as it was said. Decide: release it (pr_release or draft_release), hold it again for something else (until), or give the work that is missing.',
 'plan-refused':'Inspect the refusal and replace the plan if still needed.',
 'no-eligible-node':'Restore a compatible worker or correct the task requirements.',
 'author-excluded':'Only nodes of the pull request\'s author would take this review, and a review never runs on them. Wait for another account\'s node, or take it over: review_claim {task, head}, have it reviewed on GitHub at that head by your linked account or a maintainer (never the author), disposing of each prior finding (DISPOSITION: <task> addressed|obsolete — why), then review_complete {task, review_id}.',
 'node-updating':'Nothing to repair: a compatible node is draining for an update and takes the task when it is back with slots. It is update-stalled if the update lasts longer than 3 hours.',
 'update-stalled':'A compatible node has drained for an update for more than 3 hours: check it (node_get) or ask its owner. The task needs no change.',
 'brief-too-large':'Make it fit as said: nothing was cut and no attempt was used. The task stays open and is given as soon as it fits.',
 'writer-unready':'Read it with readiness_confirm {task}, then confirm what was agreed for this version by its digest. When a question is open, its answer comes first.',
 'hold-overtaken':'Check the held draft against the default branch as it is now, then release it, give a round that brings it up (draft_round), or keep the hold and say why.',
 'draft-blocked':'Check the approved draft against the default branch as it is now and settle what keeps it from publication (a review, a waiver, a consolidation, a proposal to retire a migration line), or give a round that brings it up.',
 'deferred-overlap':'The deferral still stands and the hub gave nothing. Compare the published pull request\'s hunks in the shared paths with what this item needs: give it (item_give) if they are independent, defer it again with why (backlog_decide), or keep it as it is.',
 'pair-testable':'The hub gave nothing and the hold or blocker stands. To test the pair, give this item a read role not yet used at this revision (item_give) with the public head pinned in its instructions, or keep it as it is.',
};
// Reasons whose episode, ended by what left its inputs as they were (a read with no new revision; for brief-too-large
// a node that went, its sizes being in the key) and opened again at the same key, is no news: reconcile.ts tells it
// once (earlier: the ids of the same key's episodes before).
const stable=new Set<string>(['hold-settled','deferred-overlap','pair-testable','brief-too-large']);
const earlierMost=20;
/** The items a text names: #12 (of its own project), name#12 (of the same owner, or as sibling says), owner/name#12, or a GitHub link. */
export function itemsNamed(text:string,repo:string,sibling=(name:string)=>`${repo.split('/')[0]}/${name}`):{repo:string,number:number}[]{
 const out=new Map<Ref,{repo:string,number:number}>();
 for(const m of text.matchAll(/https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/(\d{1,9})\b|(?<![\w/.-])((?:[\w.-]+\/)?[\w.-]+)?#(\d{1,9})\b/g)){
  const name=m[1]??m[3]??repo,full=name.includes('/')?name:sibling(name),number=Number(m[2]??m[4]);
  out.set(itemRef(full,number),{repo:full,number});
 }
 return [...out.values()];
}
// The project a bare name means beside the project repo: itself by its key's name or its current one, else one of its
// current owner that the hub knows, else one of its key's owner.
function siblingOf(db:Rdb,repo:string,name:string):string{
 const [own,now]=[repo,currentName(db,repo)].map(p=>`${p.split('/')[0]}/${name}`) as [string,string];
 if(own.toLowerCase()===now.toLowerCase())return own;
 if(own.toLowerCase()===repo.toLowerCase()||isNamed(db,repo,now))return repo;
 return keysOf(db,now)[0]!==now||db.exists('projects',{full_name:ci(now)})?now:own;
}
// A node's update counts as stalled this long after its first draining ready: a node drains for at most 2 hours
// before it hands its work back (update.ts drainMs), and the host's updater replaces it then. Heartbeats do not move it.
export const updateStallMs=3*3600_000;
const updateStates=new Set(['draining','updating']);
const nameOf=(detail:string):string|null=>{try{const d=JSON.parse(detail);return typeof d?.name==='string'?d.name:null}catch{return null}};
const updateOf=(detail:string|null|undefined):{state:string,to?:string}|null=>{
 try{const u=JSON.parse(detail||'{}')?.update;return u&&typeof u==='object'&&typeof u.state==='string'?u:null}catch{return null}
};
// lead-decides after a part of the issue merged (evidence): what is left is a decision, not a writer by default.
const residual='Read the merged part and check writer claims, residuals, unknowns and conflicts against the reports; give a scoped writer (item_give scope), plan it (item_plan), skip or defer it with why (backlog_decide), or close the issue.';
// What keeps an approved draft from publication that no agent settles by itself (drafts.ts blockers).
const leadBlockers=new Set(['approval-before-reopen','consolidation-unreviewed','verdict-unclear','verdict-missing','timeline-unread','publish-refused','supersession-invalid']);
// What may block the waiting side of a pair to test (pair-testable): the same, or another pull request recorded as
// fixing the issue (a legacy scope record included), which the lead or an operator settles too.
const pairBlockers=new Set([...leadBlockers,'fixed-elsewhere','fixed-elsewhere-github']);
// out-of-rounds once more rounds were refused (undecided): what is left to say, and where.
const undecidedNext=(question:number|null)=>question===null?'Nothing to do yet: the hub asks what becomes of the draft (take it over, publish it as it is, close it), one draft of the project at a time.'
 :`Answer question ${question} in the item's room (room_post kind answer, reply_to it) with one of its three options and why: "Take it over: REASON", "Publish it as it is: REASON" or "Close it: REASON". It grants no round and does nothing by itself.`;
type Reason=keyof typeof steps;
type Episode={id:number,since:number,acknowledged:boolean};
type Source={repo:string,number:number,reason:Reason,detail:string,task?:number,plan?:number,head?:string|null,revision?:number|null,role?:string,stamp?:number,question?:number,
 // What becomes of a draft after "No more rounds" is open (backlog.ts): since when, and whether it was asked about yet.
 undecided?:{since:number,asked:boolean},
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

export function leadActions(store:Store,coord:Coordinator,work:Backlog,log:(line:Record<string,unknown>)=>void,
 // Read again by itself settleMs after a change, at most every everyMs while changes keep coming: a pass goes over every
 // project's items and holds the hub's one thread. Whoever asks (lead_actions) is answered from a read made for it.
 {settleMs=1500,everyMs=15_000}:{settleMs?:number,everyMs?:number}={}){
 const {db}=store;
 // A cold status cache (read budget or GitHub outage) isn't evidence that a
 // decision cleared. Keep its receipt privately until we can classify again. The same holds for a spent draft's
 // alert while a rule's read of its findings is under way: unrelated reads must not end and reopen it (#375).
 const decision=(a:Source)=>a.reason==='lead-decides'||a.reason==='out-of-rounds'?itemRef(a.repo,a.number):null;
 let active=new Map<string,{episode:Episode,decision:Ref|null,item:Ref,question?:number}>();
 // The latest episode ids opened per key of a stable reason, oldest first, across restarts.
 const opened=new Map<string,number[]>();
 // The opening event's sequence is the episode id. A resolved condition recurring at
 // the very same head therefore gets a fresh id. Replay never sends a message.
 for(const e of eventsOf(db,{type:oneOf(['hub.actionable','hub.action_ack','hub.action_end'])})){
  const {key,id,since}=e.data;
  if(e.type==='hub.actionable'){
   active.set(key,{episode:{id:e.seq,since,acknowledged:false},decision:decision(e.data),question:e.data.question,item:itemRef(e.data.repo,e.data.number)});
   if(stable.has(e.data.reason))opened.set(key,[...opened.get(key)??[],e.seq].slice(-earlierMost-1));
  }
  else if(active.get(key)?.episode.id===id){
   if(e.type==='hub.action_end')active.delete(key);
   else active.get(key)!.episode.acknowledged=true;
  }
 }
 let stopped=false,generation=0;
 // The items something happened to while a scan reads the backlog.
 let touched=new Set<Ref>();
 // settled: a change while the backlog is read makes the scan void (null), and it is made anew. Otherwise what it read
 // stands, but for the items that changed meanwhile: nothing about them begins or ends before the next scan.
 async function scan(settled:boolean){
  const start=generation;
  touched=new Set();
  const report=await work.list(); // before match/report truncation and regardless of idle agents
  if(stopped||settled&&start!==generation)return null;
  const changed=touched;
  const projects=new Set(report.projects.map(p=>p.repo.toLowerCase()));
  const paused=pausedRepos(db);
  const live=db.find<Task>('task',{state:oneOf(['open','assigned','waiting'])});
  const busy=new Set(live.map(t=>itemRef(t.repo,t.number)));
  const plans=db.find<Plan>('plan',{}, {order:'id'});
  const planned=new Set(plans.filter(p=>p.state==='planned').map(p=>itemRef(p.repo,p.number)));
  const claimed=new Set(db.find<{task:number}>('review_claim',{completed_at:null},{cols:['task']}).map(c=>c.task));
  // The nodes review_claim reads too (review-claim.ts, countedNodes), so a takeover offered here is one it accepts.
  const counted=countedNodes(db);
  // Not a node bound to one interrupted review (coordinator, recovery): it takes nothing else.
  const nodes=db.find<{pin:string,projects:string,account:number|null,detail:string}>('node',{online:1,hold:0,agents:gt(0)}).filter(n=>!db.exists('recovery_node',{pin:n.pin}))
   .map(n=>({pin:n.pin,name:nameOf(n.detail),chosen:JSON.parse(n.projects),account:n.account,tools:toolsOf(n.detail),ready_agents:agentsOf(n.detail),drafts:draftsOf(n.detail),context:contextOf(n.detail),project_work:projectWorkOf(n.detail)}));
  // Online and not held, with no slot because it drains for an update (update.state draining or updating; not paused
  // by its owner): compatibility is checked as for any node, and the task waits for it (node-updating), never assigned.
  // since: its first node.ready of this drain, ready by ready back to one that did not drain.
  const draining=db.find<{pin:string,projects:string,account:number|null,detail:string}>('node',{online:1,hold:0,agents:0},{cols:['pin','projects','account','detail']})
   .filter(n=>drainsForUpdate(n.detail)&&!db.exists('recovery_node',{pin:n.pin}))
   .map(n=>{
    const u=updateOf(n.detail)!,d=JSON.parse(n.detail);
    let since:number|null=null,before:number|null=null;
    for(let more=true;more;){
     const page:{seq:number,ts:number,data:string}[]=db.find<{seq:number,ts:number,data:string}>('event',{type:'node.ready',subject:n.pin,...before!==null?{seq:lt(before)}:{}},{order:[['seq','desc']],limit:200,cols:['seq','ts','data']});
     more=page.length===200;
     for(const e of page){
      const r=JSON.parse(e.data);
      if(!updateStates.has(r.update?.state)||r.agents>0){more=false;break}
      since=e.ts;before=e.seq;
     }
    }
    return {pin:n.pin,name:typeof d.name==='string'?d.name:null,state:u.state,...typeof u.to==='string'?{to:u.to}:{},since:since??store.now(),
     chosen:JSON.parse(n.projects),account:n.account,tools:toolsOf(n.detail),ready_agents:agentsOf(n.detail),drafts:draftsOf(n.detail),context:contextOf(n.detail),project_work:projectWorkOf(n.detail)};
   });
  const questions=(room:string)=>eventsOf(db,{type:'room.message',subject:room})
   .filter(q=>q.data.kind==='question'&&!db.exists('need_dismissed',{seq:q.seq})&&!repliedTo(db,q));
  const pending=new Map<string,Source>();
  function add(a:Source){
   const {repo,number,reason}=a,ref=itemRef(repo,number);
   // A refused step is itself what the planned steps on its item may be waiting for: planning does not hide it.
   // A subtask is given in a paused project too (coordinator.pump), so one that waits for the lead is told there.
   const served=projects.has(repo.toLowerCase())||reason==='brief-too-large'&&a.evidence?.subtask_prompt!==undefined&&paused.has(repo.toLowerCase());
   if(!served||(!a.task&&(busy.has(ref)||planned.has(ref)&&reason!=='plan-refused')))return;
   const item=db.get<{head:string|null,state:string}>('item',{repo:ci(repo),number});
   if(!a.task&&item?.state==='closed')return;
   const d=liveDraft(db,repo,number);
   const head=a.head??item?.head??work.peek(repo,number)?.s?.head.sha??null;
   const revision=a.revision??(d?latestRevision(db,d.id)?.n:null)??null;
   // What a hold waited for closed once, whatever is pushed or revised after it.
   const key=reason==='hold-settled'?JSON.stringify([ref,reason,a.stamp]):JSON.stringify([ref,reason,head,d?.id,revision,a.task,a.plan,a.stamp,...reason==='brief-too-large'||reason==='writer-unready'?[a.evidence]:[]]);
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
  // A hold whose reason names other items, one of which closed after the hold was set (for Kinetic's own: and this hub runs a
  // release that has it, shipped.ts). Nothing else tells the lead: the hold's reason is only words. The hold stands; the lead
  // decides. stamp: the newest such closing, so each one is told once.
  function awaited(repo:string,number:number,h:{why:string,at:number}){
   // Said as conditions (gates.ts): the hub releases it itself once all are met. One that no longer can be is the lead's.
   const cs=conditionsOf(store,repo,number);
   if(cs.length){
    const bad=cs.filter(c=>c.status==='terminal_unsatisfied');
    if(bad.length)add({repo,number,reason:'hold-failed',stamp:h.at,evidence:{failed:bad.map(c=>c.path[0]),conditions:cs.map(c=>({ref:c.path[0],status:c.status,reason:c.reason}))},
     detail:`${bad.map(conditionText).join('; ')}. The hold: ${h.why.length>240?h.why.slice(0,239)+'…':h.why}`});
    return;
   }
   const d=liveDraft(db,repo,number)??draftOfPull(db,repo,number),own=new Set([number,...d?[d.number,Number(/\/pull\/(\d+)$/.exec(d.pull_url??'')?.[1])]:[]]);
   const named=itemsNamed(h.why,repo,name=>siblingOf(db,repo,name)).map(i=>({...i,repo:keyNamed(db,i.repo)})).filter(i=>i.repo.toLowerCase()!==repo.toLowerCase()||!own.has(i.number));
   const closed:{repo:string,number:number,seq:number}[]=[],waits:string[]=[];
   for(const i of named){
    if(!knownClosed(db,i.repo,i.number)){waits.push(`${i.repo}#${i.number}`);continue}
    const e=db.find<{seq:number,ts:number}>('event',{type:'item.closed',subject:ci(`${i.repo}#${i.number}`)},{order:[['seq','desc']],limit:1,cols:['seq','ts']})[0];
    if(!e||e.ts<=h.at)continue;
    if(inEffect(i.repo,i.number))closed.push({...i,seq:e.seq});else waits.push(`${i.repo}#${i.number} (closed; this hub does not run a release with it yet)`);
   }
   if(!closed.length)return;
   const names=closed.map(i=>`${i.repo}#${i.number}`);
   add({repo,number,reason:'hold-settled',stamp:Math.max(...closed.map(i=>i.seq)),evidence:{closed:names,...waits.length?{open:waits}:{}},
    detail:`${names.join(', ')} closed after the hold, which names ${names.length===1?'it':'them'}${waits.length?`; still open: ${waits.join(', ')}`:''}. The hold: ${h.why.length>240?h.why.slice(0,239)+'…':h.why}`});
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
    // A public head that moved from the one the hub pushed is not what was published. One not read yet stands (as
    // before #184: the item's head is filled in by the pull request's sync).
    const tip=db.get<{head:string|null}>('item',{repo:ci(i.repo),number:pull},{cols:['head']})?.head;
    if(tip&&tip!==d.pushed_sha)return;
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
  // An approved revision of a draft that is not published: an open draft held (draft_hold) or blocked by what only
  // the lead or a person settles (another pull request recorded as fixing the issue included, also while the hub's
  // question about it is open), or a newer revision of a published one with nothing pending, only while held with
  // draft_hold (the backlog accounts a published draft by its pull request's state, so a blocked one is not seen
  // here; a pr_hold alone leaves the revision ready to publish), that can now be tested together with a sibling that
  // became public after its last approving read started: another issue's draft of the same project published at its
  // latest revision as an open pull request whose head is the one the hub pushed, or a pull request of the project
  // merged through a blocks link with pr_merged into this item or its pull request that draft.behind did not report.
  // The pair must share changed paths (this draft's latest revision and the sibling's published one; the evidence
  // keeps at most 20, quality.ts) or be linked (blocks or relates, either way, on the issue or the pull request of
  // either side). Nothing for live or planned work on either side (issue or pull request), a moved or unknown public
  // head, or a read the lead or an operator gave on this revision that started since the sibling changed. A read
  // counts as the gate counts it (done, not stale, not a credit selection's): a failed or cancelled one neither uses
  // its role nor hides the pair. One episode per pair and change (stamp: the publication or the first recorded
  // merge), so a new publication or merge is news, an unchanged read or a redelivered webhook is not. What is not
  // supported: a sibling that is not a Kinetic draft unless it merged through such a link, a wholly published draft
  // as the waiting side, and pairs across projects.
  function pairTestable(repo:string,number:number,why:string){
   const d=liveDraft(db,repo,number);
   if(!d||d.state!=='open'&&d.state!=='published')return;
   const last=latestRevision(db,d.id);
   if(!last||d.pending_rev!==null||d.published_rev!==null&&d.published_rev>=last.n)return;
   const own=d.state==='published'?Number(/\/pull\/(\d+)$/.exec(d.pull_url??'')?.[1]):null;
   if(own!==null&&!Number.isSafeInteger(own))return;
   const quiet=(n:number)=>!busy.has(itemRef(repo,n))&&!planned.has(itemRef(repo,n));
   if(own!==null&&!quiet(own))return;
   const reads=db.find<{id:number,role:string,origin:string|null,created_at:number,verdict:string|null}>('task',
    {credit_selection:null,draft:d.id,draft_rev:last.n,parent:null,state:'done',stale_at:null},{order:'id',cols:['id','role','origin','created_at','verdict']}).filter(t=>!isWriter(t.role));
   // Each role's latest verdict at this revision: one asking for changes is not an approval, whatever another says.
   const latest=new Map(reads.map(t=>[t.role,t]));
   if([...latest.values()].some(t=>t.verdict==='changes'))return;
   const approvals=[...latest.values()].filter(t=>t.verdict==='approve');
   if(!approvals.length)return;
   // When a read started: its last attempt's assignment (what it fetched), else its creation.
   const start=(t:{id:number,created_at:number})=>db.get<{assigned_at:number}>('attempt',{task:t.id},{order:[['n','desc']],cols:['assigned_at']})?.assigned_at??t.created_at;
   const approved=Math.max(...approvals.map(start));
   const roles=[...latest.keys()].sort();
   // The lead or an operator already read this revision since the change: the pair has its result.
   const tested=(ts:number)=>reads.some(t=>(t.origin==='lead'||t.origin==='operator')&&start(t)>=ts);
   const filesOf=(text:string|undefined)=>{try{const f=JSON.parse(text??'[]');return Array.isArray(f)?f.filter((x):x is string=>typeof x==='string'):[]}catch{return []}};
   const mine=filesOf(last.files);
   const self=itemRef(repo,number),selves=new Map<Ref,number>([[self,number],...own!==null?[[itemRef(repo,own),own] as [Ref,number]]:[]]);
   const edges=db.find<{src:string,dst:string,kind:string}>('edge',{src:oneOf([...selves.keys()]),kind:oneOf(['blocks','relates'])},{cols:['src','dst','kind']})
    .concat(db.find<{src:string,dst:string,kind:string}>('edge',{dst:oneOf([...selves.keys()]),kind:oneOf(['blocks','relates'])},{cols:['src','dst','kind']}));
   // Links between either side's issue or pull request.
   const links=(...other:number[])=>{
    const them=new Map(other.map(n=>[itemRef(repo,n),n]));
    const no=(r:string)=>`#${selves.get(r as Ref)??them.get(r as Ref)}`;
    return [...new Set(edges.filter(e=>selves.has(e.src as Ref)&&them.has(e.dst as Ref)||them.has(e.src as Ref)&&selves.has(e.dst as Ref)).map(e=>`${no(e.src)} ${e.kind} ${no(e.dst)}`))].sort();
   };
   const tell=(stamp:number,sibling:Record<string,unknown>,paths:string[],link:string[],text:string)=>{
    const evidence={draft:d.id,revision:last.n,...own!==null?{published:{pull:own,revision:d.published_rev}}:{},roles,sibling,...paths.length?{paths}:{},...link.length?{link}:{}};
    add({repo,number,reason:'pair-testable',revision:last.n,stamp,evidence,
     detail:`revision ${last.n} of its draft is approved${own!==null?` and not published (#${own} has revision ${d.published_rev})`:''} and ${why.length>240?why.slice(0,239)+'…':why}; ${text}; ${paths.length?`both change ${paths.slice(0,5).join(', ')}${paths.length>5?` and ${paths.length-5} more`:''}`:`linked: ${link.join('; ')}`}; read at revision ${last.n} by ${roles.join(', ')||'no read role'}`});
   };
   for(const s of db.find<Draft>('draft',{repo:ci(repo),state:'published'})){
    if(s.id===d.id||s.number===number||s.published_rev===null||s.pending_rev!==null)continue;
    const pull=Number(/\/pull\/(\d+)$/.exec(s.pull_url??'')?.[1]);
    if(!Number.isSafeInteger(pull)||pull===own)continue;
    // The cheap test first: no shared path and no link, no pair, whatever its history.
    const paths=overlap(mine,filesOf(revisionAt(db,s.id,s.published_rev)?.files)),link=links(s.number,pull);
    if(!paths.length&&!link.length)continue;
    // A newer revision not published yet, or work live or planned on the issue or its pull request: still in flight.
    if(latestRevision(db,s.id)?.n!==s.published_rev||!quiet(s.number)||!quiet(pull))continue;
    // The public head must be the one the hub pushed: an unknown or moved one is not what was published.
    const item=db.get<{head:string|null,state:string}>('item',{repo:ci(repo),number:pull},{cols:['head','state']});
    const tip=item?.head??null;
    if(!s.pushed_sha||!tip||tip!==s.pushed_sha||item?.state!=='open')continue;
    const pub=db.find<{seq:number,ts:number,data:string}>('event',{type:'draft.published',subject:`${s.repo}#${s.number}`},{order:'seq',cols:['seq','ts','data']})
     .map(e=>({seq:e.seq,ts:e.ts,data:JSON.parse(e.data)})).filter(e=>e.data.draft===s.id&&e.data.revision===s.published_rev).at(-1);
    // Published at or before the start of the last approving read: that read could see it.
    if(!pub||!(pub.ts>approved)||tested(pub.ts))continue;
    tell(pub.seq,{number:s.number,pull,revision:s.published_rev,head:tip},paths,link,
     `#${s.number} was published after it as #${pull} (revision ${s.published_rev}, head ${tip.slice(0,12)})`);
   }
   const kg=graph(store),told=new Set<number>();
   for(const o of [...selves.keys()].flatMap(r=>kg.outcomes(r))){
    const from=itemOf(o.path[0]);
    if(o.condition!=='pr_merged'||o.status!=='satisfied'||!from||from.repo.toLowerCase()!==repo.toLowerCase()||selves.has(itemRef(repo,from.number))||told.has(from.number)||!quiet(from.number))continue;
    // The first recorded merge: a redelivered webhook is the same merge, not a new one.
    const merged=db.find<{seq:number,ts:number,data:string}>('event',{type:'item.closed',data:like(`%"number":${from.number},%`)},{order:'seq',cols:['seq','ts','data']})
     .map(e=>({seq:e.seq,ts:e.ts,data:JSON.parse(e.data)})).find(e=>e.data.kind==='pr'&&e.data.merged===true&&e.data.number===from.number&&String(e.data.repo).toLowerCase()===repo.toLowerCase());
    if(!merged||!(merged.ts>approved)||tested(merged.ts))continue;
    // draft.behind told the lead of this merge already (draft-blocked, hold-overtaken).
    if(db.find<{data:string}>('event',{type:'draft.behind',subject:`${d.repo}#${d.number}`},{cols:['data']}).some(e=>{const x=JSON.parse(e.data);return x.draft===d.id&&x.merged?.number===from.number}))continue;
    const tip=db.get<{head:string|null}>('item',{repo:ci(repo),number:from.number},{cols:['head']})?.head;
    if(!tip)continue;
    told.add(from.number);
    const link=[`#${from.number} blocks #${selves.get(o.path.at(-1) as Ref)??number} (pr_merged into ${o.base})`];
    tell(merged.seq,{number:from.number,merged:true,base:o.base,head:tip},[],link,`#${from.number} merged into ${o.base} after it (head ${tip.slice(0,12)})`);
   }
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
    // The hub's question about another pull request recorded as fixing the issue (nudges.ts) leaves the pair to test
    // as it was (the same key, so no second notice): while such a pull request still blocks publication as draft_status
    // counts it (blockingFixing: not waived with draft_waive, not an open pinned consolidation source). None left, the
    // draft may be ready to publish, and the next pass accounts it for what it is.
    if(questions(itemRoom(repo,number)).some(q=>q.data.about==='fixed-elsewhere')){
     const d=liveDraft(db,repo,number),last=d?.state==='open'?latestRevision(db,d.id):null;
     if(d&&last&&blockingFixing(db,d,last).length)
      pairTestable(repo,number,`blocked (its draft, revision ${last.n}, waits on another pull request recorded as fixing the issue, and a question to people about it waits)`);
    }
   }
   if(reason==='decided')deferredOverlap(repo,number,report.decided.filter(d=>d.repo.toLowerCase()===repo.toLowerCase()&&d.number===number));
   if(reason==='draft'&&a.blockers?.length&&a.blockers.every(b=>leadBlockers.has(b)))overtaken(repo,number,null,a.detail);
   if(reason==='draft'&&a.blockers?.length&&a.blockers.every(b=>pairBlockers.has(b))||reason==='fixed-elsewhere'&&a.ref===undefined)pairTestable(repo,number,`blocked (${a.detail})`);
   if(reason==='held'){const h=db.get<{why:string}>('pr_hold',{repo:ci(repo),number},{cols:['why']});if(h)pairTestable(repo,number,`held (${h.why})`)}
   if(reason==='lead-decides'||reason==='fixed-elsewhere'||reason==='out-of-rounds'){
    if(a.head!==undefined){
     // Failed reads retain the previous status. Never relabel that decision
     // with a newer head (including the pull behind a published draft).
     const current=db.get<{head:string|null}>('item',{repo:ci(repo),number:a.ref??number})?.head;
     if(!a.head||current&&current!==a.head)continue;
    }
    add({repo,number,reason,detail,head:a.head,...a.evidence?{evidence:a.evidence}:{},
     ...a.undecided?{stamp:a.undecided.since,undecided:{since:a.undecided.since,asked:a.undecided.question!==null},...a.undecided.question!==null?{question:a.undecided.question}:{}}:{}});
   }
  }
  const unconfirmed=unready(db);
  for(const t of live)if(t.state==='open'){
   // The lead claimed it (review-claim.ts): it waits for the lead's review_complete, nothing for a node.
   if(claimed.has(t.id))continue;
   const needs=coord.needs(t),run=coord.runNeeds(t),able={...t,needs,run,reviews:reviewsDraft(t),only:coord.placementOf(t.id).only},job={...able,fits:coord.fits(t)};
   const role=!!coord.role(t.role,t.repo);
   // What it must be told fits in no assignment (coordinator.ts, oversize): the lead's to shorten, whatever nodes are online.
   // Keyed on the sizes too, so each distinct problem is an episode of its own.
   const tooLarge=(context:boolean)=>{
    const o=coord.oversize(t,context);
    if(o)add({repo:t.repo,number:t.number,task:t.id,role:t.role,reason:'brief-too-large',evidence:{...o},
     detail:`Task ${t.id} (${t.role}) waits: ${oversizeText(o)}`,head:t.kind==='pr'?t.ref:null,revision:t.draft_rev});
    return !!o;
   };
   if(tooLarge(true))continue;
   // A writer without a current readiness record (readiness.ts): keyed on its state and version, as the room is told of each.
   const r=unconfirmed.get(t.id)?.readiness;
   if(r){
    add({repo:t.repo,number:t.number,task:t.id,role:t.role,reason:'writer-unready',detail:`Task ${t.id} (${t.role}) has not started. ${readinessText(r)}`,
     evidence:{state:r.state,digest:r.digest,changed:r.changed,next:r.next},head:t.kind==='pr'?t.ref:null,revision:t.draft_rev});
    continue;
   }
   if(role&&nodes.some(n=>takes(n,job)))continue;
   // Only nodes draining for an update would take it: a wait, until the latest of their drains passes the bound.
   const waits=role?draining.filter(n=>takes(n,job)):[];
   if(waits.length){
    const since=Math.max(...waits.map(n=>n.since)),stalled=store.now()-since>updateStallMs;
    add({repo:t.repo,number:t.number,task:t.id,role:t.role,reason:stalled?'update-stalled':'node-updating',
     detail:`Task ${t.id} (${t.role}) waits for ${waits.length===1?'a compatible node':`${waits.length} compatible nodes`} ${stalled?'draining for an update for more than 3 hours':'draining for an update'} (${waits.map(n=>`${n.name??n.pin} ${n.state}${n.to?` to ${n.to}`:''}`).join(', ')})`,
     evidence:{nodes:waits.map(n=>({pin:n.pin,name:n.name,state:n.state,...n.to?{to:n.to}:{},since:n.since})),bound_ms:updateStallMs},
     head:t.kind==='pr'?t.ref:null,revision:t.draft_rev});
    continue;
   }
   // It fits only on nodes that render the scope themselves, and those that would take it do not.
   if(role&&[...nodes,...draining].some(n=>takes(n,able))&&tooLarge(false))continue;
   // A review of a pull request that only its author's nodes with a slot would take (they never review their author's
   // work): the lead's to take over (review-claim.ts), not a toolchain or project shortage. A node of another account
   // that would take it, busy or draining, was a wait above.
   const excluded=role?exclusion(coord,t,counted).excluded:[];
   if(excluded.length){
    const item=db.get<{author:string|null,head:string|null}>('item',{repo:ci(t.repo),number:t.number},{cols:['author','head']});
    const status=work.peek(t.repo,t.number)?.s;
    add({repo:t.repo,number:t.number,task:t.id,role:t.role,reason:'author-excluded',
     detail:`Task ${t.id} (${t.role}) at ${t.ref.slice(0,12)} waits: only ${excluded.length===1?'a node':`${excluded.length} nodes`} of the pull request's author${item?.author?` (${item.author})`:''} would take it (${excluded.map(n=>n.name??n.pin).join(', ')})`,
     evidence:{task:String(t.id),role:t.role,head:t.ref,author:{account:t.author_id,login:status?.author??item?.author??null},
      excluded_nodes:excluded.map(n=>({pin:n.pin,name:n.name})),
      prior_findings:priorFindings(db,t.repo,t.number,t.role,item?.head??t.ref),
      required_roles:status&&status.head.sha===t.ref?status.required_roles:null},
     head:t.ref,revision:t.draft_rev});
    continue;
   }
   add({repo:t.repo,number:t.number,task:t.id,role:t.role,reason:'no-eligible-node',detail:`Task ${t.id} (${t.role}) needs ${needs.join(', ')||'a compatible agent'}${able.only?` on node ${able.only} (its pin), which does not take it now`:''}`,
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
   awaited(repo,number,h);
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
   for(const [key,{episode:{id},decision,item,question}] of active){
    if(changed.has(item)||decision&&unknown.has(decision))continue;
    // A rounds question may arrive before a scan retires an older alert on the same revision.
    const next=pending.get(key);
    if(next&&!(next.reason==='out-of-rounds'&&next.question&&next.question!==question))continue;
    emit('hub.action_end',String(id),{key,id});updated.delete(key);
   }
   return Array.from(pending).filter(([key,a])=>active.has(key)||!changed.has(itemRef(a.repo,a.number))).map(([key,a])=>{
    const {repo,number,reason}=a,room=itemRoom(repo,number);
    const root=a.plan?planRef(a.plan):itemRef(repo,number);
    const action={...a,owner:'lead',next:a.undecided?undecidedNext(a.question??null):a.reason==='lead-decides'&&a.evidence?residual:steps[reason],upstream:upstream(store,root)};
    let episode=updated.get(key)?.episode;
    if(!episode){
     const e=emit('hub.actionable',root,{key,since:now,...action});
     episode={id:e.seq,since:now,acknowledged:false};updated.set(key,{episode,decision:decision(a),question:a.question,item:itemRef(repo,number)});
     if(stable.has(reason))opened.set(key,[...opened.get(key)??[],e.seq].slice(-earlierMost-1));
     // plans already directs its refusal; prs directs the transition to only a lead hold.
     const told=reason==='held-green'&&eventsOf(db,{type:'room.message',subject:room}).some(m=>m.data.hold_at===a.stamp&&m.data.head===a.head)
      // A deferral's reassessment, and a pair to test, is private: told only in the drain's note in the follow-ups room (reconcile.ts),
      // never in the item's room, which others may read.
      ||reason==='deferred-overlap'||reason==='pair-testable'
      // A node draining for an update is a wait with nothing to repair: told only if it stalls (update-stalled).
      ||reason==='node-updating'
      // The item's room was told of it, with the lead named (readiness.ts, tellUnready).
      ||reason==='writer-unready'
      // Refused more rounds and not asked about yet: the hub's question tells, when it comes.
      ||!!a.undecided
      // The same sizes again (a node that went and came back): that was told.
      ||(reason==='brief-too-large'||reason==='hold-settled')&&eventsOf(db,{type:'hub.actionable',subject:root}).some(m=>m.data.key===key&&m.seq<e.seq);
     // For the lead alone, in its own room: an item's room is for those who work on it.
     const own=!a.question&&!told&&!a.plan?leadNotesRoom(emit,store,repo):null;
     if(own){
      emit('room.message',own,{from:{kind:LEAD_WIRE,name:'hub'},kind:'note',mentions:['lead'],for:LEAD_WIRE,action:e.seq,
       text:`@lead ${repo}#${number}: ${reason}. ${reason==='brief-too-large'||reason==='hold-settled'||reason==='hold-failed'?`${a.detail} `:''}${action.next} See lead_actions #${e.seq}.`});
     }
    }
    // The most recent ones only: each drain lists the episode open at it, so a told episode is among them unless
    // more than that many came and went between two drains.
    const earlier=stable.has(reason)?(opened.get(key)??[]).filter(id=>id<episode.id).slice(-earlierMost):[];
    return {...action,...episode,...earlier.length?{earlier}:{},age_ms:Math.max(0,now-episode.since)};
   });
  });
  active=updated;
  return rows;
 }
 // A busy hub changes during every read: after two void scans the third one's answer stands.
 let running:Promise<Awaited<ReturnType<typeof scan>>>|null=null,read=-Infinity;
 async function list(){
  for(let n=1;;n++){
   const rows=await (running??=scan(n<3).finally(()=>{running=null;read=Date.now()}));
   if(rows||stopped)return rows??[];
  }
 }
 let timer:ReturnType<typeof setTimeout>|undefined,due=Infinity;
 // The next read by itself, unless one comes sooner; never sooner than everyMs after the last.
 function schedule(ms:number){
  if(stopped)return;
  const now=Date.now(),at=Math.max(now+ms,read+everyMs);
  if(timer&&due<=at)return;
  if(timer)clearTimeout(timer);
  due=at;
  timer=setTimeout(()=>{
   timer=undefined;due=Infinity;
   // A read ended since this was set (a change came during it, or somebody asked): the interval counts from that one.
   if(Date.now()<read+everyMs)return schedule(0);
   void list().catch(error=>log({level:'warn',job:'lead-actions',error:String(error)}))
    .finally(()=>schedule(60_000));
  },at-now);
  timer.unref();
 }
 // The items an event is about: named in it, its subject's, or its task's.
 function itemsIn(e:HubEvent):Ref[]{
  const d=e.data??{},out:Ref[]=[];
  if(typeof d.repo==='string'&&Number.isSafeInteger(Number(d.number)))out.push(itemRef(d.repo,Number(d.number)));
  const m=/^(?:item:|#)?([\w.-]+\/[\w.-]+)[#/](\d+)$/.exec(e.subject);
  if(m)out.push(itemRef(m[1]!,Number(m[2])));
  const id=e.type.startsWith('task.')?/^\d+$/.exec(e.subject)?.[0]:/^#task\/(\d+)$/.exec(e.subject)?.[1];
  const t=id?db.get<{repo:string,number:number}>('task',{id:Number(id)},{cols:['repo','number']}):null;
  if(t)out.push(itemRef(t.repo,t.number));
  return out;
 }
 const off=store.listen(e=>{
  if(!/^(task|node|project|role|plan|item|pr|draft|graph|backlog|room)\./.test(e.type)||
   /^(task\.(journal|usage|checkpoint)|room\.created)$/.test(e.type)||(e.data?.action||e.data?.reconcile)&&e.type==='room.message')return;
  generation++;
  if(running)for(const r of itemsIn(e))touched.add(r);
  schedule(settleMs);
 });
 schedule(settleMs);
 // An id that is not active: whether its episode is on record as ended, by the exact pair of events (the hub.actionable
 // it is the sequence of, and a later hub.action_end for that id and key). Never by item or key alone: a successor
 // has an id of its own. Read from the log each time, so nothing is kept for it.
 const ended=(id:number)=>{
  if(!Number.isSafeInteger(id))return false;
  const key=eventsOf(db,{seq:id,type:'hub.actionable'})[0]?.data.key;
  return typeof key==='string'&&eventsOf(db,{type:'hub.action_end',subject:String(id),seq:gt(id)}).some(e=>e.data.id===id&&e.data.key===key);
 };
 // null: no lead action has this id. An ended one is left as it is: nothing is written.
 return {list,ack(id:number,by:string):'acknowledged'|'ended'|null{
  for(const [key,{episode:e}] of active)if(e.id===id){
   if(!e.acknowledged){store.write(emit=>emit('hub.action_ack',String(id),{id,key,by}));e.acknowledged=true}
   return 'acknowledged';
  }
  return ended(id)?'ended':null;
 },stop(){stopped=true;off();if(timer)clearTimeout(timer)}};
}
export type LeadActions=ReturnType<typeof leadActions>;
