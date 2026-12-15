import type {Database} from 'bun:sqlite';
import {initWork} from './open-queue';

// Public, read-only REST API (v1). It describes projects, open work and what
// each contributor has done. It never exposes device keys or pins, task
// sources, model output or anything else a node sent. Fields are only ever
// added: steps, handoffs and per-contributor step counts came with checkpoints.

const headers={'Cache-Control':'public, max-age=15','Access-Control-Allow-Origin':'*','X-Content-Type-Options':'nosniff'};
const ok=(value:unknown)=>Response.json(value,{headers});
const fail=(status:number,error:string)=>Response.json({error},{status,headers});
const hasTable=(db:Database,name:string)=>db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name)!==null;
const hasColumn=(db:Database,table:string,column:string)=>db.query(`SELECT 1 FROM pragma_table_info('${table}') WHERE name=?`).get(column)!==null;
const states=['open','assigned','done','superseded','abandoned'] as const;
const login=/^[A-Za-z0-9-]{1,39}$/,repo=/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

function page(url:URL){
 const limit=Number(url.searchParams.get('limit')??50),cursor=Number(url.searchParams.get('cursor')??0);
 if(!Number.isInteger(limit)||limit<1||limit>100||!Number.isSafeInteger(cursor)||cursor<0)return null;
 return {limit,cursor};
}

// Steps an account finished, and done work items it is credited on.
const stepsSql=(account:string)=>`(SELECT COUNT(*) FROM work_step s WHERE s.account_id=${account} AND s.done_at IS NOT NULL)`;
const creditedSql=(account:string)=>`(SELECT COUNT(DISTINCT s.work_key) FROM work_step s JOIN work w ON w.key=s.work_key WHERE s.account_id=${account} AND s.done_at IS NOT NULL AND w.state='done')`;
// Attempts that ended without finishing and passed their work on to a fresh agent.
const handoffSql=(where:string)=>`SELECT COUNT(*) AS n FROM work_attempt a WHERE ${where} AND a.outcome IN ('failed','refused','expired','yielded')`;

