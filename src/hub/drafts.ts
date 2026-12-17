import type {Database} from 'bun:sqlite';
import {isWriter} from './rules';
import {createRoom,itemRoom,leadFirst,repliedSql,taskOf} from './rooms';
import type {Emit,Store} from './store';
import {isLeadKind} from '../shared/bus';
import type {Access} from './access';
import {overlapsWith,triageOf} from './quality';
import {describeFixing,fixingPulls,type FixingPull} from './fixed-elsewhere';
import {markerOurs} from './merge3';

// Drafts (HUB.md, Drafts): work on an issue is iterated inside Kinetic before GitHub sees it. A
// writer's result on an issue is not published when it finishes: it becomes the next revision of the
// issue's draft, one line of work per issue. Reviews run on a revision inside Kinetic (rules on
// draft.revised); the lead publishes the draft (draft_publish, publish.ts) once every role the
// project's rules require approved its current revision, as one pull request, and later revisions as
// one commit each on its branch. Writer rounds are bounded (KINETIC_HUB_DRAFT_ROUNDS); past them a
// person decides. Nothing here waits or polls: revisions are recorded with task.done, the rest
// answers events.
//
// draft.revised   subject OWNER/REPO#N, data {repo, number, draft, revision, task, base_ref}
// draft.kept      subject the task id, data {repo, number, draft?, reason}: a result that is not a revision
// draft.published subject OWNER/REPO#N, data {repo, number, draft, revision, url, kind: pull_request|commit, sha?, why?, by?}
// draft.granted   subject OWNER/REPO#N, data {repo, number, draft, granted, by}
// draft.asked     subject OWNER/REPO#N, data {repo, number, draft, question, room}
// draft.closed    subject OWNER/REPO#N, data {repo, number, draft, why}

export type Draft={id:number,repo:string,number:number,base_ref:string,base:string|null,state:'open'|'published'|'closed',
 pull_task:number|null,pull_url:string|null,pushed_sha:string|null,pending_sha:string|null,pending_rev:number|null,published_rev:number|null,
 granted:number,question:number|null,created_at:number,updated_at:number,
 // The task that brings it up to its base now, its revision then no writer round (refresh on the revision).
 refresh_task?:number|null,
 // Where the checks of its pull request stand (pull-rounds.ts): JSON {head, state, ...}, null before any failed.
 ci?:string|null};
export type Revision={draft:number,n:number,task:number,attempt:number,patch:string,files:string,compacted:number,created_at:number,
 // The commit its patch is against, and whether it only brought the draft up to that commit.
 base_ref?:string|null,refresh?:number};
export const defaultRounds=3;
export const parseCi=(v:string|null|undefined):Record<string,unknown>|null=>{try{return v?JSON.parse(v):null}catch{return null}};
const live="state IN ('open','assigned','waiting')";

// The draft of an issue that is not closed, or null.
export const liveDraft=(db:Database,repo:string,number:number)=>db.query<Draft,[string,number]>("SELECT * FROM draft WHERE lower(repo)=lower(?) AND number=? AND state<>'closed'").get(repo,number)??null;
export const draftById=(db:Database,id:number)=>db.query<Draft,[number]>('SELECT * FROM draft WHERE id=?').get(id)??null;
export const latestRevision=(db:Database,draft:number)=>db.query<Revision,[number]>('SELECT * FROM draft_revision WHERE draft=? ORDER BY n DESC LIMIT 1').get(draft)??null;
export const revisionAt=(db:Database,draft:number,n:number)=>db.query<Revision,[number,number]>('SELECT * FROM draft_revision WHERE draft=? AND n=?').get(draft,n)??null;
// The writer rounds a draft used: its revisions after the first, without those that only brought it up to its base.
export const roundsUsed=(db:Database,draft:number)=>db.query<{n:number},[number]>('SELECT COUNT(*) AS n FROM draft_revision WHERE draft=? AND n>1 AND refresh=0').get(draft)!.n;
// The draft a pull request publishes (its pull_url), not closed, or null.
export const draftOfPull=(db:Database,repo:string,number:number)=>db.query<Draft,[string]>("SELECT * FROM draft WHERE state<>'closed' AND lower(pull_url)=lower(?)")
 .get(`https://github.com/${repo}/pull/${number}`)??null;
// A task that reviews a draft revision: it needs a node that applies the revision first (ready drafts).
export const reviewsDraft=(t:{kind:string,draft?:number|null,draft_rev?:number|null,role:string,parent:number|null})=>
 t.kind==='issue'&&t.draft!=null&&t.draft_rev!=null&&!isWriter(t.role);
