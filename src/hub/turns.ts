import type {BacklogEntry} from './backlog';
import {liveDraft} from './drafts';
import type {Store} from './store';
import {ci,ge,ne,notNull,oneOf} from './rdb';

// Whose turn a backlog entry is (HUB.md, The lead's turn). Choosing what to do next is the lead's: an
// entry free agents could take stays the lead's until it answers it, and the hub holds the question, not
// the lead's memory. The four answers:
//   give   item_give (or draft_round): the item is in flight and leaves the backlog;
//   ask    ask: a question to people waits in its room, and the backlog leaves it out;
//   defer  backlog_decide {decision: defer, until}: left out until what it waits for is over. It ends when
//          every item it names is closed, or the work in flight there when it was deferred has ended; at
//          its date; and after a week whatever it named, so nothing is put off for good unseen;
//   skip   backlog_decide {decision: skip}: left out until a person says something new on it, or its pull request
//          gets a new head (backlog.ts, headSince: the push the hub saw, not the commit's date).
// A person's word on the item, or a step that began after the decision, ends either: the entry comes back
// with what was decided before (was). Until it is answered the lead is asked again, further and further
// apart (capacity.ts), and only when it stays silent for the lead's wait does auto-fill take the routine ones.
//
// backlog.decided  subject OWNER/REPO#N, data {repo, number, role, decision, until, why, by}

export type Decision='defer'|'skip';
export type Until={items:{repo:string,number:number,live:boolean}[],at:number|null};
export type Was={decision:Decision,until:string[],why:string,by:string,at:number};
type Row={repo:string,number:number,role:string,waiting_since:number,first_asked_at:number|null,asked_at:number|null,asked:number,
 decision:Decision|null,until:string|null,why:string|null,by:string|null,decided_at:number|null};
const key=(repo:string,number:number,role:string)=>`${repo.toLowerCase()}#${number}:${role}`;
// first_asked_at: since when its time to answer runs, null before it was asked.
export type Turn={first_asked_at:number|null,asked:number,asked_at:number|null};
type Keyed=Pick<BacklogEntry,'repo'|'number'|'next_role'|'since'>;

export const longestDeferMs=7*86_400_000;
const live=['open','assigned','waiting'];
// How long after the nth asking the lead is asked again: 10, 20, 40, then every 60 minutes.
export const askAgainMs=(asked:number,unit=60_000)=>Math.min(60,10*2**Math.max(0,asked-1))*unit;
export const untilSaid=(u:Until)=>[...u.items.map(i=>`${i.repo}#${i.number}`),...u.at===null?[]:[new Date(u.at).toISOString().slice(0,16)+'Z']];

export function turns(store:Store,o:{
 // The latest word of a person on an item after a time (backlog.ts).
 personAfter:(repo:string,number:number,ts:number)=>{ts:number}|null}){
 const {db}=store;
 const row=(e:Pick<Keyed,'repo'|'number'|'next_role'>)=>db.get<Row>('backlog_turn',{repo:e.repo.toLowerCase(),number:e.number,role:e.next_role});
 const closed=(repo:string,number:number)=>{const s=db.get<{state:string}>('item',{repo:ci(repo),number},{cols:['state']})?.state;return s!==undefined&&s!=='open'};
 // Work in flight on an item: a live task on it or on its draft's pull request, or a live draft (published ones too, until merged or closed).
 const inFlight=(repo:string,number:number)=>!!liveDraft(db,repo,number)||db.exists('task',{repo:ci(repo),number,parent:null,state:oneOf(live)});
 // Work in flight when it was named, or begun since, has ended; an item nobody works on yet is waited for until it closes.
 const over=(i:Until['items'][number],since:number)=>closed(i.repo,i.number)||!inFlight(i.repo,i.number)
  &&(i.live||db.exists('task',{repo:ci(i.repo),number:i.number,parent:null,created_at:ge(since)}));
 // Waiting for the lead: no decision, or one the entry came back from.
 const undecided=(r:Row)=>r.decision===null||r.decided_at!==null&&r.waiting_since>r.decided_at;
 const said=(r:Row):Was=>({decision:r.decision!,until:r.until?untilSaid(JSON.parse(r.until)):[],why:r.why??'',by:r.by??'',at:r.decided_at!});

 // Whether a decision stands for this entry as it is now.
 function stands(e:Keyed,r:Row):boolean{
  // Over once the entry waits for the lead again: work that starts anew on what it named does not bring it back.
  if(!r.decision||r.decided_at===null||r.waiting_since>r.decided_at||e.since>r.decided_at||o.personAfter(e.repo,e.number,r.decided_at))return false;
  if(r.decision==='skip')return true;
  const now=store.now(),u:Until=r.until?JSON.parse(r.until):{items:[],at:null};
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

 function decide(e:Keyed,d:{decision:unknown,until?:unknown,why:unknown},by:{token:string,scope:string}){
  if(d.decision!=='defer'&&d.decision!=='skip')throw Error('decision is defer or skip; to give it, item_give; to ask a person, ask');
  const why=typeof d.why==='string'?d.why.trim():'';
  if(!why||why.length>500)throw Error('why is 1 to 500 characters');
  if(d.decision==='skip'&&d.until!==undefined)throw Error('skip takes no until: it ends when a person says something new; with until it is a defer');
  const until=d.decision==='defer'?parseUntil(e.repo,e.number,d.until):null,now=store.now();
  store.write(emit=>{
   db.upsert('backlog_turn',{repo:e.repo.toLowerCase(),number:e.number,role:e.next_role,waiting_since:now,first_asked_at:null,asked_at:null,asked:0,
    decision:d.decision as string,until:until?JSON.stringify(until):null,why,by:by.token,decided_at:now},['decision','until','why','by','decided_at']);
   emit('backlog.decided',`${e.repo}#${e.number}`,{repo:e.repo,number:e.number,role:e.next_role,decision:d.decision,...until?{until:untilSaid(until)}:{},why,by},false);
  });
  return {repo:e.repo,number:e.number,next_role:e.next_role,decision:d.decision,...until?{until:untilSaid(until)}:{}};
 }

 return {row,decide,
  // The decision that keeps an entry out of the backlog now, or null.
  standing(e:Keyed):Was|null{const r=row(e);return r&&stands(e,r)?said(r):null},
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
    // A deferral is long over after a month; a skip stands until a person speaks, so it goes only with its item.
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
  // When the next deferral ends by its time or its week, whatever else happens; null without one.
  nextEnd():number|null{
   let at:number|null=null;
   for(const r of db.find<Row>('backlog_turn',{decision:'defer',decided_at:notNull}).filter(r=>r.waiting_since<=r.decided_at!)){
    const u:Until|null=r.until?JSON.parse(r.until):null,end=Math.min(u?.at??Infinity,r.decided_at!+longestDeferMs);
    if(end>store.now()&&(at===null||end<at))at=end;
   }
   return at;
  }};
}
export type Turns=ReturnType<typeof turns>;
