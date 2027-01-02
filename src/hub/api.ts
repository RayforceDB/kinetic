import {ci,gt,notNull,oneOf,type Rdb,type Where} from './rdb';
import {isRoom} from '../shared/bus';
import {outcome} from './item-events';
import {keyNamed,typed,unclear} from './project-identity';

// Public, read-only REST API (v1): a thin snapshot over the materialised
// tables for curl, caches and the site. Live updates go through the bus. It
// never exposes device keys or pins, journals, patches, model output, or task
// threads. Fields are only ever added; task states and attempt outcomes are
// mapped onto the names the site already knows, and the hub's own names are
// alongside (status, ended).

const headers={'Cache-Control':'public, max-age=15','Access-Control-Allow-Origin':'*','X-Content-Type-Options':'nosniff'};
const ok=(value:unknown)=>Response.json(value,{headers});
const fail=(status:number,error:string)=>Response.json({error},{status,headers});
const states=['open','assigned','done','superseded','abandoned'] as const;
const login=/^[A-Za-z0-9-]{1,39}$/,repo=/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
// Task state as the site names it, and the hub's states each site name covers.
const siteState=(s:string)=>s==='cancelled'?'abandoned':s==='waiting'?'assigned':s;
const hubStates=(s:string)=>s==='abandoned'?['abandoned','cancelled']:s==='assigned'?['assigned','waiting']:[s];
type A={task:number,n:number,node:string,account:number|null,login:string|null,assigned_at:number,ended_at:number|null,outcome:string|null,reason:string|null,
 entries:number,checkpoint:number,input_tokens:number,output_tokens:number,cost_usd:number,agent:string|null,models:string|null,tier:string|null,effort:string|null,effort_unsupported:string|null};
const round6=(x:number)=>Math.round(x*1e6)/1e6;
// Tokens and cost of some attempts, as one object.
const usageOf=(as:A[])=>({input_tokens:as.reduce((n,a)=>n+a.input_tokens,0),output_tokens:as.reduce((n,a)=>n+a.output_tokens,0),cost_usd:round6(as.reduce((n,a)=>n+a.cost_usd,0))});
// The models the agents of some attempts ran on, with the tokens each used, most used first.
function modelsOf(as:A[]):Record<string,number>{
 const n=new Map<string,number>();
 for(const a of as){
  if(a.models===null)continue;
  const m=JSON.parse(a.models);
  if(m&&typeof m==='object')for(const [k,v] of Object.entries(m))n.set(k,(n.get(k)??0)+(Number(v)||0));
 }
 return Object.fromEntries([...n].sort((x,y)=>y[1]-x[1]||(x[0]<y[0]?-1:x[0]>y[0]?1:0)));
}
// The coding agents (claude, codex, gemini, opencode, ...) that worked on some attempts, first used first.
function agentsOf(as:A[]):string[]{
 const first=new Map<string,number>();
 for(const a of as)if(a.agent!==null&&worked(a))first.set(a.agent,Math.min(first.get(a.agent)??Infinity,a.assigned_at));
 return [...first].sort((x,y)=>x[1]-y[1]||(x[0]<y[0]?-1:x[0]>y[0]?1:0)).map(([k])=>k);
}
const outcomeName=(o:string|null)=>o==='done'?'finished':o==='yield'||o==='handoff'?'yielded':o==='lost'?'expired':o==='cancelled'?'refused':o;
// An attempt that counts as work on its task: it finished, or its agent left a journal or a checkpoint.
const worked=(a:A)=>a.outcome==='done'||a.entries>0||a.checkpoint>=0;
const handoffs=['yield','lost','failed','handoff'];
const sum=(xs:number[])=>xs.reduce((n,x)=>n+x,0);

function page(url:URL){
 const limit=Number(url.searchParams.get('limit')??50),cursor=Number(url.searchParams.get('cursor')??0);
 if(!Number.isInteger(limit)||limit<1||limit>100||!Number.isSafeInteger(cursor)||cursor<0)return null;
 return {limit,cursor};
}