// How the draft's side of a conflict is named in the files of a round that brings it up to its base.
export const oursLabel=(revision:number)=>`draft revision ${revision}`;
// The files a patch changes (both sides of a rename or a deletion), for rules' when.paths.
export function patchFiles(patch:string):string[]{
 const out=new Set<string>();
 for(const m of patch.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)){out.add(m[1]!);out.add(m[2]!)}
 return [...out];
}
// Where the draft talks to people: its issue's room (rooms.ts), where its writers and reviewers talk.
export function draftRoom(_db:Database,d:Draft):string|null{
 return itemRoom(d.repo,d.number);
}
const note=(emit:Emit,room:string,text:string,o:{kind?:'note'|'question',mentions?:string[],reply_to?:number,[k:string]:unknown}={})=>
 emit('room.message',room,{from:{kind:'brain',name:'hub'},text,...o,kind:o.kind??'note',mentions:o.mentions??[]},false);
// What the rounds question offers; an answer that says the second grants nothing.
const noMore='No more rounds',tryAgain='Try again',leaveIt='Leave it';
const roundsOptions=[{label:'One more round',detail:'A writer continues the draft once more, with what is asked of it.'},{label:noMore,detail:'The draft stays as it is: publish it, close it, or take it over.'}];

// A writer asked for on a draft's pull request (a give, a rule): the draft continues on its
// issue, so the task opens there and its result is the draft's next revision, which draft_publish pushes
// to the pull request. null when the pull request is no draft's or the role does not write.
export function publishedWriter(db:Database,o:{repo:string,kind:string,number:number,role:string}){
 if(o.kind!=='pr'||!isWriter(o.role))return null;
 const d=draftOfPull(db,o.repo,o.number);
 const last=d&&latestRevision(db,d.id);
 const t=last&&db.query<{title:string,body:string|null,base:string|null,target:string|null,author_id:number|null},[number]>('SELECT title,body,base,target,author_id FROM task WHERE id=?').get(last.task);
 if(!d||!t)return null;
 return {repo:d.repo,kind:'issue' as const,number:d.number,ref:d.base_ref,base:t.base,target:t.target,title:t.title,body:t.body,authorId:t.author_id};
}
// Where a new task on an issue starts (coordinator.open): a writer continues the draft from its
// latest revision (its patch, on the draft's base commit); any other role reviews that revision.
// refresh (pipeline.ts): a newer commit of the base branch with that revision merged into it, where a writer
// starts instead; only for the revision it was made from.
export type Refresh={revision:number,ref:string,patch:string,only:boolean};
export function startFrom(db:Database,o:{repo:string,kind:string,number:number,role:string,refresh?:Refresh}){
 if(o.kind!=='issue')return null;
 const d=liveDraft(db,o.repo,o.number);
 const last=d&&latestRevision(db,d.id);
 if(!d||!last)return null;
 const writer=isWriter(o.role),r=writer&&o.refresh?.revision===last.n?o.refresh:null;
 return {draft:d.id,rev:last.n,ref:r?.ref??d.base_ref,writer,patch:r?.patch??last.patch,refresh:r?.only===true};
}

