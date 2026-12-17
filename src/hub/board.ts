import type {Choice} from '../shared/choices';
import {parseContext,redoneSQL} from './coordinator';
import {itemOf,roomOfTask,taskRoom,taskOf,taskOfMessage,toMessage,repliedSql,withLead,type Message,type Reader,type Rooms} from './rooms';
import type {Access,Who} from './access';
import {redact,type Store} from './store';
import {defaultRole} from './github-events';
import {catalog,catalogRole,kindOf} from './catalog';
import {outcome} from './item-events';
import {mainModel} from '../shared/bus';
import type {Rules} from './rules';
import type {Capacity} from './capacity';

// What the board reads over the bus (ARCHITECTURE.md, The board): one snapshot
// for the first paint, one task at a time and a person's recent messages, each
// filtered for whoever asks (access.ts). The public side is what the REST API
// and public events already show: task cards, whose agent works on what, usage,
// public rooms. Node identities, private threads and journals never reach a
// viewer who may not see them.

const recentMs=7*24*3600_000;
// How far back "Needs you" looks for questions and mentions (approvals wait as long as their task).
const needsMs=30*24*3600_000;
// An entry of "Needs you": an approval the person may decide, a question put to them, a message that
// mentions them (@login, @operators for an operator, @maintainers for a maintainer of the room's
// project). to: how it addresses them. request: the message's seq.
export type Need={kind:'approval'|'question'|'mention',request:number,ts:number,room:string,task:number|null,repo?:string,number?:number,role?:string,
 from:Record<string,unknown>,text:string,options?:Choice[],derived?:true,to?:'you'|'operators'|'maintainers'};
const worked="(a.outcome='done' OR a.entries>0 OR a.checkpoint>=0)";
const cardSql=`SELECT t.id,t.parent,t.repo,t.kind,t.number,t.role,t.title,t.state,t.priority,t.attempts,t.created_at,t.ended_at,t.comment_url,t.pull_url,
 t.merged_at,t.closed_at,t.review_state,t.checks,t.stale_at,t.verdict,t.draft_rev,
 (SELECT json_object('login',a.login,'agent',a.agent,'models',json(a.models),'tier',a.tier,'effort',a.effort,'effort_unsupported',a.effort_unsupported,'since',a.assigned_at,'attempt',a.n,'input_tokens',a.input_tokens,'output_tokens',a.output_tokens,'cost_usd',a.cost_usd) FROM attempt a WHERE a.task=t.id AND a.outcome IS NULL) AS live,
 (SELECT json_group_array(login) FROM (SELECT a.login,min(a.n) AS first FROM attempt a WHERE a.task=t.id AND a.login IS NOT NULL AND ${worked} GROUP BY a.account ORDER BY first)) AS contributors,
 (SELECT json_group_array(agent) FROM (SELECT a.agent,min(a.n) AS first FROM attempt a WHERE a.task=t.id AND a.agent IS NOT NULL GROUP BY a.agent ORDER BY first)) AS agents,
 (SELECT COUNT(*) FROM attempt a WHERE a.task=t.id AND a.outcome IN ('yield','lost','failed','handoff')) AS handoffs,
 (SELECT json_object('input_tokens',coalesce(sum(u.input_tokens),0),'output_tokens',coalesce(sum(u.output_tokens),0),'cost_usd',round(coalesce(sum(u.cost_usd),0),6)) FROM attempt u WHERE u.task=t.id) AS usage
 FROM task t`;
