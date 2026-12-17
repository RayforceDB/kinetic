import {takes,type Coordinator} from './coordinator';
import {defaultRole} from './github-events';
import {defaultRounds,latestRevision,liveDraft,parseCi,revisionCount,type Draft,type Drafts} from './drafts';
import type {Item,ProjectItems} from './project-items';
import {acceptanceSaid,overlap,overlapsWith,pathsSaid,triageOf} from './quality';
import {itemRoom} from './room-names';
import {isWriter} from './rules';
import type {Store} from './store';
import {turns as makeTurns,type Was} from './turns';
import type {Offer} from '../shared/bus';

// The real backlog (HUB.md, Backlog; design/room-first.md C and G): per active project, the items that
// have a next step for agents and nothing in flight, with that step and why, from the hub's records
// and the project's open items (project-items.ts, read from GitHub and cached; webhooks keep the
// item table current in between). Free agents are filled from it, never with more work on items in
// flight; with nothing here, idle agents are fine.
//
// Steps, one per item:
//   triage  an open issue (or a person's pull request: review) no Kinetic task ever touched
//   fix     an issue whose triage finished with PATHS or ACCEPT and that no writer took up since; a
//           draft whose current revision a review asked changes on, with no writer
//   review  a draft revision that lacks a role the project's rules require (rules normally open it)
//   round   a draft's pull request with a red pipeline at Kinetic's head or a person's change request
//           since the last round, with no writer (draft_round {from: checks | review})
//   relook  an item a person updated (a comment, an edit, a review, a reopen) after its last result
// Left out: paused projects, items with a live task (on the issue or its draft's pull request), items
// held (pr_hold), closed items, items with a question to people unanswered, drafts out of writer rounds,
// entries the lead decided on (deferred until something, or skipped: turns.ts),
// GitHub draft pull requests.

export type BacklogStep='triage'|'fix'|'review'|'round'|'relook';
export type BacklogEntry={repo:string,number:number,kind:'issue'|'pr',title:string,url:string,author:string|null,
 next_role:string,step:BacklogStep,why:string,
 // since: when the item began waiting for this step (epoch ms); age_ms: how long ago that was.
 since:number,age_ms:number,
 // people: a person waits on it (their issue or pull request, their change request, their new word); else the hub's own pipeline.
 people:boolean,
 // What its task will need on a node: the role's requires in the project, else what the project's tasks of the role required last.
 requires:string[],
 // Live drafts and writers in the project whose paths touch the paths it is expected to touch (its triage's PATHS).
 overlaps:{number:number,paths:string[]}[],
 paths?:string[],
 // A fix after triage: how many ACCEPT lines the triage gave (auto-fill opens only those with some).
 accept?:number,
 draft?:{id:number,revision:number,issue:number},
 round?:{from:'checks'|'review',pull:number},
 // What the lead decided on it before, now over (a defer's end came, or a person spoke).
 was?:Was};
export type Excluded={in_flight:number,held:number,asked:number,out_of_rounds:number,decided:number};
// Entries the lead decided on, left out while the decision stands.
export type Decided={repo:string,number:number,title:string,next_role:string}&Was;
export type Taker={pin:string,name:string|null};
export type MatchedEntry=BacklogEntry&{takers:Taker[],assign?:Taker,waits_for?:number};
// A free node as capacity sees it.
export type FreeNode={pin:string,name:string|null,login:string|null,account:number|null,free:number,chosen:'all'|string[],tools:Record<string,unknown>|null,agents_detail:unknown[],drafts?:boolean};
export type BacklogReport={entries:MatchedEntry[],total:number,takeable:number,fillable:number,free:number,
 projects:{repo:string,entries:number,source:'github'|'hub',fetched_at:number|null,truncated:boolean}[],excluded:Excluded,decided:Decided[],computed_at:number};

const live="state IN ('open','assigned','waiting')";
const maxEntries=50;
const isBot=(login:string|null|undefined)=>!login||/\[bot\]$/i.test(login);
const day=(ms:number)=>new Date(ms).toISOString().slice(0,10);