export function stats(db:Rdb){
 const work=Object.fromEntries(states.map(s=>[s,0]));
 for(const r of db.all<{state:string,n:number}>('(select {from: $task by: {state: state} n: (count id)})')){const s=siteState(r.state);work[s]=(work[s]??0)+r.n}
 const contributors=new Set(db.find<{github_id:number}>('device_pair_keys',{github_id:notNull},{cols:['github_id']}).map(k=>k.github_id)).size;
 const projects=db.count('projects',{active:1});
 const total=(col:string)=>db.num(`(sum (at $attempt '${col}))`)??0;
 return {contributors,projects,work,
  finished:db.count('attempt',{outcome:'done'}),
  steps:total('checkpoint')+db.count('attempt'),
  handoffs:db.count('attempt',{outcome:oneOf(handoffs)}),
  agents:sum(db.find<{agents:number}>('node',{online:1},{cols:['agents']}).map(r=>r.agents)),
  messages:db.count('event',{type:'room.message',public:1}),
  usage:{input_tokens:total('input_tokens'),output_tokens:total('output_tokens'),cost_usd:round6(total('cost_usd'))}};
}

export function api(db:Rdb){
 // The attempts of some accounts or tasks.
 const attempts=(where:Where)=>db.find<A>('attempt',where);
 // The done tasks among those of some attempts.
 const doneTasks=(as:A[])=>new Set(db.find<{id:number}>('task',{id:oneOf([...new Set(as.map(a=>a.task))]),state:'done'},{cols:['id']}).map(t=>t.id));
 // What an account did: its finished attempts, checkpoints, the done tasks it worked on, its usage, agents and models.
 function totals(as:A[],done:Set<number>){
  return {finished:as.filter(a=>a.outcome==='done').length,attempted:as.length,steps:sum(as.map(a=>a.checkpoint+1)),
   credited:new Set(as.filter(a=>done.has(a.task)&&worked(a)).map(a=>a.task)).size,usage:usageOf(as),agents:agentsOf(as),models:modelsOf(as)};
 }
 type K={github_id:number,github_login:string|null,approved_at:number|null};
 // A contributor's devices, by GitHub account: its login from the device approved first.
 function who(keys:K[]){
  const at=keys.filter(k=>k.approved_at!==null);
  const first=at.length?at.reduce((x,k)=>k.approved_at!<x.approved_at!?k:x):keys[0]!;
  return {login:first.github_login,id:first.github_id,devices:keys.length,since:at.length?first.approved_at:null};
 }
 const byAccount=(keys:K[])=>{const m=new Map<number,K[]>();for(const k of keys)m.set(k.github_id,[...m.get(k.github_id)??[],k]);return m};

 function contributors(url:URL){
  const p=page(url);if(!p)return fail(400,'invalid-page');
  const groups=byAccount(db.find<K>('device_pair_keys',{github_id:notNull},{cols:['github_id','github_login','approved_at']}));
  const all=attempts({account:oneOf([...groups.keys()])}),done=doneTasks(all);
  const rows=[...groups].map(([id,keys])=>({...who(keys),...totals(all.filter(a=>a.account===id),done)}))
   .sort((x,y)=>y.credited-x.credited||y.finished-x.finished||y.steps-x.steps||x.id-y.id)
   .slice(p.cursor,p.cursor+p.limit+1);
  return ok({items:rows.slice(0,p.limit),next:rows.length>p.limit?p.cursor+p.limit:null});
 }

 function contributor(name:string){
  if(!login.test(name))return fail(404,'not-found');
  // The account that signed in with this login last.
  const latest=db.find<K>('device_pair_keys',{github_login:ci(name)},{cols:['github_id','github_login','approved_at']})
   .sort((x,y)=>(y.approved_at??-Infinity)-(x.approved_at??-Infinity))[0];
  if(!latest||latest.github_id===null)return fail(404,'not-found');
  const keys=db.find<K>('device_pair_keys',{github_id:latest.github_id},{cols:['github_id','github_login','approved_at']});
  if(!keys.length)return fail(404,'not-found');
  const {login:l,id,devices,since}=who(keys);
  const as=attempts({account:id});
  const tasks=new Map(db.find<{id:number,repo:string,number:number,role:string,ref:string,kind:string}>('task',{id:oneOf([...new Set(as.map(a=>a.task))])},{cols:['id','repo','number','role','ref','kind']}).map(t=>[t.id,t]));
  // Newest first; at the same time the later attempt first.
  const recent=as.filter(a=>tasks.has(a.task)).sort((x,y)=>y.assigned_at-x.assigned_at||y.task-x.task||y.n-x.n).slice(0,50).map(a=>{const t=tasks.get(a.task)!;return {
   repo:t.repo,number:t.number,role:t.role,head:t.ref.slice(0,64),outcome:outcomeName(a.outcome),assigned_at:a.assigned_at,settled_at:a.ended_at,
   steps:a.checkpoint+1,reason:a.reason,task:t.id,kind:t.kind,ended:a.outcome,agent:a.agent,models:JSON.parse(a.models??'{}'),tier:a.tier,effort:a.effort,effort_unsupported:a.effort_unsupported,
   usage:{input_tokens:a.input_tokens,output_tokens:a.output_tokens,cost_usd:a.cost_usd}}});
  const {attempted:_,...t}=totals(as,doneTasks(as));
  return ok({id,login:l,devices,since,...t,recent});
 }

 function work(url:URL){
  const p=page(url);if(!p)return fail(400,'invalid-page');
  const state=url.searchParams.get('state'),project=url.searchParams.get('repo');
  if(state!==null&&!(states as readonly string[]).includes(state))return fail(400,'invalid-state');
  if(project!==null&&!repo.test(project))return fail(400,'invalid-repo');
  const where:Where={id:gt(p.cursor)};
  if(state!==null)where.state=oneOf(hubStates(state));
  if(project!==null)where.repo=ci(keyNamed(db,project));
  const rows=db.find<Record<string,any>>('task',where,{order:'id',limit:p.limit+1,
   cols:['id','repo','number','ref','role','state','attempts','created_at','kind','title','priority','comment_url','pull_url','ended_at','merged_at','closed_at','review_state','checks']});
  const page_=rows.slice(0,p.limit);
  const all=attempts({task:oneOf(page_.map(t=>t.id))}).sort((x,y)=>x.task-y.task||x.n-y.n);
  // outcome: what became of the pull request Kinetic opened (null without one): merged, closed or open, its review and checks.
  const items=page_.map(t=>{
   const as=all.filter(a=>a.task===t.id);
   // Who worked on it, by account, first to work first: each with the login of its first attempt.
   const firsts=new Map<number|null,A>();
   for(const a of as)if(a.login!==null&&worked(a)&&!firsts.has(a.account))firsts.set(a.account,a);
   return {id:t.id,repo:t.repo,number:t.number,head:t.ref.slice(0,64),role:t.role,state:siteState(t.state),attempts:t.attempts,created_at:t.created_at,
    contributor:as.find(a=>a.outcome==='done')?.login??null,steps:1,steps_done:t.state==='done'?1:0,
    handoffs:as.filter(a=>a.outcome!==null&&handoffs.includes(a.outcome)).length,
    contributors:[...firsts.values()].sort((x,y)=>x.n-y.n).map(a=>a.login),agents:agentsOf(as),models:modelsOf(as),
    kind:t.kind,title:t.title,status:t.state,priority:t.priority,comment_url:t.comment_url,pull_url:t.pull_url,ended_at:t.ended_at,usage:usageOf(as),
    outcome:outcome({pull_url:t.pull_url,merged_at:t.merged_at,closed_at:t.closed_at,review_state:t.review_state,checks:t.checks})} as Record<string,unknown>;
  });
  return ok({items,next:rows.length>p.limit?items.at(-1)!.id:null});
 }

 function projects(){
  const ps=db.find<{repo_id:number,full_name:string,paused:number}>('projects',{active:1},{order:'repo_id',cols:['repo_id','full_name','paused']})
   .sort((x,y)=>{const a=x.full_name.toLowerCase(),b=y.full_name.toLowerCase();return a<b?-1:a>b?1:0});
  const tasks=db.find<{id:number,repo:string,state:string}>('task',{},{cols:['id','repo','state']});
  const used=new Map(db.all<{task:number,i:number,o:number,c:number}>('(select {from: $attempt by: {task: task} i: (sum input_tokens) o: (sum output_tokens) c: (sum cost_usd)})').map(u=>[u.task,u]));
  return ok({items:ps.map(p=>{
   const mine=tasks.filter(t=>t.repo.toLowerCase()===p.full_name.toLowerCase()),u=mine.map(t=>used.get(t.id)).filter(x=>x!==undefined);
   return {repo:p.full_name,paused:p.paused===1,open:mine.filter(t=>t.state==='open').length,done:mine.filter(t=>t.state==='done').length,
    assigned:mine.filter(t=>t.state==='assigned'||t.state==='waiting').length,
    usage:{input_tokens:sum(u.map(x=>x.i)),output_tokens:sum(u.map(x=>x.o)),cost_usd:round6(sum(u.map(x=>x.c)))}};
  })});
 }

 function rooms(){
  const said=new Map(db.all<{subject:string,messages:number,last:number|null}>('(select {from: $event where: (== type @t) by: {subject: subject} messages: (count seq) last: (max ts)})',{t:'room.message'}).map(r=>[r.subject,r]));
  return ok({items:db.find<{name:string}>('room',{public:1},{order:'name',cols:['name']}).map(r=>({room:r.name,messages:said.get(r.name)?.messages??0,last:said.get(r.name)?.last??null}))});
 }
 function room(name:string,url:URL){
  const since=Number(url.searchParams.get('since')??0),limit=Number(url.searchParams.get('limit')??100);
  if(!Number.isSafeInteger(since)||since<0||!Number.isInteger(limit)||limit<1||limit>500)return fail(400,'invalid-page');
  const asked=name.startsWith('#')?name:'#'+name;
  // By either name of its project; a name that fits several is only the key it is.
  const full=unclear(db,{room:asked}).length?asked:typed(db,asked,()=>false);
  if(!isRoom(full)||!db.exists('room',{name:full,public:1}))return fail(404,'not-found');
  const rows=db.find<{seq:number,ts:number,data:string}>('event',{subject:full,type:'room.message',seq:gt(since)},{order:'seq',limit:limit+1,cols:['seq','ts','data']});
  const items=rows.slice(0,limit).map(r=>{const d=JSON.parse(r.data);return {seq:r.seq,ts:r.ts,from:d.from,kind:d.kind??'message',text:d.text,mentions:d.mentions??[],...d.reply_to?{reply_to:d.reply_to}:{},...d.decision?{decision:d.decision}:{}}});
  return ok({room:full,items,next:rows.length>limit?items.at(-1)!.seq:null});
 }

 return (req:Request):Response|null=>{
  const url=new URL(req.url);
  if(!url.pathname.startsWith('/api/'))return null;
  if(req.method!=='GET'&&req.method!=='HEAD')return fail(405,'method');
  const path=url.pathname.replace(/\/$/,'');
  if(path==='/api/v1/stats')return ok(stats(db));
  if(path==='/api/v1/projects')return projects();
  if(path==='/api/v1/work')return work(url);
  if(path==='/api/v1/contributors')return contributors(url);
  if(path==='/api/v1/rooms')return rooms();
  let m=/^\/api\/v1\/rooms\/(.+)$/.exec(path);
  if(m){try{return room(decodeURIComponent(m[1]!),url)}catch{return fail(404,'not-found')}}
  m=/^\/api\/v1\/contributors\/([^/]+)$/.exec(path);
  if(m)return contributor(decodeURIComponent(m[1]!));
  return fail(404,'not-found');
 };
}
