import type {BacklogEntry} from './backlog';
import {liveDraft} from './drafts';
import type {HubEvent,Store} from './store';
import {ci,ge,gt,le,ne,notNull,oneOf} from './rdb';

// Whose turn a backlog entry is (HUB.md, The lead's turn). Choosing what to do next is the lead's: an
// entry free agents could take stays the lead's until it answers it, and the hub holds the question, not
// the lead's memory. The four answers:
//   give   item_give (or draft_round): the item is in flight and leaves the backlog;
//   ask    ask: a question to people waits in its room, and the backlog leaves it out;
//   defer  backlog_decide {decision: defer, until}: left out until what it waits for is over. It ends when
//          every item it names is closed, or the work in flight there when it was deferred has ended; at
//          its date; and after a week whatever it named, so nothing is put off for good unseen;
//   skip   backlog_decide {decision: skip}: left out until a person says something new on it, or its pull request
//          gets a new head: another head than the one it was skipped at (headThen), whatever the commit's date and
//          whether or not the pull request had a task (headMoved).
// What only the lead takes further (accounted lead-decides, next_role lead) has no entry. What is left after a merged
// part takes both; every other one takes a defer only, kept with the evidence it was made on (Seen): another head,
// another reason or another task ends it before its time, and once over it stays over (lapse).
// A person's word on the item, or a step that began after the decision, ends either: the entry comes back
// with what was decided before (was). Until it is answered the lead is asked again, further and further
// apart (capacity.ts), and only when it stays silent for the lead's wait does auto-fill take the routine ones.
//
// backlog.decided  subject OWNER/REPO#N, data {repo, number, role, decision, until, why, by}

// Keep the classified step with the commit for the receipt listener, without changing backlog.decided on the wire.
export const decidedStep=new WeakMap<HubEvent,string>();

export type Decision='defer'|'skip';
// What a deferred lead-decides rested on: each pull request of its chain as last read (null: not read yet, so
// nothing is known of a change there), and a digest of its reason and the tasks on it.
export type Seen={pulls:Record<string,string|null>,rest:string};
export type Until={items:{repo:string,number:number,live:boolean}[],at:number|null,seen?:Seen};
export type Was={decision:Decision,until:string[],why:string,by:string,at:number};
type Row={repo:string,number:number,role:string,waiting_since:number,first_asked_at:number|null,asked_at:number|null,asked:number,
 decision:Decision|null,until:string|null,why:string|null,by:string|null,decided_at:number|null,head:string|null,head_at:number|null};
const key=(repo:string,number:number,role:string)=>`${repo.toLowerCase()}#${number}:${role}`;
// first_asked_at: since when its time to answer runs, null before it was asked.
export type Turn={first_asked_at:number|null,asked:number,asked_at:number|null};
// seen: for a lead-decides without a merged part, its evidence now. on: the numbers a person's word on it counts under
// (an issue and its draft's pull request), by default its own.
export type Keyed=Pick<BacklogEntry,'repo'|'number'|'next_role'|'since'>&{seen?:Seen,on?:number[]};

// A pull request's head when its status was last read: its commit's date (at), GitHub's updated_at of the read (seen), and
// whether anything said the pull request changed since that read began (changed).
export type HeadRead={sha:string,at:number|null,seen:number|null,changed:boolean};
// The head of a skip that a new head ended (item-events.ts, endSkips): no head is this one, so it stays over.
export const skipOver='-';
export const longestDeferMs=7*86_400_000;
const live=['open','assigned','waiting'];
// How long after the nth asking the lead is asked again: 10, 20, 40, then every 60 minutes.
export const askAgainMs=(asked:number,unit=60_000)=>Math.min(60,10*2**Math.max(0,asked-1))*unit;
const same=(then:Seen,now:Seen)=>then.rest===now.rest&&Object.entries(now.pulls).every(([n,p])=>p===null||then.pulls[n]===p)
 // A pull request that left the chain, once the whole chain was read.
 &&(Object.values(now.pulls).includes(null)||Object.keys(then.pulls).every(n=>n in now.pulls));
export const untilSaid=(u:Until)=>[...u.items.map(i=>`${i.repo}#${i.number}`),...u.at===null?[]:[new Date(u.at).toISOString().slice(0,16)+'Z']];