export function backlog(store:Store,coord:Pick<Coordinator,'role'|'needs'|'runNeeds'>,o:{items?:ProjectItems|null,drafts?:Drafts|null,rounds?:number,
 // A project's open items are read again from GitHub at most this often, and no sooner than minMs after a webhook said they changed.
 refreshMs?:number,minMs?:number,log?:(line:Record<string,unknown>)=>void}={}){
 const {db}=store,log=o.log??(()=>{});
 const refreshMs=o.refreshMs??5*60_000,minMs=o.minMs??30_000,rounds=o.rounds??defaultRounds;
 const snaps=new Map<string,{items:Item[],at:number,truncated:boolean}>();
 // When the hub first listed an item without GitHub's created_at (or an item.opened): its waiting starts there.
 const firstSeen=new Map<string,number>();
 const seen=(repo:string,number:number)=>{const k=`${repo.toLowerCase()}#${number}`;let t=firstSeen.get(k);if(t===undefined){t=store.now();firstSeen.set(k,t)}return t};
 const dirty=new Set<string>();
 // Webhooks about an item's list (opened, closed, edited) mark the project's snapshot old.
 store.listen(e=>{if((e.type==='item.opened'||e.type==='item.closed'||e.type==='item.updated')&&typeof e.data?.repo==='string')dirty.add(e.data.repo.toLowerCase())});

 async function openItems(repo:string){
  const k=repo.toLowerCase(),s=snaps.get(k),now=store.now();
  if(o.items&&(!s||now-s.at>refreshMs||(dirty.has(k)&&now-s.at>minMs))){
   try{
    const r=await o.items.list(repo);
    snaps.set(k,{items:r.items,at:now,truncated:r.truncated});dirty.delete(k);
   }catch(e){
    log({level:'warn',job:'backlog',repo,error:String((e as Error)?.message??e).slice(0,200)});
    // No GitHub (no App) or GitHub down: the item table, and the last snapshot if any.
    if(!s)snaps.set(k,{items:[],at:now-refreshMs+minMs,truncated:false});
   }
  }
  return snaps.get(k)??null;
 }

 // ---- what the hub's records say about an item
 type T={id:number,role:string,state:string,ended_at:number|null,created_at:number,requires:string|null};
 const tasksOn=(repo:string,numbers:number[])=>db.query<T&{number:number},any[]>(`SELECT id,number,role,state,ended_at,created_at,requires FROM task
  WHERE lower(repo)=lower(?) AND number IN (${numbers.map(()=>'?').join(',')}) AND parent IS NULL ORDER BY id`).all(repo,...numbers);
 const held=(repo:string,number:number)=>!!db.query('SELECT 1 FROM pr_hold WHERE lower(repo)=lower(?) AND number=?').get(repo,number);
 // A question to people in the item's room that nobody answered or dismissed (the lead's ask, the hub's questions about rounds and checks).
 const asked=(repo:string,number:number)=>!!db.query<{seq:number},[string]>(`SELECT q.seq FROM event q WHERE q.subject=? AND q.type='room.message'
  AND json_extract(q.data,'$.kind')='question' AND EXISTS (SELECT 1 FROM json_each(q.data,'$.mentions') m WHERE m.value NOT IN ('lead','brain'))
  AND NOT EXISTS (SELECT 1 FROM event a WHERE a.subject=q.subject AND a.type='room.message' AND a.seq>q.seq AND json_extract(a.data,'$.reply_to')=q.seq)
  AND NOT EXISTS (SELECT 1 FROM need_dismissed n WHERE n.seq=q.seq)
  LIMIT 1`).get(itemRoom(repo,number));
 // The latest word of a person on the item after ts: on GitHub (not Kinetic's App, not a bot) or in its room.
 function personAfter(repo:string,number:number,ts:number):{ts:number,who:string,what:string}|null{
  const rows=db.query<{ts:number,type:string,data:string},[string,number]>(`SELECT ts,type,data FROM event WHERE subject=? AND ts>?
   AND type IN ('item.opened','item.commented','item.updated','item.reviewed') ORDER BY seq DESC LIMIT 50`).all(`${repo}#${number}`,ts);
  for(const r of rows){
   const d=JSON.parse(r.data);
   const who=r.type==='item.commented'?d.comment?.author??d.by:r.type==='item.reviewed'?d.review?.author??d.by:d.by;
   if(isBot(who)||d.comment?.kinetic||d.review?.bot)continue;
   if(r.type==='item.updated'&&!['edited','reopened'].includes(d.action))continue;
   const what=r.type==='item.commented'?'commented':r.type==='item.reviewed'?`reviewed (${d.review?.state??'commented'})`:r.type==='item.opened'?(d.action==='reopened'?'reopened it':'opened it'):'edited it';
   return {ts:r.ts,who,what};
  }
  const m=db.query<{ts:number,login:string|null},[string,number]>(`SELECT ts,json_extract(data,'$.from.login') AS login FROM event WHERE subject=? AND type='room.message' AND ts>?
   AND json_extract(data,'$.from.kind')='person' ORDER BY seq DESC LIMIT 1`).get(itemRoom(repo,number),ts);
  return m?{ts:m.ts,who:m.login??'a person',what:'wrote in its room'}:null;
 }
 const turns=makeTurns(store,{personAfter});
 const hasRole=(role:string,repo:string)=>!!coord.role(role,repo);
 function requires(role:string,repo:string):string[]{
  const own=coord.needs({requires:null,role,repo});
  if(own.length)return own;
  const last=db.query<{requires:string},[string,string]>("SELECT requires FROM task WHERE lower(repo)=lower(?) AND role=? AND requires IS NOT NULL ORDER BY id DESC LIMIT 1").get(repo,role);
  return last?coord.needs({requires:last.requires,role,repo}):[];
 }
 const spent=(d:Draft)=>o.drafts?o.drafts.spent(d):Math.max(0,revisionCount(db,d.id)-1)>=rounds+d.granted;

 type Known={number:number,kind:'issue'|'pr',title:string,url:string,author:string|null,created:number|null,draft:boolean};
 type Out={entry?:Omit<BacklogEntry,'age_ms'|'requires'|'overlaps'>&{overlaps?:BacklogEntry['overlaps']},excluded?:keyof Excluded};

 async function classifyIssue(repo:string,i:Known):Promise<Out[]>{
  const base={repo,number:i.number,kind:'issue' as const,title:i.title,url:i.url,author:i.author};
  const d=liveDraft(db,repo,i.number);
  const pull=d?.pull_url?Number(/\/pull\/(\d+)$/.exec(d.pull_url)?.[1]??0)||null:null;
  const tasks=tasksOn(repo,pull?[i.number,pull]:[i.number]);
  if(tasks.some(t=>['open','assigned','waiting'].includes(t.state)))return [{excluded:'in_flight'}];
  if(held(repo,i.number)||(pull&&held(repo,pull)))return [{excluded:'held'}];
  if(asked(repo,i.number)||(pull&&asked(repo,pull))||d?.question!=null)return [{excluded:'asked'}];
  const people=!isBot(i.author);
  if(d){
   if(spent(d))return [{excluded:'out_of_rounds'}];
   const last=latestRevision(db,d.id);
   if(!last)return [];
   const draft={id:d.id,revision:last.n,issue:d.number};
   if(d.state==='published'&&pull){
    const ci=parseCi(d.ci) as {head?:string,state?:string,since?:number,failing?:string[],question?:number}|null;
    if(ci?.state==='fix-failed')return [{excluded:'asked'}];
    if(ci?.state==='failing'&&ci.head&&!db.query("SELECT 1 FROM draft_round WHERE draft=? AND kind='checks' AND head=?").get(d.id,ci.head))
     return [{entry:{...base,next_role:'fix',step:'round',people:false,since:ci.since??d.updated_at,draft,round:{from:'checks',pull},
      why:`the checks of #${pull} fail at ${ci.head.slice(0,12)} (${(ci.failing??[]).slice(0,3).join(', ')||'failing'}) and no fix round ran for that head`}}];
    // A person's change request on the pull request since the last review round (and since the revision on it).
    const lastRound=db.query<{at:number|null},[number]>("SELECT max(created_at) AS at FROM draft_round WHERE draft=? AND kind='review'").get(d.id)?.at??0;
    const after=Math.max(lastRound,last.created_at);
    const req=db.query<{ts:number,data:string},[string,number]>(`SELECT ts,data FROM event WHERE subject=? AND type='item.reviewed' AND ts>?
     AND json_extract(data,'$.review.state')='changes_requested' ORDER BY seq DESC LIMIT 10`).all(`${repo}#${pull}`,after)
     .map(r=>({ts:r.ts,d:JSON.parse(r.data)})).find(r=>!isBot(r.d.review?.author)&&!r.d.review?.bot);
    if(req)return [{entry:{...base,next_role:'fix',step:'round',people:true,since:req.ts,draft,round:{from:'review',pull},
     why:`${req.d.review.author} asked for changes on #${pull} on ${day(req.ts)}, after the last round`}}];
    return [];
   }
   if(!o.drafts)return [];
   const s=await o.drafts.status(repo,i.number);
   if(!s)return [];
   const out:Out[]=[];
   const changes=s.blockers.find(b=>b.kind==='verdict-changes');
   if(changes){
    const at=db.query<{at:number|null},[number,number]>("SELECT max(ended_at) AS at FROM task WHERE draft=? AND draft_rev=? AND verdict='changes'").get(d.id,last.n)?.at??last.created_at;
    out.push({entry:{...base,next_role:'fix',step:'fix',people:false,since:at,draft,why:`${changes.detail}; no writer took it up`}});
   }
   else for(const role of s.required_roles)
    if(!s.verdicts.some(v=>v.role===role&&v.current)&&!s.running.some(r=>r.role===role))
     out.push({entry:{...base,next_role:role,step:'review',people:false,since:last.created_at,draft,why:`the project's rules want ${role} at revision ${last.n}, and none ran`}});
   return out;
  }
  if(!tasks.length){
   const role=hasRole('triage',repo)?'triage':defaultRole.issue;
   if(!hasRole(role,repo))return [];
   return [{entry:{...base,next_role:role,step:'triage',people,since:i.created??seen(repo,i.number),
    why:`open${i.created?` since ${day(i.created)}`:''}${i.author?` (by ${i.author})`:''}; no Kinetic task yet`}}];
  }
  const tr=triageOf(db,repo,i.number);
  if(tr&&hasRole(defaultRole.issue,repo)&&!tasks.some(t=>isWriter(t.role)&&t.id>tr.id)){
   const output=db.query<{output:string|null,ended_at:number|null},[number]>('SELECT output,ended_at FROM task WHERE id=?').get(tr.id)!;
   const paths=pathsSaid(output.output)??[],accept=acceptanceSaid(output.output);
   if(paths.length||accept.length)
    return [{entry:{...base,next_role:defaultRole.issue,step:'fix',people,since:output.ended_at??store.now(),paths,accept:accept.length,overlaps:overlapsWith(db,repo,i.number,paths).map(w=>({number:w.number,paths:w.paths})),
     why:`triage (task ${tr.id}) finished${paths.length?` with PATHS ${paths.slice(0,3).join(', ')}${paths.length>3?` and ${paths.length-3} more`:''}`:''}${accept.length?`${paths.length?',':' with'} ${accept.length} ACCEPT`:''}; no writer since`}}];
  }
  return relook(base,tasks,people,role=>isWriter(role)?(hasRole('triage',repo)?'triage':role):role);
 }
 function relook(base:{repo:string,number:number,kind:'issue'|'pr',title:string,url:string,author:string|null},tasks:T[],people:boolean,roleFor:(last:string)=>string):Out[]{
  const done=tasks.filter(t=>t.state==='done'&&t.ended_at!==null).sort((a,b)=>b.ended_at!-a.ended_at!)[0];
  if(!done)return [];
  const p=personAfter(base.repo,base.number,done.ended_at!);
  if(!p)return [];
  const role=roleFor(done.role);
  if(!hasRole(role,base.repo))return [];
  return [{entry:{...base,next_role:role,step:'relook',people:true,since:p.ts,why:`${p.who} ${p.what} on ${day(p.ts)}, after the last result: ${done.role} (task ${done.id})`}}];
 }
 function classifyPull(repo:string,i:Known):Out[]{
  if(i.draft)return [];
  const base={repo,number:i.number,kind:'pr' as const,title:i.title,url:i.url,author:i.author};
  // Kinetic's own pull requests: a draft's continues on its issue; one a task opened is that task's work.
  if(db.query("SELECT 1 FROM draft WHERE state<>'closed' AND lower(pull_url)=lower(?)").get(`https://github.com/${repo}/pull/${i.number}`))return [];
  if(db.query('SELECT 1 FROM task WHERE lower(pull_url)=lower(?)').get(`https://github.com/${repo}/pull/${i.number}`))return [];
  const tasks=tasksOn(repo,[i.number]);
  if(tasks.some(t=>['open','assigned','waiting'].includes(t.state)))return [{excluded:'in_flight'}];
  if(held(repo,i.number))return [{excluded:'held'}];
  if(asked(repo,i.number))return [{excluded:'asked'}];
  const people=!isBot(i.author);
  if(!tasks.length){
   const role=defaultRole.pr;
   if(!people||!hasRole(role,repo))return [];
   return [{entry:{...base,next_role:role,step:'triage',people,since:i.created??seen(repo,i.number),
    why:`a pull request by ${i.author}${i.created?`, open since ${day(i.created)}`:''}; no Kinetic task yet`}}];
  }
  return relook(base,tasks,people,role=>role);
 }

 // The open items of a project: its GitHub list (cached) with what webhooks said since, else the item table.
 async function known(repo:string){
  const snap=await openItems(repo);
  const out=new Map<number,Known>();
  const ts=(s:string|null|undefined)=>{const t=s?Date.parse(s):NaN;return Number.isFinite(t)?t:null};
  for(const i of snap?.items??[])if(i.state==='open')out.set(i.number,{number:i.number,kind:i.kind,title:i.title,url:i.url,author:i.author,created:ts(i.created_at),draft:i.kind==='pr'&&i.draft});
  const since=snap&&snap.items.length?snap.at:0;
  for(const r of db.query<{number:number,kind:'pr'|'issue',title:string,author:string|null,url:string,state:string,draft:number,updated_at:number},[string]>(
   'SELECT number,kind,title,author,url,state,draft,updated_at FROM item WHERE lower(repo)=lower(?) ORDER BY number DESC LIMIT 2000').all(repo)){
   if(r.state!=='open'){if(r.updated_at>=since)out.delete(r.number);continue}
   if(!out.has(r.number)){
    const opened=db.query<{ts:number|null},[string]>("SELECT min(ts) AS ts FROM event WHERE type='item.opened' AND subject=?").get(`${repo}#${r.number}`)?.ts??null;
    out.set(r.number,{number:r.number,kind:r.kind,title:r.title,url:r.url,author:r.author,created:opened,draft:r.draft===1});
   }
  }
  // A live draft's issue is open (closing the issue closes the draft), whatever list missed it.
  for(const d of db.query<{number:number},[string]>("SELECT number FROM draft WHERE lower(repo)=lower(?) AND state<>'closed'").all(repo))
   if(!out.has(d.number)){
    const t=db.query<{title:string},[string,number]>('SELECT title FROM task WHERE lower(repo)=lower(?) AND number=? ORDER BY id LIMIT 1').get(repo,d.number);
    out.set(d.number,{number:d.number,kind:'issue',title:t?.title??`${repo}#${d.number}`,url:`https://github.com/${repo}/issues/${d.number}`,author:null,created:null,draft:false});
   }
  return {items:[...out.values()],source:snap&&snap.items.length?'github' as const:'hub' as const,fetched_at:snap&&snap.items.length?snap.at:null,truncated:snap?.truncated??false};
 }

 // The backlog: every entry of the active projects (or one), ordered people first by age, then the
 // rest by project and age; at most limit (50).
 async function list(opt:{repo?:string|null,limit?:number}={}){
  const now=store.now();
  const projects=db.query<{full_name:string},[string|null]>(`SELECT full_name FROM projects WHERE active=1 AND paused=0 AND (?1 IS NULL OR lower(full_name)=lower(?1))
   ORDER BY lower(full_name)`).all(opt.repo??null);
  const excluded:Excluded={in_flight:0,held:0,asked:0,out_of_rounds:0,decided:0};
  const decided:Decided[]=[];
  const all:BacklogEntry[]=[];
  const per:BacklogReport['projects']=[];
  for(const p of projects){
   const k=await known(p.full_name);
   let n=0;
   for(const i of k.items.sort((a,b)=>a.number-b.number)){
    const outs=i.kind==='issue'?await classifyIssue(p.full_name,i):classifyPull(p.full_name,i);
    for(const x of outs){
     if(x.excluded){excluded[x.excluded]++;continue}
     const e=x.entry!;
     const standing=turns.standing(e);
     if(standing){excluded.decided++;decided.push({repo:e.repo,number:e.number,title:e.title,next_role:e.next_role,...standing});continue}
     const was=turns.before(e);
     all.push({...e,overlaps:e.overlaps??[],requires:requires(e.next_role,p.full_name),age_ms:Math.max(0,now-e.since),...was?{was}:{}});n++;
    }
   }
   per.push({repo:p.full_name,entries:n,source:k.source,fetched_at:k.fetched_at,truncated:k.truncated});
  }
  all.sort((a,b)=>Number(b.people)-Number(a.people)||(a.people?a.since-b.since:0)||a.repo.toLowerCase().localeCompare(b.repo.toLowerCase())||a.since-b.since||a.number-b.number);
  const limit=Math.max(1,Math.min(maxEntries,Math.floor(opt.limit??maxEntries)));
  return {entries:all,limit,projects:per,excluded,decided:decided.sort((a,b)=>b.at-a.at),computed_at:now};
 }

 // Which free nodes may take each entry, and one assignment of entries to free slots: each entry one
 // slot of a node that may take it, one per item, fixes whose paths touch one already placed wait for it
 // (independent work only). A node may not take its owner's own item.
 function match(entries:BacklogEntry[],free:FreeNode[]){
  const slots=new Map(free.map(n=>[n.pin,n.free]));
  const placed:BacklogEntry[]=[];
  let fillable=0,takeable=0;
  const out:MatchedEntry[]=entries.map(e=>{
   const run=coord.runNeeds({role:e.next_role,repo:e.repo});
   const may=free.filter(n=>n.free>0&&!(n.login&&e.author&&n.login.toLowerCase()===e.author.toLowerCase())
    &&takes({chosen:n.chosen,account:n.account,tools:n.tools as any,ready_agents:n.agents_detail as Offer[],drafts:n.drafts},
     {repo:e.repo,author_id:null,needs:e.requires,run,reviews:e.step==='review'&&e.kind==='issue'}));
   const m:MatchedEntry={...e,takers:may.slice(0,5).map(n=>({pin:n.pin,name:n.name}))};
   if(!may.length)return m;
   takeable++;
   const clash=e.paths?.length?placed.find(x=>x.repo.toLowerCase()===e.repo.toLowerCase()&&x.paths?.length&&overlap(e.paths!,x.paths).length):undefined;
   if(clash){m.waits_for=clash.number;return m}
   if(placed.some(x=>x.repo.toLowerCase()===e.repo.toLowerCase()&&x.number===e.number))return m;
   const n=may.filter(n=>slots.get(n.pin)!>0).sort((a,b)=>slots.get(b.pin)!-slots.get(a.pin)!)[0];
   if(!n)return m;
   slots.set(n.pin,slots.get(n.pin)!-1);
   placed.push(e);fillable++;
   m.assign={pin:n.pin,name:n.name};
   return m;
  });
  return {entries:out,takeable,fillable};
 }

 async function report(opt:{repo?:string|null,limit?:number,all?:boolean,free?:FreeNode[]}={}):Promise<BacklogReport>{
  const l=await list(opt);
  const free=(opt.free??[]).filter(n=>n.free>0);
  const m=match(l.entries,free);
  return {entries:opt.all?m.entries:m.entries.slice(0,l.limit),total:l.entries.length,takeable:m.takeable,fillable:m.fillable,free:free.reduce((s,n)=>s+n.free,0),
   projects:l.projects,excluded:l.excluded,decided:l.decided.slice(0,l.limit),computed_at:l.computed_at};
 }
 // The lead's answers to entries: each on its own, so that one refused does not lose the others.
 async function decide(asked:{repo:string,number:number,decision:unknown,until?:unknown,why:unknown}[],by:{token:string,scope:string}){
  const out:Record<string,unknown>[]=[],lists=new Map<string,Awaited<ReturnType<typeof list>>>();
  for(const a of asked){
   const k=a.repo.toLowerCase();
   try{
    let l=lists.get(k);
    if(!l)lists.set(k,l=await list({repo:a.repo}));
    const mine:Pick<BacklogEntry,'repo'|'number'|'next_role'|'since'>[]=l.entries.filter(e=>e.number===a.number);
    // Decided already: decided anew, for the same step.
    if(!mine.length)for(const d of l.decided)if(d.number===a.number)mine.push({repo:d.repo,number:d.number,next_role:d.next_role,since:0});
    if(!mine.length)throw Error('not in the backlog: it is in flight, held, asked or closed, or has no next step');
    for(const e of mine)out.push(turns.decide(e,a,by));
   }catch(err){out.push({repo:a.repo,number:a.number,error:String((err as Error)?.message??err).slice(0,300)})}
  }
  return {decisions:out};
 }
 return {list,match,report,decide,turns,
  // Forget the snapshots (tests; a project's list read again at once).
  reset(){snaps.clear();dirty.clear();firstSeen.clear()}};
}
export type Backlog=ReturnType<typeof backlog>;
export const backlogKey=(e:{repo:string,number:number,next_role:string})=>`${e.repo.toLowerCase()}#${e.number}:${e.next_role}`;