export function api(db:Database){
 initWork(db);
 // Accounts appear once they paired by GitHub sign-in.
 const accounts=()=>hasColumn(db,'device_pair_keys','github_id');
 const accountJoin=`(SELECT github_login FROM device_pair_keys k WHERE k.github_id=a.account_id ORDER BY approved_at DESC LIMIT 1)`;

 function stats(){
  const work=Object.fromEntries(states.map(s=>[s,0]));
  for(const r of db.query<{state:string,n:number},[]>('SELECT state,COUNT(*) AS n FROM work GROUP BY state').all())work[r.state]=r.n;
  const contributors=accounts()?db.query<{n:number},[]>('SELECT COUNT(DISTINCT github_id) AS n FROM device_pair_keys WHERE github_id IS NOT NULL').get()!.n:0;
  const projects=hasTable(db,'projects')?db.query<{n:number},[]>('SELECT COUNT(*) AS n FROM projects WHERE active=1').get()!.n:0;
  const finished=db.query<{n:number},[]>("SELECT COUNT(*) AS n FROM work_attempt WHERE outcome='finished'").get()!.n;
  const steps=db.query<{n:number},[]>('SELECT COUNT(*) AS n FROM work_step WHERE done_at IS NOT NULL').get()!.n;
  const handoffs=db.query<{n:number},[]>(handoffSql('1')).get()!.n;
  return {contributors,projects,work,finished,steps,handoffs};
 }

 function contributors(url:URL){
  const p=page(url);if(!p)return fail(400,'invalid-page');
  if(!accounts())return ok({items:[],next:null});
  const rows=db.query<{login:string,id:number,devices:number,since:number|null,finished:number,attempted:number,steps:number,credited:number},[number,number]>(`
   SELECT k.github_login AS login,k.github_id AS id,COUNT(*) AS devices,MIN(k.approved_at) AS since,
    (SELECT COUNT(*) FROM work_attempt a WHERE a.account_id=k.github_id AND a.outcome='finished') AS finished,
    (SELECT COUNT(*) FROM work_attempt a WHERE a.account_id=k.github_id) AS attempted,
    ${stepsSql('k.github_id')} AS steps,${creditedSql('k.github_id')} AS credited
   FROM device_pair_keys k WHERE k.github_id IS NOT NULL
   GROUP BY k.github_id ORDER BY credited DESC,finished DESC,steps DESC,k.github_id LIMIT ? OFFSET ?`).all(p.limit+1,p.cursor);
  const items=rows.slice(0,p.limit);
  return ok({items,next:rows.length>p.limit?p.cursor+p.limit:null});
 }

 function contributor(name:string){
  if(!login.test(name)||!accounts())return fail(404,'not-found');
  const who=db.query<{id:number,login:string,devices:number,since:number|null},[string]>(`
   SELECT github_id AS id,github_login AS login,COUNT(*) AS devices,MIN(approved_at) AS since FROM device_pair_keys
   WHERE github_id=(SELECT github_id FROM device_pair_keys WHERE lower(github_login)=lower(?) ORDER BY approved_at DESC LIMIT 1)
   GROUP BY github_id`).get(name);
  if(!who)return fail(404,'not-found');
  const recent=db.query<{repo:string,number:number,role:string,head:string,outcome:string|null,assigned_at:number,settled_at:number|null,steps:number,reason:string|null},[number]>(`
   SELECT w.repo,w.number,w.role,w.head,a.outcome,a.assigned_at,a.settled_at,
    (SELECT COUNT(*) FROM work_step s WHERE s.dispatch_id=a.dispatch_id) AS steps,a.reason
   FROM work_attempt a JOIN work w ON w.key=a.work_key
   WHERE a.account_id=? ORDER BY a.assigned_at DESC LIMIT 50`).all(who.id);
  const finished=recent.length?db.query<{n:number},[number]>("SELECT COUNT(*) AS n FROM work_attempt WHERE account_id=? AND outcome='finished'").get(who.id)!.n:0;
  const totals=db.query<{steps:number,credited:number},[number]>(`SELECT ${stepsSql('?1')} AS steps,${creditedSql('?1')} AS credited`).get(who.id)!;
  return ok({...who,finished,...totals,recent});
 }

 function work(url:URL){
  const p=page(url);if(!p)return fail(400,'invalid-page');
  const state=url.searchParams.get('state'),project=url.searchParams.get('repo');
  if(state!==null&&!(states as readonly string[]).includes(state))return fail(400,'invalid-state');
  if(project!==null&&!repo.test(project))return fail(400,'invalid-repo');
  const rows=db.query<Record<string,unknown>,[string|null,string|null,number,number]>(`
   SELECT w.key AS id,w.repo,w.number,w.head,w.role,w.state,w.attempts,w.created_at,
    ${accounts()?`(SELECT ${accountJoin} FROM work_attempt a WHERE a.work_key=w.key AND a.outcome='finished' LIMIT 1)`:'NULL'} AS contributor,
    w.steps,(SELECT COUNT(*) FROM work_step s WHERE s.work_key=w.key AND s.done_at IS NOT NULL) AS steps_done,
    (${handoffSql('a.work_key=w.key')}) AS handoffs,
    ${accounts()?`(SELECT json_group_array(login) FROM (SELECT ${accountJoin.replaceAll('a.account_id','s.account_id')} AS login,MIN(s.step) AS first
      FROM work_step s WHERE s.work_key=w.key AND s.done_at IS NOT NULL GROUP BY s.account_id HAVING login IS NOT NULL ORDER BY first))`:"'[]'"} AS contributors
   FROM work w WHERE (?1 IS NULL OR w.state=?1) AND (?2 IS NULL OR lower(w.repo)=lower(?2)) AND w.key>?4
   ORDER BY w.key LIMIT ?3`).all(state,project,p.limit+1,p.cursor);
  const items=rows.slice(0,p.limit).map(r=>({...r,contributors:JSON.parse(String(r.contributors))}) as Record<string,unknown>);
  return ok({items,next:rows.length>p.limit?items.at(-1)!.id:null});
 }

 function projects(){
  if(!hasTable(db,'projects'))return ok({items:[]});
  const items=db.query<Record<string,unknown>,[]>(`
   SELECT p.full_name AS repo,
    (SELECT COUNT(*) FROM work w WHERE lower(w.repo)=lower(p.full_name) AND w.state='open') AS open,
    (SELECT COUNT(*) FROM work w WHERE lower(w.repo)=lower(p.full_name) AND w.state='done') AS done
   FROM projects p WHERE p.active=1 ORDER BY lower(p.full_name)`).all();
  return ok({items});
 }

 return (req:Request):Response|null=>{
  const url=new URL(req.url);
  if(!url.pathname.startsWith('/api/'))return null;
  if(req.method!=='GET'&&req.method!=='HEAD')return fail(405,'method');
  const path=url.pathname.replace(/\/$/,'');
  if(path==='/api/v1/stats')return ok(stats());
  if(path==='/api/v1/projects')return projects();
  if(path==='/api/v1/work')return work(url);
  if(path==='/api/v1/contributors')return contributors(url);
  const m=/^\/api\/v1\/contributors\/([^/]+)$/.exec(path);
  if(m)return contributor(decodeURIComponent(m[1]!));
  return fail(404,'not-found');
 };
}