// A top-level task on an issue finished with a patch (coordinator.done, in the same write): its patch
// becomes the next revision of the issue's draft, or the first of a new draft. Only a result that
// continues the latest revision does: a writer that started from it. Anything else is kept on its task
// and said why (draft.kept): a role that reviews revisions, a writer that started from an older
// revision or before the draft, or no change to the latest revision.
export function revise(emit:Emit,db:Database,now:number,t:{id:number,repo:string,kind:string,number:number,ref:string,base:string|null,target:string|null,
 role:string,parent:number|null,patch:string,attempts:number,draft?:number|null,draft_rev?:number|null}):{draft:number,revision:number}|null{
 if(t.parent!==null||t.kind!=='issue'||!t.patch.trim())return null;
 const subject=`${t.repo}#${t.number}`;
 const kept=(reason:string,draft?:number)=>{emit('draft.kept',String(t.id),{repo:t.repo,number:t.number,...draft?{draft}:{},reason},false);return null};
 let d=liveDraft(db,t.repo,t.number);
 if(d){
  const last=latestRevision(db,d.id);
  if(t.draft!==d.id)return kept(`It did not start from the draft of ${subject}, which another task began meanwhile: the result is kept on this task, not made a revision.`,d.id);
  if(!isWriter(t.role))return kept(`Role ${t.role} reviews draft revisions: its changes are kept on this task, not made a revision. Give a writer (fix) to change the draft.`,d.id);
  if(last&&t.draft_rev!==last.n)return kept(`It started from revision ${t.draft_rev}, and the draft is at revision ${last.n} now: the result is kept on this task, not made a revision.`,d.id);
  if(last&&last.patch===t.patch&&t.ref===d.base_ref)return kept(`It changed nothing past revision ${last.n}.`,d.id);
  // Conflict markers the hub put into the files for this round (merge3.ts), still there: not a result.
  if(t.ref!==d.base_ref&&t.patch.split('\n').some(l=>l==='+'+markerOurs(oursLabel(last?.n??0))||l===`+>>>>>>> ${d!.base}`))return kept('It left merge conflicts unresolved: the result is kept on this task, not made a revision.',d.id);
 }else{
  if(t.draft!=null)return kept(`The draft it started from is closed: the result is kept on this task.`);
  const id=db.query<{id:number},[string,number,string,string|null,number,number]>(`INSERT INTO draft (repo,number,base_ref,base,state,created_at,updated_at)
   VALUES (?,?,?,?,'open',?,?) RETURNING id`).get(t.repo,t.number,t.ref,t.target??t.base,now,now)!.id;
  db.run('UPDATE task SET draft=?,draft_rev=0 WHERE id=?',[id,t.id]);
  d=draftById(db,id)!;
 }
 const n=(latestRevision(db,d.id)?.n??0)+1;
 db.run('INSERT INTO draft_revision (draft,n,task,attempt,patch,files,created_at,base_ref,refresh) VALUES (?,?,?,?,?,?,?,?,?)',[d.id,n,t.id,t.attempts,t.patch,JSON.stringify(patchFiles(t.patch).slice(0,1000)),now,t.ref,d.refresh_task===t.id?1:0]);
 // The draft's base is its current revision's: a round that started on a newer commit moves it there.
 db.run('UPDATE draft SET base_ref=?,refresh_task=CASE WHEN refresh_task=? THEN NULL ELSE refresh_task END,updated_at=? WHERE id=?',[t.ref,t.id,now,d.id]);
 d=draftById(db,d.id)!;
 emit('draft.revised',subject,{repo:t.repo,number:t.number,draft:d.id,revision:n,task:t.id,base_ref:d.base_ref},false);
 // What was said about an older revision is stale now, as results for an older head of a pull request are.
 for(const r of db.query<{id:number,role:string,draft_rev:number},[number,number,number]>(`SELECT id,role,draft_rev FROM task WHERE draft=? AND draft_rev<? AND kind='issue' AND parent IS NULL
  AND state='done' AND stale_at IS NULL AND id<>?`).all(d.id,n,t.id).filter(r=>!isWriter(r.role))){
  db.run('UPDATE task SET stale_at=? WHERE id=?',[now,r.id]);
  emit('task.stale',String(r.id),{repo:t.repo,number:t.number,ref:d.base_ref,draft:d.id,revision:r.draft_rev,now:n},true);
 }
 return {draft:d.id,revision:n};
}

// Why drafts.gate refused an item_give: a duplicate (a live writer, a writer on a draft's pull request),
// no triage yet, or the writer rounds spent. Kept in the audit trail (metrics counts duplicates).
export type GateRefusal='duplicate'|'triage'|'rounds';
// fixed-elsewhere: one per other Kinetic pull request that fixes the issue (fixed-elsewhere.ts), with its task, pull
// request, open or merged, and its stored scope (fix) or none (legacy); the first publication would be refused.
export type DraftBlocker={kind:'held'|'published'|'running'|'verdict-changes'|'verdict-unclear'|'verdict-missing'|'missing-role'|'closed',detail:string}
 |{kind:'fixed-elsewhere',detail:string,task:string,pull_url:string,pull_state:FixingPull['state'],scope:FixingPull['scope']};
export type DraftStatus={repo:string,number:number,draft:number,state:Draft['state'],base_ref:string,base:string|null,pull_url:string|null,published_rev:number|null,
 revision:number,revisions:{n:number,task:string,by:string[],files:string[],created_at:number,compacted?:boolean}[],
 required_roles:string[],verdicts:{role:string,task:string,state:string,verdict:string|null,by:string|null,current:boolean}[],
 running:{role:string,task:string,state:string,revision:number|null}[],blockers:DraftBlocker[],ready:boolean,
 rounds:{budget:number,granted:number,used:number,left:number,question:number|null},
 // Other live work in the project whose paths touch this draft's (quality.ts): the lead merges or orders them.
 overlaps:ReturnType<typeof overlapsWith>,
 // Its pull request's checks (pull-rounds.ts), and the rounds given from GitHub: people's review threads, failed checks.
 ci:Record<string,unknown>|null,
 github_rounds:{round:number,kind:string,task:string,state:string,head:string,revision:number|null,sha:string|null,findings:number}[]};
type Required=(d:Draft,last:Revision)=>Promise<string[]>;

