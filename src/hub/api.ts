import type {Database} from 'bun:sqlite';
import {isRoom} from '../shared/bus';
import {outcome} from './item-events';

// Public, read-only REST API (v1): a thin snapshot over the materialised
// tables for curl, caches and the site. Live updates go through the bus. It
// never exposes device keys or pins, journals, patches, model output, or task
// threads. Fields are only ever added; task states and attempt outcomes are
// mapped onto the names the site already knows, and the hub's own names are
// alongside (status, ended).

const headers={'Cache-Control':'public, max-age=15','Access-Control-Allow-Origin':'*','X-Content-Type-Options':'nosniff'};
const ok=(value:unknown)=>Response.json(value,{headers});
const fail=(status:number,error:string)=>Response.json({error},{status,headers});
const hasTable=(db:Database,name:string)=>db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name)!==null;
const hasColumn=(db:Database,table:string,column:string)=>db.query(`SELECT 1 FROM pragma_table_info('${table}') WHERE name=?`).get(column)!==null;
const states=['open','assigned','done','superseded','abandoned'] as const;
const login=/^[A-Za-z0-9-]{1,39}$/,repo=/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
// Task state as the site names it.
const stateSql=(t:string)=>`CASE ${t}.state WHEN 'cancelled' THEN 'abandoned' WHEN 'waiting' THEN 'assigned' ELSE ${t}.state END`;
// Tokens and cost of the attempts a WHERE clause selects, as one JSON object.
const usageSql=(where:string)=>`(SELECT json_object('input_tokens',coalesce(sum(u.input_tokens),0),'output_tokens',coalesce(sum(u.output_tokens),0),'cost_usd',round(coalesce(sum(u.cost_usd),0),6)) FROM attempt u WHERE ${where})`;
const withUsage=(r:Record<string,unknown>)=>({...r,usage:JSON.parse(String(r.usage)),...'agents' in r&&typeof r.agents==='string'?{agents:JSON.parse(r.agents)}:{},
 ...'models' in r&&typeof r.models==='string'?{models:JSON.parse(r.models)}:{}});
// The models the agents of the attempts a WHERE clause selects ran on, with the tokens each used, most used first.
const modelsSql=(where:string)=>`(SELECT coalesce(json_group_object(k,n),'{}') FROM (SELECT j.key AS k,sum(j.value) AS n FROM attempt u,json_each(u.models) j WHERE ${where} AND u.models IS NOT NULL GROUP BY j.key ORDER BY n DESC))`;
// The coding agents (claude, codex, gemini, opencode, ...) that worked on the attempts a WHERE clause selects, first used first.
const agentsSql=(where:string)=>`(SELECT json_group_array(agent) FROM (SELECT u.agent,min(u.assigned_at) AS first FROM attempt u WHERE ${where} AND u.agent IS NOT NULL AND ${worked('u')} GROUP BY u.agent ORDER BY first))`;
const outcomeSql=(a:string)=>`CASE ${a}.outcome WHEN 'done' THEN 'finished' WHEN 'yield' THEN 'yielded' WHEN 'handoff' THEN 'yielded' WHEN 'lost' THEN 'expired' WHEN 'cancelled' THEN 'refused' ELSE ${a}.outcome END`;
// An attempt that counts as work on its task: it finished, or its agent left a journal or a checkpoint.
const worked=(a:string)=>`(${a}.outcome='done' OR ${a}.entries>0 OR ${a}.checkpoint>=0)`;
const handoffs="outcome IN ('yield','lost','failed','handoff')";

function page(url:URL){
 const limit=Number(url.searchParams.get('limit')??50),cursor=Number(url.searchParams.get('cursor')??0);
 if(!Number.isInteger(limit)||limit<1||limit>100||!Number.isSafeInteger(cursor)||cursor<0)return null;
 return {limit,cursor};
}