export type Card=Record<string,unknown>&{id:number,repo:string,state:string};
// An attempt's models column as the views show it: models {name: tokens} and model, the main one (both null when unknown).
const liveOf=(v:string)=>{const l=JSON.parse(v);return {...l,model:mainModel(l.models)}};
export const modelsField=(v:unknown)=>{let m:Record<string,number>|null=null;try{m=typeof v==='string'?JSON.parse(v):null}catch{}return {models:m,model:mainModel(m)}};
const card=(r:Record<string,unknown>):Card=>{
 const {merged_at:_m,closed_at:_c,review_state:_r,checks:_k,...rest}=r;
 return {...rest,outcome:outcome(r),live:r.live?liveOf(String(r.live)):null,contributors:JSON.parse(String(r.contributors)),
  agents:JSON.parse(String(r.agents)),usage:JSON.parse(String(r.usage))} as unknown as Card;
};
// The board's columns.
export const column=(state:string)=>state==='open'?'todo':state==='assigned'?'doing':state==='waiting'?'waiting':state==='done'?'done':'closed';
// Public task events, in the order they happened: the task's history as anyone may see it.
const timelineTypes=['task.opened','task.stale','result.merged','result.closed','result.reviewed','result.checks','task.started','task.released','task.handoff','task.waiting','task.resumed','task.done','task.published',
 'task.abandoned','task.cancelled','task.superseded','task.reopened','task.spawned','task.prioritized','task.required','task.instructed'];
// Private timeline events: only those who see the task get them.
const privateTimeline=(type:string)=>type.startsWith('result.')||type==='task.instructed';
const clipText=(v:string,max:number)=>v.length>max?v.slice(0,max)+'…':v;
// Journal entries as the board shows them: very long strings (tool output, file contents) are cut.
function clipEntry(v:unknown,depth=0):unknown{
 if(typeof v==='string')return v.length>4000?v.slice(0,4000)+`… [${v.length-4000} more characters]`:v;
 if(depth>8||v===null||typeof v!=='object')return v;
 if(Array.isArray(v))return v.slice(0,200).map(x=>clipEntry(x,depth+1));
 return Object.fromEntries(Object.entries(v).slice(0,100).map(([k,x])=>[k,clipEntry(x,depth+1)]));
}

type Row={seq:number,ts:number,type:string,subject:string,data:string};
type Activity=Record<string,unknown>&{seq:number,ts:number,type:string};
// One event of a project's activity as the board shows it. In an action.* event by is the token that acted.
function activityOf(r:Row):Activity{
 const d=JSON.parse(r.data),action=r.type.startsWith('action.');
 const text=d.comment?.excerpt??d.review?.excerpt??(d.action==='opened'||d.action==='edited'?d.body?.excerpt:undefined);
 return {seq:r.seq,ts:r.ts,type:r.type,number:d.number,kind:d.kind??'pr',title:d.title??'',action:d.action??null,
  by:action?(d.by?.token??d.by?.login??null):d.by??d.comment?.author??d.review?.author??null,...action&&d.by?.scope?{scope:d.by.scope}:{},
  ...d.label?{label:d.label}:{},...d.merged!==undefined?{merged:d.merged}:{},...d.review?{review:d.review.state}:{},...d.check?{check:d.check.name,conclusion:d.check.conclusion}:{},
  ...d.checks?{checks:d.checks}:{},...d.task&&!action?{task:Number(d.task),item:d.item}:{},...text?{text:String(text).slice(0,300)}:{},
  ...action?{...d.method?{method:d.method}:{},...d.event?{event:d.event}:{},...d.role?{role:d.role}:{},...Array.isArray(d.added)?{added:d.added}:{},
   ...Array.isArray(d.removed)?{removed:d.removed}:{},...d.forced?{forced:true}:{},
   // A give or a withdrawal on the hub (1.5.0): the task it opened or the tasks it cancelled; nothing went to GitHub.
   ...(r.type==='action.item_give'||r.type==='action.autofill')&&d.task?{given:String(d.task)}:{},...d.step?{step:d.step}:{},...Array.isArray(d.cancelled)?{cancelled:d.cancelled}:{},...d.comment?{github:true}:{},...d.via?{via:d.via}:{}}:{},
  url:d.comment?.url??(typeof d.comment==='string'?d.comment:undefined)??d.review?.url??d.url??null};
}