// willPublish: whether the hub publishes this ready draft itself (pipeline.ts, auto-publish), said in draft.ready as autopublish.
export function drafts(store:Store,o:{rounds?:number,leadFirst?:()=>number,access?:Access,required?:Required,contributors?:(task:number)=>{login:string}[],willPublish?:(d:Draft,s:DraftStatus)=>boolean}={}){
 const {db}=store;
 const rounds=o.rounds??defaultRounds;
 const by=(task:number)=>db.query<{login:string|null},[number]>('SELECT login FROM attempt WHERE task=? ORDER BY n DESC LIMIT 1').get(task)?.login??null;
 const used=(d:Draft)=>roundsUsed(db,d.id);
 const githubRounds=(draft:number)=>db.query<{id:number,kind:string,task:number,state:string,head:string,revision:number|null,sha:string|null,findings:string},[number]>(
  'SELECT id,kind,task,state,head,revision,sha,findings FROM draft_round WHERE draft=? ORDER BY id').all(draft)
  .map(r=>({round:r.id,kind:r.kind,task:String(r.task),state:r.state,head:r.head,revision:r.revision,sha:r.sha,findings:(JSON.parse(r.findings).items??[]).length}));
 // Writer rounds: revisions after the first (not those that only brought it up to its base), at most the budget plus what was granted.
 const spent=(d:Draft)=>used(d)>=rounds+d.granted;

 // The draft of an issue: its revisions, the verdicts of the roles the rules require at its current
 // revision, what runs, what blocks its publication, and its rounds. null when the issue has none.
 async function status(repo:string,number:number):Promise<DraftStatus|null>{
  const d=liveDraft(db,repo,number)??db.query<Draft,[string,number]>('SELECT * FROM draft WHERE lower(repo)=lower(?) AND number=? ORDER BY id DESC LIMIT 1').get(repo,number);
  if(!d)return null;
  const last=latestRevision(db,d.id)!;
  const revisions=db.query<Revision,[number]>('SELECT * FROM draft_revision WHERE draft=? ORDER BY n').all(d.id)
   .map(r=>({n:r.n,task:String(r.task),by:(o.contributors?.(r.task)??[]).map(c=>c.login),files:(JSON.parse(r.files) as string[]).slice(0,100),created_at:r.created_at,...r.compacted?{compacted:true}:{}}));
  const tasks=db.query<{id:number,role:string,state:string,verdict:string|null,draft_rev:number|null,stale_at:number|null},[number]>(
   "SELECT id,role,state,verdict,draft_rev,stale_at FROM task WHERE draft=? AND kind='issue' AND parent IS NULL ORDER BY id").all(d.id);
  const required=o.required?await o.required(d,last):[];
  const verdicts:DraftStatus['verdicts']=[];
  const blockers:DraftBlocker[]=[];
  if(d.state==='closed')blockers.push({kind:'closed',detail:'the draft is closed'});
  // A hold on the draft (draft_hold, kept in pr_hold under the issue's number): nothing publishes it until released.
  const h=db.query<{by:string,by_kind:string,why:string},[string,number]>('SELECT by,by_kind,why FROM pr_hold WHERE repo=lower(?) AND number=?').get(d.repo,d.number);
  if(h&&d.state!=='closed')blockers.push({kind:'held',detail:`held by ${h.by} (${h.by_kind}): ${h.why}`});
  if(d.published_rev!==null&&d.published_rev>=last.n)blockers.push({kind:'published',detail:`revision ${last.n} is on ${d.pull_url} already`});
  const running=tasks.filter(t=>['open','assigned','waiting'].includes(t.state)).map(t=>({role:t.role,task:String(t.id),state:t.state==='open'?'queued':t.state==='assigned'?'running':'waiting',revision:t.draft_rev}));
  const writing=running.filter(r=>isWriter(r.role));
  if(writing.length)blockers.push({kind:'running',detail:`${writing.map(w=>`${w.role} (task ${w.task})`).join(', ')} is writing the next revision`});
  const reading=running.filter(r=>!isWriter(r.role)&&r.revision===last.n);
  if(reading.length)blockers.push({kind:'running',detail:`${reading.map(w=>`${w.role} (task ${w.task}) ${w.state}`).join(', ')} at revision ${last.n}`});
  const against:string[]=[],unclear:string[]=[],unread:string[]=[],missing:string[]=[];
  for(const role of [...new Set([...tasks.filter(t=>!isWriter(t.role)).map(t=>t.role),...required])]){
   const mine=tasks.filter(t=>t.role===role);
   const atRev=mine.filter(t=>t.draft_rev===last.n&&t.state==='done'&&t.stale_at===null).at(-1);
   const shown=atRev??mine.filter(t=>t.state==='done').at(-1);
   if(shown)verdicts.push({role,task:String(shown.id),state:shown.state,verdict:shown.verdict,by:by(shown.id),current:!!atRev});
   if(!required.includes(role))continue;
   if(!atRev){if(!reading.some(r=>r.role===role))missing.push(role);continue}
   const name=`${role} (task ${atRev.id})`;
   if(atRev.verdict==='changes')against.push(name);
   else if(atRev.verdict==='comment')unclear.push(name);
   else if(atRev.verdict!=='approve')unread.push(name);
  }
  if(against.length)blockers.push({kind:'verdict-changes',detail:`${against.join(', ')} asked for changes at revision ${last.n}`});
  if(unclear.length)blockers.push({kind:'verdict-unclear',detail:`${unclear.join(', ')} could not tell at revision ${last.n} (VERDICT: comment)`});
  if(unread.length)blockers.push({kind:'verdict-missing',detail:`${unread.join(', ')} finished at revision ${last.n} without a VERDICT line`});
  if(missing.length)blockers.push({kind:'missing-role',detail:`the project's rules want ${missing.join(', ')} at revision ${last.n}, not done yet`});
  // Not published yet: its first publication opens a pull request for the issue, which another fixing it refuses.
  // Neither the latest revision's task nor the one publishing the draft (pull_task) is another.
  if(d.state==='open')for(const p of fixingPulls(db,d.repo,d.number,[Number(last.task),...d.pull_task===null?[]:[d.pull_task]]))
   blockers.push({kind:'fixed-elsewhere',detail:`${describeFixing(p)} already fixes ${d.repo}#${d.number}`,task:String(p.task),pull_url:p.pull_url,pull_state:p.state,scope:p.scope});
  const u=used(d);
  return {repo:d.repo,number:d.number,draft:d.id,state:d.state,base_ref:d.base_ref,base:d.base,pull_url:d.pull_url,published_rev:d.published_rev,
   revision:last.n,revisions,required_roles:required,verdicts,running,blockers,ready:blockers.length===0,
   rounds:{budget:rounds,granted:d.granted,used:u,left:Math.max(0,rounds+d.granted-u),question:d.question},
   overlaps:d.state==='closed'?[]:overlapsWith(db,d.repo,d.number,JSON.parse(last.files) as string[]),
   ci:parseCi(d.ci),github_rounds:githubRounds(d.id)};
 }

 // The rounds a lead may grant a draft by itself, as many as its budget; past them people decide.
 const leadMay=(d:Draft)=>db.query<{n:number},[string,number]>("SELECT COUNT(*) AS n FROM event WHERE type='draft.granted' AND subject=? AND json_extract(data,'$.draft')=? AND json_extract(data,'$.by.scope')='lead'").get(`${d.repo}#${d.number}`,d.id)!.n<rounds;
 const replied=(seq:number)=>!!db.query(`SELECT 1 FROM event q WHERE q.seq=? AND ${repliedSql('q')}`).get(seq);
 // The hub's questions about a draft are over without an answer (about: only those): said as a reply to each, also
 // to what the lead made of it for a person (passes), so they leave every "Needs you".
 function withdraw(d:Draft,why:string,about?:'rounds'|'refresh'){
  store.write(emit=>{
   const now=draftById(db,d.id)!,room=draftRoom(db,now);
   const open=room===null?[]:db.query<{seq:number},[string,number,number]>(`SELECT q.seq FROM event q WHERE q.subject=? AND q.type='room.message' AND json_extract(q.data,'$.kind')='question'
    AND (json_extract(q.data,'$.draft')=? OR q.seq=?) AND NOT ${repliedSql('q')}`).all(room,now.id,now.question??0).map(r=>r.seq)
    .filter(seq=>!about||(seq===now.question?'rounds':'refresh')===about);
   const copies=open.flatMap(seq=>db.query<{seq:number},[string,number]>(`SELECT q.seq FROM event q WHERE q.subject=? AND q.type='room.message' AND json_extract(q.data,'$.passes')=? AND NOT ${repliedSql('q')}`).all(room!,seq).map(r=>r.seq));
   for(const seq of [...open,...copies])note(emit,room!,why,{reply_to:seq});
   if(now.question!==null&&about!=='refresh')db.run('UPDATE draft SET question=NULL,updated_at=? WHERE id=?',[store.now(),now.id]);
  });
 }
 // A round that was to bring the draft up to its base ended without a revision: whether to try again is the lead's
 // to say first, then people's. Until then, and after "Leave it", the hub gives no other from this revision.
 function askRefresh(d:Draft,t:{id:number,state:string},base:string){
  store.write(emit=>{
   const now=draftById(db,d.id)!,room=draftRoom(db,now);
   if(!room)return;
   createRoom(emit,store,room,false,taskOf(room)??undefined);
   note(emit,room,[`@operators and the maintainers of ${now.repo}: the draft for ${now.repo}#${now.number} conflicts with ${base}, and the round to bring it up to date (task ${t.id}) ended without a revision (${t.state==='done'?'its result was not usable: see the task':t.state}).`,'',
    `Answer "${tryAgain}" for another such round (none of the draft's writer rounds), or "${leaveIt}".`].join('\n'),
    {kind:'question',mentions:['operators','maintainers'],options:[{label:tryAgain,detail:'The hub gives another round, from the base branch as it is then.'},{label:leaveIt,detail:'The draft stays in conflict until someone gives a writer, publishes or closes it.'}],
     about:'refresh',draft:now.id,refresh:t.id,...leadFirst(o.leadFirst?.()??0,store.now())});
  });
 }
 // Whether another round may follow one (task t) that failed to bring the draft up to its base: undefined, nobody was asked yet.
 function refreshAgain(t:number):boolean|undefined{
  const q=db.query<{seq:number,subject:string},[number]>("SELECT seq,subject FROM event WHERE type='room.message' AND json_extract(data,'$.refresh')=? AND json_extract(data,'$.about')='refresh'").get(t);
  if(!q)return undefined;
  const a=db.query<{data:string},[string,number,number]>("SELECT data FROM event WHERE subject=? AND type='room.message' AND seq>? AND json_extract(data,'$.reply_to')=? AND json_extract(data,'$.kind')='answer' ORDER BY seq LIMIT 1").get(q.subject,q.seq,q.seq);
  const d=a?JSON.parse(a.data):null;
  return !!d&&!String(d.choice??d.text??'').trim().toLowerCase().startsWith(leaveIt.toLowerCase());
 }
 // Asks for a decision on another writer round, once per spent budget: a question in the draft's room,
 // the lead's first while it may still grant one, else the project's maintainers' and the operators'.
 function ask(d:Draft,why:string){
  return store.write(emit=>{
   const now=draftById(db,d.id)!;
   if(now.question!==null)return now.question;
   const room=draftRoom(db,now);
   if(!room)return null;
   createRoom(emit,store,room,false,taskOf(room)??undefined);
   const last=latestRevision(db,now.id)!;
   const text=[`@operators and the maintainers of ${now.repo}: the draft for ${now.repo}#${now.number} has used its ${rounds+now.granted} writer round${rounds+now.granted===1?'':'s'} `+
    `(revision ${last.n}${now.pull_url?`, published as ${now.pull_url}`:''}), so the hub gives no more writer tasks on it. ${why}`,'',
    `Answer this question (reply to it) to grant one more round, unless the answer is "${noMore}"; or give the item to agents yourself. draft_status shows the draft.`].join('\n');
   const first=leadFirst(leadMay(now)?o.leadFirst?.()??0:0,store.now());
   const e=note(emit,room,text,{kind:'question',mentions:['operators','maintainers'],options:roundsOptions,about:'rounds',draft:now.id,...first});
   db.run('UPDATE draft SET question=?,updated_at=? WHERE id=?',[e.seq,store.now(),now.id]);
   emit('draft.asked',`${now.repo}#${now.number}`,{repo:now.repo,number:now.number,draft:now.id,question:e.seq,room,...'lead_until' in first?{lead:true}:{}},false);
   return e.seq;
  });
 }
 function grant(d:Draft,who:Record<string,unknown>){
  return store.write(emit=>{
   withdraw(d,`No answer is needed any more: ${String(who.login??who.token??'a person')} granted a round.`,'rounds');
   const now=draftById(db,d.id)!;
   db.run('UPDATE draft SET granted=granted+1,question=NULL,updated_at=? WHERE id=?',[store.now(),now.id]);
   emit('draft.granted',`${now.repo}#${now.number}`,{repo:now.repo,number:now.number,draft:now.id,granted:now.granted+1,by:who},false);
   const room=draftRoom(db,now);
   if(room)note(emit,room,`One more writer round for the draft of ${now.repo}#${now.number}, granted by ${String(who.login??who.token??'a person')}${who.scope==='lead'?' (the lead)':''}.`);
  });
 }

 // What an item_give for (item, role) does about the draft, before anything opens: null goes on;
 // already, a read role whose result at the current revision (or head) stands, opens nothing; refuse
 // says why nothing may open. lead: the caller is a lead token (the round budget, already and triage
 // first apply to it); operator: an operator token, whose writer past the budget grants one more round.
 // trivial: the lead says the issue needs no triage before a writer (item_give trivial, with its why).
 function gate(repo:string,number:number,kind:'pr'|'issue',role:string,who:{lead:boolean,operator:boolean,name:string,trivial?:boolean}):
  {already:{task:string,verdict:string|null,revision?:number,head?:string}}|{refuse:string,kind:GateRefusal}|null{
  const writer=isWriter(role);
  if(kind==='pr'){
   const d=draftOfPull(db,repo,number);
   if(d&&writer)return {kind:'duplicate',refuse:`${repo}#${number} publishes the draft of ${d.repo}#${d.number}: give writers on the issue (#${d.number}), where the draft continues, and publish its next revision with draft_publish`};
   if(!who.lead||writer)return null;
   const head=db.query<{head:string|null},[string,number]>("SELECT head FROM item WHERE lower(repo)=lower(?) AND number=? AND kind='pr'").get(repo,number)?.head;
   if(!head)return null;
   const t=db.query<{id:number,verdict:string|null},[string,number,string,string]>(`SELECT id,verdict FROM task WHERE lower(repo)=lower(?) AND number=? AND kind='pr' AND role=?
    AND ref=? AND parent IS NULL AND state='done' AND stale_at IS NULL ORDER BY id DESC LIMIT 1`).get(repo,number,role,head);
   return t?{already:{task:String(t.id),verdict:t.verdict,head}}:null;
  }
  const d=liveDraft(db,repo,number);
  if(writer){
   const other=db.query<{id:number,role:string},[string,number,string]>(`SELECT id,role FROM task WHERE lower(repo)=lower(?) AND number=? AND parent IS NULL AND ${live} AND role<>?`)
    .all(repo,number,role).find(t=>isWriter(t.role));
   if(other)return {kind:'duplicate',refuse:`${repo}#${number} has a live writer, ${other.role} (task ${other.id}): one line of work per item. Give it instructions (task_instruct) instead.`};
   // Triage first (design G): done is agreed before code. A lead's first writer on an issue without a
   // draft needs a finished triage, unless the lead says the issue is trivial. Only where the project
   // has a triage role (hub-wide or its own): without one there is nothing to give first.
   const again=!!db.query(`SELECT 1 FROM task WHERE lower(repo)=lower(?) AND number=? AND role=? AND parent IS NULL AND ${live}`).get(repo,number,role);
   const triages=()=>!!db.query("SELECT 1 FROM role WHERE name='triage' AND (project='' OR lower(project)=lower(?))").get(repo);
   if(who.lead&&kind==='issue'&&!d&&!again&&!who.trivial&&triages()&&!triageOf(db,repo,number)){
    const running=db.query<{id:number},[string,number]>(`SELECT id FROM task WHERE lower(repo)=lower(?) AND number=? AND role='triage' AND parent IS NULL AND ${live}`).get(repo,number);
    return {kind:'triage',refuse:`${repo}#${number} has no triage result yet${running?`: triage (task ${running.id}) is running; give ${role} once it finished`:`: give it to triage first (item_give role triage), which agrees the scope, the paths and the acceptance criteria before code`}. `+
     `If the issue is trivial (a typo, a one-line change everyone agrees on), give ${role} with trivial: true and say why.`};
   }
   if(!d||!spent(d)||again)return null;
   if(who.operator){grant(d,{token:who.name});return null}
   if(!who.lead)return null;
   if(leadMay(d)){grant(d,{token:who.name,scope:'lead'});return null}
   const q=ask(d,`The lead asked for another ${role}.`);
   return {kind:'rounds',refuse:`The draft of ${repo}#${number} has used its writer rounds (${used(d)} after the first revision; the budget is ${rounds+d.granted}). `+
    (q&&replied(q)?`The answer to question ${q} in ${draftRoom(db,d)} was no more rounds; an operator's give, or a maintainer's on the board, still opens one. Publish what is approved (draft_status, draft_publish), or leave it.`:
    `The hub asked the project's maintainers and the operators${q?` (question ${q} in ${draftRoom(db,d)})`:''}; an answer grants one more round. Publish what is approved (draft_status, draft_publish) or wait for them.`)};
  }
  if(!who.lead||!d)return null;
  const last=latestRevision(db,d.id)!;
  const t=db.query<{id:number,verdict:string|null},[number,number,string]>(`SELECT id,verdict FROM task WHERE draft=? AND draft_rev=? AND role=? AND kind='issue' AND parent IS NULL
   AND state='done' AND stale_at IS NULL ORDER BY id DESC LIMIT 1`).get(d.id,last.n,role);
  return t?{already:{task:String(t.id),verdict:t.verdict,revision:last.n}}:null;
 }

 // A person's answer to the question about rounds grants one more, when that person may decide (a
 // maintainer of the project or an operator, as for approvals). An issue closed, or the pull request
 // that published the draft closed or merged, closes the draft. The draft's pull request opened (its
 // task's publication, also on a retry) publishes the draft.
 // draft.ready: once per revision, the moment nothing blocks its publication any more (a review at
 // the current revision finished, or a newer revision whose required roles are none). The lead hears
 // it on the bus topic items instead of asking draft_status again and again.
 const announced=(d:number,rev:number)=>!!db.query("SELECT 1 FROM event WHERE type='draft.ready' AND json_extract(data,'$.draft')=? AND json_extract(data,'$.revision')=?").get(d,rev);
 function checkReady(d:Draft){
  void status(d.repo,d.number).then(s=>{
   if(!s||!s.ready||announced(d.id,s.revision))return;
   store.write(emit=>{
    if(announced(d.id,s.revision))return;
    emit('draft.ready',`${d.repo}#${d.number}`,{repo:d.repo,number:d.number,draft:d.id,revision:s.revision,verdicts:s.verdicts,...d.pull_url?{pull_url:d.pull_url}:{},autopublish:o.willPublish?.(d,s)===true},false);
   });
  }).catch(()=>{});
 }
 store.listen(e=>{
  if(e.type==='draft.released'){
   const d=typeof e.data?.repo==='string'?liveDraft(db,e.data.repo,Number(e.data.number)):null;
   if(d)checkReady(d);
   return;
  }
  if(e.type==='task.done'||e.type==='draft.revised'||e.type==='task.scope_corrected'){
   const id=e.type==='draft.revised'?Number(e.data?.draft):e.type==='task.scope_corrected'?liveDraft(db,String(e.data?.repo),Number(e.data?.number))?.id
    :db.query<{draft:number|null},[number]>('SELECT draft FROM task WHERE id=?').get(Number(e.subject))?.draft;
   const d=typeof id==='number'&&Number.isSafeInteger(id)?draftById(db,id):null;
   if(d&&d.state!=='closed')checkReady(d);
   return;
  }
  if(e.type==='room.message'&&typeof e.data?.reply_to==='number'&&['answer','message'].includes(e.data.kind??'message')){
   const d=db.query<Draft,[number]>("SELECT * FROM draft WHERE question=? AND state<>'closed'").get(e.data.reply_to);
   if(!d||String(e.data.choice??e.data.text??'').trim().toLowerCase().startsWith(noMore.toLowerCase()))return;
   if(isLeadKind(e.data.from?.kind)&&e.data.from.scope){
    if(e.data.from.scope!=='lead'||leadMay(d))grant(d,{token:String(e.data.from.name??''),scope:String(e.data.from.scope)});
    return;
   }
   if(e.data.from?.kind!=='person')return;
   const who={kind:'person' as const,login:String(e.data.from.login??''),account:typeof e.data.from.account==='number'?e.data.from.account:null};
   if(o.access&&!o.access.maintains(who,d.repo))return;
   grant(d,{login:who.login});
  }
  else if(e.type==='item.closed'){
   const repo=e.data?.repo,number=e.data?.number;
   if(typeof repo!=='string'||!Number.isSafeInteger(number))return;
   const d=e.data.kind==='pr'?draftOfPull(db,repo,number):liveDraft(db,repo,number);
   if(!d)return;
   withdraw(d,`No answer is needed any more: ${e.data.kind==='pr'?`the draft's pull request is ${e.data.merged?'merged':'closed'}`:'the issue is closed'}.`);
   store.write(emit=>{
    db.run("UPDATE draft SET state='closed',updated_at=? WHERE id=?",[store.now(),d.id]);
    emit('draft.closed',`${d.repo}#${d.number}`,{repo:d.repo,number:d.number,draft:d.id,why:e.data.kind==='pr'?(e.data.merged?'merged':'pull request closed'):'issue closed'},false);
   });
  }
 });

 return {
  status,gate,ask,grant,withdraw,askRefresh,refreshAgain,spent,rounds,
  live:(repo:string,number:number)=>liveDraft(db,repo,number),
  ofPull:(repo:string,number:number)=>draftOfPull(db,repo,number),
  // The draft whose first publication is this task's pull request (draft_publish chose it).
  publishing:(t:{id:number})=>db.query<Draft,[number]>("SELECT * FROM draft WHERE pull_task=? AND state<>'closed'").get(t.id)??null,
  // What became of a finished issue task's patch, for its report.
  noteFor(t:{id:number,attempts:number,repo:string,number:number}):string{
   const r=db.query<Revision&{state:string,pull_url:string|null},[number,number]>('SELECT r.*,d.state,d.pull_url FROM draft_revision r JOIN draft d ON d.id=r.draft WHERE r.task=? AND r.attempt=?').get(t.id,t.attempts);
   if(r)return `**Draft revision ${r.n}** of ${t.repo}#${t.number}. It stays inside Kinetic: reviews run on it here, and the lead publishes it `+
    (r.state==='published'&&r.pull_url?`to ${r.pull_url} as one commit (draft_publish) once the roles the project requires approved it.`:'as a pull request (draft_publish) once the roles the project requires approved it.');
   const k=db.query<{data:string},[string]>("SELECT data FROM event WHERE subject=? AND type='draft.kept' ORDER BY seq DESC LIMIT 1").get(String(t.id));
   return k?`**Not a draft revision:** ${JSON.parse(k.data).reason}`:'**Not published:** an issue\'s result goes to GitHub only as a draft the lead publishes (draft_publish).';
  },
 };
}
export type Drafts=ReturnType<typeof drafts>;