export function stats(db:Database){
 const work=Object.fromEntries(states.map(s=>[s,0]));
 for(const r of db.query<{state:string,n:number},[]>(`SELECT ${stateSql('t')} AS state,COUNT(*) AS n FROM task t GROUP BY 1`).all())work[r.state]=(work[r.state]??0)+r.n;
 const contributors=hasColumn(db,'device_pair_keys','github_id')?db.query<{n:number},[]>('SELECT COUNT(DISTINCT github_id) AS n FROM device_pair_keys WHERE github_id IS NOT NULL').get()!.n:0;
 const projects=hasTable(db,'projects')?db.query<{n:number},[]>('SELECT COUNT(*) AS n FROM projects WHERE active=1').get()!.n:0;
 const one=(sql:string)=>db.query<{n:number},[]>(sql).get()!.n;
 return {contributors,projects,work,
  finished:one("SELECT COUNT(*) AS n FROM attempt WHERE outcome='done'"),
  steps:one('SELECT coalesce(sum(checkpoint+1),0) AS n FROM attempt'),
  handoffs:one(`SELECT COUNT(*) AS n FROM attempt WHERE ${handoffs}`),
  agents:one('SELECT coalesce(sum(agents),0) AS n FROM node WHERE online=1'),
  messages:one("SELECT COUNT(*) AS n FROM event WHERE type='room.message' AND public=1"),
  usage:JSON.parse(db.query<{u:string},[]>(`SELECT ${usageSql('1')} AS u`).get()!.u)};
}