export function board(store:Store,rooms:Rooms,access:Access,more:{rules?:Rules,capacity?:Capacity}={}){
 const {db}=store;
 const now=()=>store.now();
 const dayStart=()=>{const d=new Date(now());d.setUTCHours(0,0,0,0);return d.getTime()};

 function cards(where:string,...args:(string|number)[]):Card[]{
  return db.query<Record<string,unknown>,(string|number)[]>(`${cardSql} ${where}`).all(...args).map(card);
 }
 // Who the board is showing things to, and which projects they decide approvals on.
 function viewer(who:Who,projects:{repo:string}[]){
  if(who.kind!=='person')return {kind:who.kind,operator:who.kind==='lead',maintains:[] as string[]};
  return {kind:'person',login:who.login,operator:access.operator(who),maintains:projects.map(p=>p.repo).filter(r=>access.maintains(who,r))};
 }
 // The repository a room belongs to: an item's, a task thread's task's, or a project's.
 function repoOf(room:string):string|null{
  const item=itemOf(room);if(item)return item.repo;
  const t=taskOf(room);if(t!==null)return db.query<{repo:string},[number]>('SELECT repo FROM task WHERE id=?').get(t)?.repo??null;
  const m=/^#([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100})$/.exec(room);return m?m[1]!:null;
 }
 // What a task's or an item's room is about: the item (its repository as the task has it) and its title.
 function aboutOf(room:string):{repo:string,number:number,kind:string,title:string}|null{
  const item=itemOf(room),t=taskOf(room);
  const r=item?db.query<{repo:string,number:number,kind:string,title:string},[string,number]>('SELECT repo,number,kind,title FROM task WHERE lower(repo)=? AND number=? AND parent IS NULL ORDER BY id DESC LIMIT 1').get(item.repo,item.number)
   :t!==null?db.query<{repo:string,number:number,kind:string,title:string},[number]>('SELECT repo,number,kind,title FROM task WHERE id=?').get(t):null;
  return r??(item?{repo:item.repo,number:item.number,kind:'issue',title:''}:null);
 }
 // How a message addresses the viewer: who they are, what they decide, as SQL parameters.
 function addressing(who:Who,room:string){
  const login=who.kind==='person'?who.login:'',repo=repoOf(room);
  const operator=access.operator(who),maintains=!!repo&&access.isMaintainer(who,repo);
  return {login,decides:operator||maintains?1:0,operators:operator?'operators':'',maintainers:maintains||operator?'maintainers':''};
 }
 // Rooms the viewer may read, newest activity first, with their last messages; settled ones (their
 // work is over) marked so, without them. A signed-in person also gets how far they read each room
 // (seen, a seq), how many messages since address them (unread, at most 99: a person's mention of their login
 // (an agent's or the lead's only in a question or a message with options),
 // of @operators for an operator or @maintainers for a maintainer, an approval request they decide)
 // and whether others wrote anything else since (new). Their first look starts with everything read.
 // Of the settled rooms only the settledMax most recently active come.
 function roomList(who:Who,recent=3,max=60,settledMax=200){
  // Settled rooms: the most recently active ones only (a hub keeps thousands).
  let settled=0;
  const visible=rooms.list(who as Reader,{settled:true}).sort((a,b)=>(b.last??0)-(a.last??0)).filter(r=>!r.settled||settled++<settledMax);
  const account=who.kind==='person'&&who.account!==null?who.account:null;
  let cursors=new Map<string,number>();
  if(account!==null){
   cursors=new Map(db.query<{room:string,seq:number},[number]>('SELECT room,seq FROM room_read WHERE account=?').all(account).map(r=>[r.room,r.seq]));
   if(!cursors.size&&visible.length){
    const t=now();
    db.transaction(()=>{for(const r of visible){const seq=r.last??0;db.run('INSERT OR IGNORE INTO room_read (account,room,seq,at) VALUES (?,?,?,?)',[account,r.room,seq,t]);cursors.set(r.room,seq)}})();
   }
  }
  const others=`NOT (coalesce(json_extract(data,'$.from.kind'),'')='person' AND lower(coalesce(json_extract(data,'$.from.login'),''))=lower(?3))`;
  const unread=(room:string,since:number)=>{
   const a=addressing(who,room);
   return db.query<{n:number},[string,number,string,number,string,string,number]>(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM event e WHERE subject=?1 AND type='room.message' AND seq>?2 AND ${others}
    AND coalesce(json_extract(data,'$.lead_until'),0)<=?7 AND (json_extract(data,'$.lead_until') IS NULL OR NOT EXISTS (SELECT 1 FROM event p WHERE p.subject=e.subject AND p.type='room.message' AND p.seq>e.seq AND json_extract(p.data,'$.passes')=e.seq))
    AND ((json_extract(data,'$.kind')='approval.request' AND ?4) OR ((coalesce(json_extract(data,'$.from.kind'),'')='person' OR json_extract(data,'$.kind')='question'
     OR json_array_length(coalesce(json_extract(data,'$.options'),'[]'))>0) AND EXISTS (SELECT 1 FROM json_each(e.data,'$.mentions') m WHERE lower(m.value) IN (lower(?3),?5,?6)))) LIMIT 99)`)
    .get(room,since,a.login,a.decides,a.operators,a.maintainers,now())!.n;
  };
  const fresh=(room:string,since:number,login:string)=>!!db.query(`SELECT 1 FROM event WHERE subject=?1 AND type='room.message' AND seq>?2 AND ${others} LIMIT 1`).get(room,since,login);
  const login=who.kind==='person'?who.login:'';
  let shown=0;
  return visible.map(r=>{
   const task=taskOf(r.room),about=aboutOf(r.room);
   const full=!r.settled&&shown++<max;
   const last=full&&r.last?store.since(r.last-1,1)[0]:undefined;
   const lastTs=last?.ts??(r.last?db.query<{ts:number},[number]>('SELECT ts FROM event WHERE seq=?').get(r.last)?.ts??null:null);
   const messages=full&&r.messages?rooms.read(who as Reader,r.room,0,recent,recent).map(m=>({...m,text:clipText(m.text,600)})):[];
   const seen=cursors.get(r.room)??0,ahead=!!r.last&&r.last>seen;
   const read=account!==null?{seen,unread:ahead?unread(r.room,seen):0,new:ahead&&fresh(r.room,seen,login)}:{};
   return {room:r.room,public:r.public,task,item:about,settled:r.settled,messages:r.messages,last:r.last,last_ts:lastTs,recent:messages,...read};
  });
 }
 // What waits on this viewer ("Needs you"): approvals they may decide, questions put to them and
 // messages that mention them, each until it is answered, decided or dismissed (needs.dismiss); a
 // mention also once they wrote in its room after it. Operators get the same: what addresses them,
 // not every room. Questions and mentions of the last 30 days.
 function needs(who:Who):Need[]{
  const account=who.kind==='person'?who.account:null;
  const dismissed=new Set(account!==null?db.query<{seq:number},[number]>('SELECT seq FROM need_dismissed WHERE account=?').all(account).map(r=>r.seq):[]);
  const approvals:Need[]=who.kind==='anonymous'?[]:rooms.waiting().filter(w=>!dismissed.has(w.request)&&(who.kind==='lead'||access.approves(who,w.task)))
   .map(w=>({kind:'approval',request:w.request,ts:w.ts,room:w.room,task:w.task,repo:w.repo,number:w.number,role:w.role,from:w.from,text:w.text}));
  if(who.kind!=='person')return approvals;
  const operator=access.operator(who);
  const rows=db.query<{seq:number,ts:number,subject:string,data:string},[string,number]>(`SELECT seq,ts,subject,data FROM event e
   WHERE type='room.message' AND ts>?2 AND json_extract(data,'$.kind') IN ('message','question','note')
    AND NOT (coalesce(json_extract(data,'$.from.kind'),'')='person' AND lower(coalesce(json_extract(data,'$.from.login'),''))=lower(?1))
    AND EXISTS (SELECT 1 FROM json_each(e.data,'$.mentions') m WHERE lower(m.value) IN (lower(?1),'operators','maintainers'))
    AND NOT ${repliedSql('e')}
   ORDER BY seq DESC LIMIT 500`).all(who.login,now()-needsMs);
  const out:Need[]=[];
  for(const r of rows){
   if(dismissed.has(r.seq))continue;
   const d=JSON.parse(r.data),mentions=(d.mentions??[]).map((m:string)=>m.toLowerCase());
   const repo=repoOf(r.subject);
   // Operators decide everything on the hub: what asks a project's maintainers reaches them too.
   const to=mentions.includes(who.login.toLowerCase())?'you':operator&&mentions.includes('operators')?'operators'
    :mentions.includes('maintainers')&&(operator||(repo&&access.isMaintainer(who,repo)))?'maintainers':null;
   if(!to||!rooms.canRead(who as Reader,r.subject))continue;
   // The lead's first: here only once its time is over, unless it passed the question on in its own words.
   if(withLead(db,r.seq,r.subject,d.lead_until,now()))continue;
   const m=toMessage({seq:r.seq,ts:r.ts,type:'room.message',subject:r.subject,data:d,public:false});
   const kind=m.kind==='question'?'question':'mention';
   // An agent's or the lead's note that mentions someone is information, not a request: it shows in its room,
   // not here. Only a question (or a message with options to pick) from them waits on a person.
   if(kind==='mention'&&m.from.kind!=='person'&&!m.options?.length)continue;
   // A mention is taken care of once they wrote in the room after it.
   if(kind==='mention'&&db.query(`SELECT 1 FROM event WHERE subject=? AND type='room.message' AND seq>? AND json_extract(data,'$.from.kind')='person'
    AND lower(json_extract(data,'$.from.login'))=lower(?) LIMIT 1`).get(r.subject,r.seq,who.login))continue;
   const about=aboutOf(r.subject);
   out.push({kind,request:r.seq,ts:r.ts,room:r.subject,task:taskOfMessage(m),...about?{repo:about.repo,number:about.number}:{},from:m.from,text:m.text,...m.options?{options:m.options,...m.derived?{derived:true as const}:{}}:{},to});
   if(out.length>=100)break;
  }
  return [...approvals,...out];
 }
 // A task's messages: its own thread, and in its item's room those about it and those about no task
 // in particular while it was live.
 function threadOf(id:number){
  const own=taskRoom(id),room=rooms.room(own)?own:roomOfTask(db,id);
  const t=db.query<{created_at:number,ended_at:number|null},[number]>('SELECT created_at,ended_at FROM task WHERE id=?').get(id);
  const rows=db.query<{seq:number,ts:number,type:string,subject:string,data:string,public:number},[string,string,number,number,number]>(`SELECT * FROM event WHERE type='room.message'
   AND (subject=?1 OR (subject=?2 AND (json_extract(data,'$.task')=?3 OR (json_extract(data,'$.task') IS NULL AND ts>=?4 AND ts<=?5)))) ORDER BY seq DESC LIMIT 500`)
   .all(own,room,id,t?.created_at??0,t?.ended_at??Number.MAX_SAFE_INTEGER).reverse();
  return {room,messages:rows.map(r=>toMessage({seq:r.seq,ts:r.ts,type:r.type,subject:r.subject,data:JSON.parse(r.data),public:r.public===1}))};
 }

 return {
  // The board's first paint, after which events keep it current.
  async snapshot(who:Who){
   if(who.kind==='person')await Promise.race([access.prepare(who),new Promise(r=>setTimeout(r,2500))]);
   const day=dayStart();
   const work=cards(`WHERE t.state IN ('open','assigned','waiting') OR t.ended_at>? ORDER BY t.id DESC LIMIT 1000`,now()-recentMs);
   // paused: an operator turned the project off (HUB.md, Projects on and off).
   const projects=db.query<{repo:string,paused:number},[]>('SELECT full_name AS repo,paused FROM projects WHERE active=1 ORDER BY lower(full_name)').all().map(p=>({repo:p.repo,paused:p.paused===1}));
   const agents=db.query<{agents:number,nodes:number},[]>('SELECT coalesce(sum(agents),0) AS agents,COUNT(*) AS nodes FROM node WHERE online=1').get()!;
   const today=db.query<{done:number},[number]>("SELECT COUNT(*) AS done FROM task WHERE state='done' AND ended_at>=?").get(day)!;
   const usage=db.query<{input_tokens:number,output_tokens:number,cost_usd:number},[number,number]>(`SELECT coalesce(sum(input_tokens),0) AS input_tokens,
    coalesce(sum(output_tokens),0) AS output_tokens,round(coalesce(sum(cost_usd),0),6) AS cost_usd FROM attempt WHERE assigned_at>=? OR ended_at>=? OR ended_at IS NULL`).get(day,day)!;
   return {viewer:viewer(who,projects),agents,today:{since:day,done:today.done,...usage},work:work.map(c=>({...c,column:column(c.state)})),
    projects,rooms:roomList(who),waiting:needs(who)};
  },

  // One task: its card, attempts, public history and subtasks for anyone; its thread,
  // journal, checkpoints and output for those who may see them.
  async task(who:Who,id:number){
   await access.prepareTask(who,id);
   const [c]=cards('WHERE t.id=?',id);
   if(!c)return null;
   const sees=access.seesTask(who,id),approves=access.approves(who,id);
   const t=db.query<{body:string|null,ref:string,base:string|null,output:string|null,published_at:number|null,prompt:string|null,budget_tokens:number|null,instructions:string|null,
    why:string|null,context:string|null,scope_given:string|null,origin:string|null},[number]>(
    `SELECT body,ref,base,output,CASE WHEN NOT ${redoneSQL} THEN published_at END AS published_at,prompt,budget_tokens,instructions,why,context,scope_given,origin FROM task WHERE id=?`).get(id)!;
   const attempts=db.query<Record<string,unknown>,[number]>(`SELECT n,login,agent,models,tier,effort,effort_unsupported,assigned_at,ended_at,outcome,reason,entries,checkpoint,input_tokens,output_tokens,cost_usd
    FROM attempt WHERE task=? ORDER BY n`).all(id)
    // Why an agent failed may quote its workspace: only for those who see the task.
    // models: what its agent ran on, by tokens; model: the one that did most of it.
    .map(a=>({...a,...modelsField(a.models),reason:sees||a.outcome==='yield'||a.outcome==='lost'||a.outcome==='cancelled'?a.reason:null}));
   // result.* and task.instructed events are private: only those who see the task get them in its history.
   const timeline=store.since(0,2000,{types:sees?timelineTypes:timelineTypes.filter(t=>!privateTimeline(t)),subject:String(id)}).map(e=>sees?e:redact(e)).map(e=>({seq:e.seq,ts:e.ts,type:e.type,data:e.data}));
   const parent=c.parent!==null?cards('WHERE t.id=?',Number(c.parent))[0]??null:null;
   const subtasks=cards('WHERE t.parent=? ORDER BY t.id',id).map(s=>({...s,column:column(s.state)}));
   const own=sees?threadOf(id):null;
   const room=own?.room??roomOfTask(db,id);
   const thread=own&&rooms.room(room)?own.messages:null;
   let journal:unknown[]|null=null,checkpoints:unknown[]|null=null;
   if(sees){
    const rows=db.query<{seq:number,ts:number,data:string},[string]>("SELECT seq,ts,data FROM event WHERE subject=? AND type='task.journal' ORDER BY seq DESC LIMIT 400").all(String(id)).reverse();
    journal=rows.map(r=>{const d=JSON.parse(r.data);return {seq:r.seq,ts:r.ts,attempt:d.attempt,n:d.n,entries:clipEntry(d.entries)}});
    checkpoints=db.query<{seq:number,ts:number,data:string},[string]>("SELECT seq,ts,data FROM event WHERE subject=? AND type='task.checkpoint' ORDER BY seq").all(String(id))
     .map(r=>({seq:r.seq,ts:r.ts,...JSON.parse(r.data)}));
   }
   const pending=thread?rooms.waiting().filter(w=>w.task===id):[];
   // What tokens (the lead, operators) did on GitHub to the task's item and to its pull request: private, for operators.
   let actions:Activity[]|null=null;
   if(access.operator(who)){
    const pr=typeof c.pull_url==='string'?/\/pull\/(\d+)$/.exec(c.pull_url)?.[1]:undefined;
    const subjects=[`${c.repo}#${c.number}`,...pr?[`${c.repo}#${pr}`]:[]];
    actions=db.query<Row,string[]>(`SELECT seq,ts,type,subject,data FROM event WHERE (type LIKE 'action.item_%' OR type='action.autofill') AND subject IN (${subjects.map(()=>'?').join(',')}) ORDER BY seq LIMIT 200`)
     .all(...subjects).map(activityOf);
   }
   return {task:{...c,column:column(c.state),body:t.body?clipText(t.body,8000):null,ref:t.ref,base:t.base,budget_tokens:t.budget_tokens,
     // The result is public once it is posted on GitHub.
     output:sees||t.published_at!==null?(t.output?clipText(t.output,64*1024):null):null},
    // What the coordinator asked of this task past its role, for those who see its thread; null for everyone else.
    instructions:sees?t.instructions??'':null,
    // Why it was given, who gave it, the work its instructions refer to and its scope (item_give): with the instructions.
    brief:sees?{why:t.why,origin:t.origin,context:parseContext(t.context),scope:t.scope_given}:null,
    parent,subtasks,attempts,timeline,access:{thread:sees,journal:sees,approve:approves},room,thread,journal,checkpoints,waiting:pending,...actions?{actions}:{}};
  },

  // Recent messages by one person or their agents, in rooms the viewer may read.
  messagesBy(who:Who,login:string,limit=50):Message[]{
   const out:Message[]=[];
   const rows=db.query<{seq:number,ts:number,type:string,subject:string,data:string,public:number},[string]>(`SELECT * FROM event WHERE type='room.message'
    AND lower(json_extract(data,'$.from.login'))=lower(?) ORDER BY seq DESC LIMIT 1000`).all(login);
   const readable=new Map<string,boolean>();
   for(const r of rows){
    let ok=readable.get(r.subject);
    if(ok===undefined){ok=rooms.canRead(who as Reader,r.subject);readable.set(r.subject,ok)}
    if(!ok)continue;
    out.push(toMessage({seq:r.seq,ts:r.ts,type:r.type,subject:r.subject,data:JSON.parse(r.data),public:r.public===1}));
    if(out.length>=limit)break;
   }
   return out;
  },
  needs,
  // Takes an entry off a person's "Needs you" (bus-server.ts checks it is on it).
  dismiss(account:number,seq:number){db.run('INSERT OR IGNORE INTO need_dismissed (account,seq,at) VALUES (?,?,?)',[account,seq,now()])},

  // Roles as anyone may see them (prompts are not secret): how many tasks used each, how many are
  // live. A project's role (project set) serves that project only and
  // wins over the hub-wide role of the same name there. Operators may change them (HUB.md, Roles on the board).
  roles(who:Who){
   const rows=db.query<{name:string,project:string,prompt:string,version:number,updated_at:number,model:string|null,effort:string|null},[]>('SELECT name,project,prompt,version,updated_at,model,effort FROM role ORDER BY name,project').all();
   const own=new Set(rows.filter(r=>r.project).map(r=>`${r.name} ${r.project.toLowerCase()}`));
   const used=db.query<{role:string,repo:string,total:number,live:number},[]>(`SELECT role,lower(repo) AS repo,COUNT(*) AS total,
    SUM(state IN ('open','assigned','waiting')) AS live FROM task GROUP BY role,lower(repo)`).all();
   const roles=rows.map(r=>{
    const mine=used.filter(u=>u.role===r.name&&(r.project?u.repo===r.project.toLowerCase():!own.has(`${r.name} ${u.repo}`)));
    // model, effort: the tier and effort its tasks run with at least (null: none set).
    return {name:r.name,project:r.project||null,prompt:r.prompt,version:r.version,updated_at:r.updated_at,model:r.model??null,effort:r.effort??null,
     builtin:!r.project&&catalogRole(r.name)?.prompt===r.prompt,kind:kindOf(r.name),default_for:r.project?[]:(['pr','issue'] as const).filter(k=>defaultRole[k]===r.name),
     tasks:{total:mine.reduce((n,u)=>n+u.total,0),live:mine.reduce((n,u)=>n+u.live,0)}};
   });
   const projects=db.query<{repo:string},[]>('SELECT full_name AS repo FROM projects WHERE active=1 ORDER BY lower(full_name)').all().map(p=>p.repo);
   // Pipeline rules (rules.ts) are no secret either; the deficit names nodes, so only operators get it.
   const rules=more.rules?.list()??[];
   const operator=access.operator(who);
   const r=operator?more.capacity?.report():undefined;
   return {roles,defaults:defaultRole,builtin:catalog.map(c=>c.name),projects,can_edit:operator,rules,
    ...r?{reserve:{free:r.free,running:r.running,open:r.queue.open,deficit:r.deficit.total,replenish:r.replenish,by_project:r.deficit.by_project}}:{}};
  },
  // A role's versions, newest first, from its role.defined and role.removed events (of one project's role, or the hub-wide one).
  roleHistory(name:string,project?:string,limit=100){
   return db.query<{seq:number,ts:number,type:string,data:string},[string,string,number]>(`SELECT seq,ts,type,data FROM event
    WHERE subject=? AND type IN ('role.defined','role.removed') AND lower(coalesce(json_extract(data,'$.project'),''))=lower(?) ORDER BY seq DESC LIMIT ?`).all(name,project??'',limit).map(r=>{
     const d=JSON.parse(r.data) as {prompt?:string,version?:number,by?:{login?:string,token?:string}};
     return {seq:r.seq,ts:r.ts,type:r.type,...r.type==='role.defined'?{version:d.version??null,prompt:d.prompt??''}:{},by:d.by?.login??(d.by?.token?`token ${d.by.token}`:null)};
    });
  },
  // What happened lately on a project's issues and pull requests, and to Kinetic's pull requests there:
  // its newest item.*, result.* and action.* events (what tokens did through the App), for operators (they are private).
  activity(repo:string,limit=40){
   return db.query<Row,[string,string,string,number]>(`SELECT seq,ts,type,subject,data FROM event
    WHERE (subject>=?1 AND subject<?2 AND (type LIKE 'item.%' OR type LIKE 'action.item_%' OR type='action.autofill'))
     OR (type LIKE 'result.%' AND subject IN (SELECT CAST(id AS TEXT) FROM task WHERE lower(repo)=lower(?3) AND pull_url IS NOT NULL))
    ORDER BY seq DESC LIMIT ?4`).all(`${repo}#`,`${repo}$`,repo,limit).map(activityOf);
  },
 };
}
export type Board=ReturnType<typeof board>;