export function turns(store:Store,o:{
 // The latest word of a person on an item after a time (backlog.ts).
 personAfter:(repo:string,number:number,ts:number)=>{ts:number}|null,
 // The head a pull request was at when its status was last read; null when it was not read.
 headRead:(repo:string,number:number)=>HeadRead|null}){
 const {db}=store;
 const rows=()=>db.memo('turns',['backlog_turn'],()=>new Map(db.find<Row>('backlog_turn').map(r=>[`${r.repo}#${r.number}:${r.role}`,r])));
 const row=(e:Pick<Keyed,'repo'|'number'|'next_role'>):Row|null=>{const r=rows().get(key(e.repo,e.number,e.next_role));return r?{...r}:null};
 const closed=(repo:string,number:number)=>{const s=db.get<{state:string}>('item',{repo:ci(repo),number},{cols:['state']})?.state;return s!==undefined&&s!=='open'};
 // Work in flight on an item: a live task on it or on its draft's pull request, or a live draft (published ones too, until merged or closed).
 const inFlight=(repo:string,number:number)=>!!liveDraft(db,repo,number)||db.exists('task',{repo:ci(repo),number,parent:null,state:oneOf(live)});
 // Work in flight when it was named, or begun since, has ended; an item nobody works on yet is waited for until it closes.
 const over=(i:Until['items'][number],since:number)=>closed(i.repo,i.number)||!inFlight(i.repo,i.number)
  &&(i.live||db.exists('task',{repo:ci(i.repo),number:i.number,parent:null,created_at:ge(since)}));
 // Whether a read says no less than a webhook GitHub timed at: the later GitHub time counts. In the same second, or where
 // the read has no time, the read counts unless something changed since: a webhook newer than the read.
 const counts=(read:HeadRead,at:number|null)=>{const later=read.seen===null?0:at===null?1:read.seen-at;return later>0||later===0&&!read.changed};
 // The head a decision is made at, with GitHub's time of it: the one the entry was shown at (its pull request's status as
 // read) when that is ahead of the webhooks, whose push was lost or is late; else the one the webhooks said.
 function headThen(repo:string,number:number):{head:string|null,head_at:number|null}{
  const item=db.get<{head:string|null,head_at:number|null}>('item',{repo:ci(repo),number,kind:'pr'},{cols:['head','head_at']}),read=o.headRead(repo,number);
  if(!read||item?.head&&item.head!==read.sha&&!counts(read,item.head_at))return {head:item?.head??null,head_at:item?.head_at??null};
  return {head:read.sha,head_at:item?.head===read.sha?Math.max(item.head_at??0,read.seen??0)||null:read.seen};
 }
 // Whether the pull request a skip was made on has another head now. Skipped at a known head, every other head a webhook
 // shows is recorded as it comes, whatever its commit's date (item-events.ts, endSkips). Skipped while the hub knew no
 // head, the first one it learns says which head the skip was at (item-events.ts, pinSkips). A row from before head was
 // kept needs evidence from after the skip: a push the hub received since, to another head than the item's last event
 // before the skip carried (a redelivery of that one is none). A head an older hub took from a read says nothing of
 // when it came, so without such a push the skip stands; a head that moves from now on ends it (endSkips).
 // A push whose webhook the hub missed shows only in the pull request's status as read (headRead): another head there
 // ends the skip when its commit is dated after it, since the read alone does not say when that head came. A read older
 // than the skipped head ends nothing.
 function headMoved(e:Keyed,r:Row):boolean{
  const read=o.headRead(e.repo,e.number);
  if(read&&read.at!==null&&read.at>r.decided_at!&&read.sha!==r.head&&counts(read,r.head_at))return true;
  if(r.head)return r.head===skipOver;
  const said=(ts:Record<string,unknown>)=>db.find<{data:string}>('event',{subject:ci(`${e.repo}#${e.number}`),type:oneOf(['item.opened','item.updated']),...ts},
   {order:[['seq','desc']],limit:200,cols:['data']}).map(x=>JSON.parse(x.data) as {action?:string,head?:string|null,older_head?:string});
  const then=said({ts:le(r.decided_at!)}).find(d=>d.head)?.head;
  return said({ts:gt(r.decided_at!)}).some(d=>d.action==='synchronize'&&!d.older_head&&!!d.head&&d.head!==then);
 }
 // Waiting for the lead: no decision, or one the entry came back from.
 const undecided=(r:Row)=>r.decision===null||r.decided_at!==null&&r.waiting_since>r.decided_at;
 const said=(r:Row):Was=>({decision:r.decision!,until:r.until?untilSaid(JSON.parse(r.until)):[],why:r.why??'',by:r.by??'',at:r.decided_at!});

 // Whether a decision stands for this entry as it is now.
 function stands(e:Keyed,r:Row):boolean{
  // Over once the entry waits for the lead again: work that starts anew on what it named does not bring it back.
  if(!r.decision||r.decided_at===null||r.waiting_since>r.decided_at||e.since>r.decided_at||(e.on??[e.number]).some(n=>o.personAfter(e.repo,n,r.decided_at!)))return false;
  // A skip of what was left after a part says nothing of another decision on the item.
  if(r.decision==='skip')return !e.seen&&!headMoved(e,r);
  const now=store.now(),u:Until=r.until?JSON.parse(r.until):{items:[],at:null};
  if(e.seen?!u.seen||!same(u.seen,e.seen):u.seen)return false;
  if(now-r.decided_at>=longestDeferMs||(u.at!==null&&now>=u.at))return false;
  return u.at!==null&&!u.items.length||u.items.some(i=>!over(i,r.decided_at!));
 }

 // What "until" may name: items (#N in the same project, OWNER/REPO#N) and one time (ISO).
 function parseUntil(repo:string,number:number,v:unknown):Until{
  const list=Array.isArray(v)?v:v===undefined||v===null?[]:[v];
  if(list.length>10)throw Error('until names at most ten things');
  const out:Until={items:[],at:null};
  for(const x of list){
   const s=String(x).trim(),m=/^(?:([\w.-]+\/[\w.-]+))?#(\d{1,9})$/.exec(s);
   if(m){
    const r=m[1]??repo,n=Number(m[2]);
    if(n===number&&r.toLowerCase()===repo.toLowerCase())throw Error('an entry cannot wait for itself');
    if(closed(r,n))throw Error(`${r}#${n} is closed already: nothing to wait for there`);
    out.items.push({repo:r,number:n,live:inFlight(r,n)});
    continue;
   }
   const at=/^\d{4}-\d\d-\d\d/.test(s)?Date.parse(s):NaN;
   if(!Number.isFinite(at))throw Error(`until takes items (#12, owner/repo#12) and a time (2027-01-31T09:00Z), not ${s.slice(0,60)}`);
   if(at<=store.now())throw Error(`${s} has passed`);
   if(at-store.now()>longestDeferMs)throw Error('a time is at most seven days ahead; what waits longer waits for an item or for a person (ask)');
   out.at=at;
  }
  if(!out.items.length&&out.at===null)throw Error('defer needs until: the items it waits for, or a time. What nobody should do is skip; what a person decides is ask');
  return out;
 }

 function decide(e:Keyed&Pick<BacklogEntry,'identity'>,d:{decision:unknown,until?:unknown,why:unknown},by:{token:string,scope:string}){
  if(d.decision!=='defer'&&d.decision!=='skip')throw Error('decision is defer or skip; to give it, item_give; to ask a person, ask');
  const why=typeof d.why==='string'?d.why.trim():'';
  if(!why||why.length>500)throw Error('why is 1 to 500 characters');
  if(d.decision==='skip'&&d.until!==undefined)throw Error('skip takes no until: it ends when a person says something new; with until it is a defer');
  if(d.decision==='skip'&&e.seen)throw Error('a skip has no end, and this decision is only the lead\'s: close the issue (or the pull request) if nothing is to be done, ask a person (ask), or defer it until an item or a time');
  const until=d.decision==='defer'?parseUntil(e.repo,e.number,d.until):null,now=store.now();
  if(until&&e.seen)until.seen=e.seen;
  store.write(emit=>{
   db.upsert('backlog_turn',{repo:e.repo.toLowerCase(),number:e.number,role:e.next_role,waiting_since:now,first_asked_at:null,asked_at:null,asked:0,
    decision:d.decision as string,until:until?JSON.stringify(until):null,why,by:by.token,decided_at:now,...headThen(e.repo,e.number)},['decision','until','why','by','decided_at','head','head_at']);
   const event=emit('backlog.decided',`${e.repo}#${e.number}`,{repo:e.repo,number:e.number,role:e.next_role,decision:d.decision,...until?{until:untilSaid(until)}:{},why,by},false);
   if(e.identity)decidedStep.set(event,e.identity.id);
  });
  return {repo:e.repo,number:e.number,next_role:e.next_role,decision:d.decision,...until?{until:untilSaid(until)}:{}};
 }

 return {row,decide,
  // The decision that keeps an entry out of the backlog now, or null.
  standing(e:Keyed):Was|null{const r=row(e);return r&&stands(e,r)?said(r):null},
  // A deferral of a lead-decides that is over stays over: a head pushed back or work begun anew on what it named does
  // not hide it again. before: when the pass that found it began; a decision made since rests on newer evidence.
  lapse(e:Keyed,before:number){
   const r=row(e);
   if(r?.decision==='defer'&&r.until&&(JSON.parse(r.until) as Until).seen&&r.decided_at!<before&&r.waiting_since<=r.decided_at!&&!stands(e,r))
    db.update('backlog_turn',{repo:r.repo,number:r.number,role:r.role},{waiting_since:store.now()});
  },
  // What was decided on it before, when that is over.
  before(e:Keyed):Was|null{const r=row(e);return r?.decision&&!stands(e,r)?said(r):null},
  // The undecided entries of the whole backlog, as just read: since when each waits for the lead. Those
  // decided on while it was read are not in the answer. One that comes anew (its decision ended, its step
  // began again, a person spoke on it) waits afresh; one that left the backlog (given, asked of a person,
  // held) waits no longer, and afresh if it returns.
  waiting(list:Keyed[]){
   const now=store.now(),out=new Map<Keyed,Turn>(),here=new Set<string>();
   store.write(()=>{
    for(const e of list){
     let r=row(e);
     here.add(key(e.repo,e.number,e.next_role));
     if(r&&stands(e,r))continue;
     const from=r?Math.max(r.waiting_since,r.first_asked_at??0):0;
     if(!r||(r.decided_at!==null&&r.waiting_since<=r.decided_at)||e.since>from||o.personAfter(e.repo,e.number,from)){
      // The decision that ended stays readable (before) until the next one.
      db.upsert('backlog_turn',{repo:e.repo.toLowerCase(),number:e.number,role:e.next_role,waiting_since:Math.max(now,(r?.decided_at??0)+1),asked:0},
       (_old,row)=>({waiting_since:row.waiting_since,first_asked_at:null,asked_at:null,asked:0}));
      r=row(e);
     }
     out.set(e,{first_asked_at:r!.first_asked_at,asked:r!.asked,asked_at:r!.asked_at});
    }
    for(const r of db.find<Row>('backlog_turn'))
     if(undecided(r)&&!here.has(key(r.repo,r.number,r.role)))db.delete('backlog_turn',{repo:r.repo,number:r.number,role:r.role});
    // A deferral is long over after a month; a skip stands until a person speaks or a new head comes, so it goes only with its item.
    for(const r of db.find<Row>('backlog_turn',{decided_at:notNull}))
     if(r.decided_at!<now-30*86_400_000&&(r.decision==='defer'||db.exists('item',{repo:ci(r.repo),number:r.number,state:ne('open')})))db.delete('backlog_turn',{repo:r.repo,number:r.number,role:r.role});
   });
   return out;
  },
  // The lead was asked about these.
  asked(list:Keyed[]){
   const now=store.now();
   store.write(()=>{for(const e of list)db.update('backlog_turn',{repo:e.repo.toLowerCase(),number:e.number,role:e.next_role},r=>({asked:r.asked+1,asked_at:now,first_asked_at:r.first_asked_at??now}))});
  },
  lastAsked:()=>db.num("(max (at $backlog_turn 'asked_at))")??-Infinity,
  // No agent is free: the lead could give nothing, so its time to answer starts again with the next
  // question. How often it was asked stays, so that an agent that comes and goes is not a question each time.
  ended(){db.update('backlog_turn',{first_asked_at:notNull},r=>undecided(r as Row)?{first_asked_at:null}:null)},
  // When the next deferral ends by its time or its week, whatever else happens; null without one. since: when the
  // backlog gone by was read (computed_at), so that one that ended during the read, and only then, is in the past.
  nextEnd(since=store.now()):number|null{
   let at:number|null=null;
   for(const r of db.find<Row>('backlog_turn',{decision:'defer',decided_at:notNull}).filter(r=>r.waiting_since<=r.decided_at!)){
    const u:Until|null=r.until?JSON.parse(r.until):null,end=Math.min(u?.at??Infinity,r.decided_at!+longestDeferMs);
    if(end>since&&(at===null||end<at))at=end;
   }
   return at;
  }};
}
export type Turns=ReturnType<typeof turns>;