export function api(db:Database){
 const accounts=()=>hasColumn(db,'device_pair_keys','github_id');
 const credited=(account:string)=>`(SELECT COUNT(DISTINCT a.task) FROM attempt a JOIN task t ON t.id=a.task WHERE a.account=${account} AND t.state='done' AND ${worked('a')})`;
 const checkpoints=(account:string)=>`(SELECT coalesce(sum(a.checkpoint+1),0) FROM attempt a WHERE a.account=${account})`;

 function contributors(url:URL){
  const p=page(url);if(!p)return fail(400,'invalid-page');
  if(!accounts())return ok({items:[],next:null});
  const rows=db.query<Record<string,unknown>,[number,number]>(`
   SELECT k.github_login AS login,k.github_id AS id,COUNT(*) AS devices,MIN(k.approved_at) AS since,
    (SELECT COUNT(*) FROM attempt a WHERE a.account=k.github_id AND a.outcome='done') AS finished,
    (SELECT COUNT(*) FROM attempt a WHERE a.account=k.github_id) AS attempted,
    ${checkpoints('k.github_id')} AS steps,${credited('k.github_id')} AS credited,${usageSql('u.account=k.github_id')} AS usage,${agentsSql('u.account=k.github_id')} AS agents,${modelsSql('u.account=k.github_id')} AS models
   FROM device_pair_keys k WHERE k.github_id IS NOT NULL
   GROUP BY k.github_id ORDER BY credited DESC,finished DESC,steps DESC,k.github_id LIMIT ? OFFSET ?`).all(p.limit+1,p.cursor);
  return ok({items:rows.slice(0,p.limit).map(withUsage),next:rows.length>p.limit?p.cursor+p.limit:null});
 }

 function contributor(name:string){
  if(!login.test(name)||!accounts())return fail(404,'not-found');
  const who=db.query<{id:number,login:string,devices:number,since:number|null},[string]>(`
   SELECT github_id AS id,github_login AS login,COUNT(*) AS devices,MIN(approved_at) AS since FROM device_pair_keys
   WHERE github_id=(SELECT github_id FROM device_pair_keys WHERE lower(github_login)=lower(?) ORDER BY approved_at DESC LIMIT 1)
   GROUP BY github_id`).get(name);
  if(!who)return fail(404,'not-found');
  const recent=db.query<Record<string,unknown>,[number]>(`
   SELECT t.repo,t.number,t.role,substr(t.ref,1,64) AS head,${outcomeSql('a')} AS outcome,a.assigned_at,a.ended_at AS settled_at,
    a.checkpoint+1 AS steps,a.reason,t.id AS task,t.kind,a.outcome AS ended,a.agent,coalesce(a.models,'{}') AS models,a.tier,a.effort,a.effort_unsupported,
    json_object('input_tokens',a.input_tokens,'output_tokens',a.output_tokens,'cost_usd',a.cost_usd) AS usage
   FROM attempt a JOIN task t ON t.id=a.task WHERE a.account=? ORDER BY a.assigned_at DESC LIMIT 50`).all(who.id).map(withUsage);
  const totals=db.query<Record<string,unknown>,[number]>(`SELECT
   (SELECT COUNT(*) FROM attempt WHERE account=?1 AND outcome='done') AS finished,${checkpoints('?1')} AS steps,${credited('?1')} AS credited,
   ${usageSql('u.account=?1')} AS usage,${agentsSql('u.account=?1')} AS agents,${modelsSql('u.account=?1')} AS models`).get(who.id)!;
  return ok({...who,...withUsage(totals),recent});
 }

 function work(url:URL){
  const p=page(url);if(!p)return fail(400,'invalid-page');
  const state=url.searchParams.get('state'),project=url.searchParams.get('repo');
  if(state!==null&&!(states as readonly string[]).includes(state))return fail(400,'invalid-state');
  if(project!==null&&!repo.test(project))return fail(400,'invalid-repo');
  const rows=db.query<Record<string,unknown>,[string|null,string|null,number,number]>(`
   SELECT t.id,t.repo,t.number,substr(t.ref,1,64) AS head,t.role,${stateSql('t')} AS state,t.attempts,t.created_at,
    (SELECT a.login FROM attempt a WHERE a.task=t.id AND a.outcome='done' LIMIT 1) AS contributor,
    1 AS steps,CASE WHEN t.state='done' THEN 1 ELSE 0 END AS steps_done,
    (SELECT COUNT(*) FROM attempt a WHERE a.task=t.id AND a.${handoffs}) AS handoffs,
    (SELECT json_group_array(login) FROM (SELECT a.login,min(a.n) AS first FROM attempt a WHERE a.task=t.id AND a.login IS NOT NULL AND ${worked('a')}
      GROUP BY a.account ORDER BY first)) AS contributors,
    ${agentsSql('u.task=t.id')} AS agents,${modelsSql('u.task=t.id')} AS models,
    t.kind,t.title,t.state AS status,t.priority,t.comment_url,t.pull_url,t.ended_at,${usageSql('u.task=t.id')} AS usage,
    t.merged_at,t.closed_at,t.review_state,t.checks
   FROM task t WHERE (?1 IS NULL OR ${stateSql('t')}=?1) AND (?2 IS NULL OR lower(t.repo)=lower(?2)) AND t.id>?4
   ORDER BY t.id LIMIT ?3`).all(state,project,p.limit+1,p.cursor);
  // outcome: what became of the pull request Kinetic opened (null without one): merged, closed or open, its review and checks.
  const items=rows.slice(0,p.limit).map(({merged_at:_m,closed_at:_c,review_state:_r,checks:_k,...r})=>({...withUsage(r),contributors:JSON.parse(String(r.contributors)),agents:JSON.parse(String(r.agents)),
   outcome:outcome({pull_url:r.pull_url,merged_at:_m,closed_at:_c,review_state:_r,checks:_k})}) as Record<string,unknown>);
  return ok({items,next:rows.length>p.limit?items.at(-1)!.id:null});
 }

 function projects(){
  if(!hasTable(db,'projects'))return ok({items:[]});
  return ok({items:db.query<Record<string,unknown>,[]>(`
   SELECT p.full_name AS repo,p.paused,
    (SELECT COUNT(*) FROM task t WHERE lower(t.repo)=lower(p.full_name) AND t.state='open') AS open,
    (SELECT COUNT(*) FROM task t WHERE lower(t.repo)=lower(p.full_name) AND t.state='done') AS done,
    (SELECT COUNT(*) FROM task t WHERE lower(t.repo)=lower(p.full_name) AND t.state IN ('assigned','waiting')) AS assigned,
    ${usageSql('u.task IN (SELECT id FROM task t WHERE lower(t.repo)=lower(p.full_name))')} AS usage
   FROM projects p WHERE p.active=1 ORDER BY lower(p.full_name)`).all().map(r=>({...withUsage(r),paused:r.paused===1}))});
 }

 function rooms(){
  return ok({items:db.query<Record<string,unknown>,[]>(`SELECT r.name AS room,
   (SELECT COUNT(*) FROM event e WHERE e.subject=r.name AND e.type='room.message') AS messages,
   (SELECT max(ts) FROM event e WHERE e.subject=r.name AND e.type='room.message') AS last
   FROM room r WHERE r.public=1 ORDER BY r.name`).all()});
 }
 function room(name:string,url:URL){
  const since=Number(url.searchParams.get('since')??0),limit=Number(url.searchParams.get('limit')??100);
  if(!Number.isSafeInteger(since)||since<0||!Number.isInteger(limit)||limit<1||limit>500)return fail(400,'invalid-page');
  const full=name.startsWith('#')?name:'#'+name;
  if(!isRoom(full)||!db.query('SELECT 1 FROM room WHERE name=? AND public=1').get(full))return fail(404,'not-found');
  const rows=db.query<{seq:number,ts:number,data:string},[string,number,number]>("SELECT seq,ts,data FROM event WHERE subject=? AND type='room.message' AND seq>? ORDER BY seq LIMIT ?").all(full,since,limit+1);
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
