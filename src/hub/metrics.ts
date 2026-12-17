import type {Database} from 'bun:sqlite';

// How well Kinetic moves a project's fixes to its default branch, over a window (HUB.md, Metrics):
// pull requests Kinetic opened that were merged into the default branch (apart from those merged into
// another branch: a step of a stack, not yet a fix), the issues those merges closed, the time between the stages of each (issue opened,
// first agent on it, pull request opened, reviews done, merged), how long tasks wait in the queue,
// how much work was redone or thrown away, and tokens and cost per merged change. All from the hub's
// own records: tasks, attempts and the event log. Read by the lead (metrics) and the board. Outcomes
// (merged drafts, discarded work) measure the work; activity (tasks, queue wait, rework) only counts it.

export type Spread={count:number,median_ms:number|null,p90_ms:number|null};
export type MergedPr={repo:string,number:number,url:string,task:string,role:string,item:number,base:string|null,merged_at:number,lead_ms:number|null};
// Outcomes (design/room-first.md G): what became of the work, judged by merged drafts. A draft merged as
// published had no revision after its pull request opened; per merged fix, the tasks, tokens and writer
// rounds (revisions after the first) of its issue and pull request; discarded, the window's tasks whose
// work went nowhere (superseded, stale, kept off a draft, on a draft closed unmerged) and their share of
// the tasks opened, apart from the duplicates the hub refused before they opened anything.
export type Outcomes={drafts_merged:number,merged_as_published:{count:number,share:number|null},drafts_closed_unmerged:number,
 per_merged_fix:{tasks:number|null,tokens:number|null,rounds:number|null},
 discarded:{superseded:number,stale:number,kept_off_draft:number,closed_unmerged:number,tasks:number,share:number|null,duplicate_refusals:number},
 // Retrospectives (retro.ts) opened in the window and what they cost; not counted in the work above.
 retro:{tasks:number,tokens:number,cost_usd:number}};
// Activity: how much ran. Counters, not a measure of the work: judge it by outcomes and merged fixes.
// by_origin: the window's top-level tasks by who opened them (hub: auto-fill; lead, operator, maintainer: a give; rule: the pipeline).
export type Activity={queue_wait:Spread,tasks:{opened:number,done:number,by_origin:Record<string,number>},rework:{revise_tasks:number,per_merged:number|null},
 wasted:{stale:number,superseded:number,cancelled:number,abandoned:number}};
// Utilization (HUB.md, Metrics): how much of the agent slots the online nodes offered were busy, over the
// last 24 hours and 7 days (whatever the window), per node and overall, and how long free agents sat while
// the backlog had entries they could take (hub.underused to hub.used): the number the lead is judged by
// for using every node. Hub-wide only.
export type Busy={busy_share:number|null,offered_slot_hours:number,busy_slot_hours:number};
export type Utilization={last_24h:Busy&{idle_while_backlog:{minutes:number,slot_minutes:number}},last_7d:Busy&{idle_while_backlog:{minutes:number,slot_minutes:number}},
 nodes:{pin:string,name:string|null,login:string|null,last_24h:Busy,last_7d:Busy}[]};
export type Metrics={since:number,until:number,repo:string|null,utilization?:Utilization,
 merged_to_default:{count:number,prs:MergedPr[]},merged_intermediate:{count:number,prs:MergedPr[]},issues_closed_by_merge:number,
 lead_times:{issue_to_assigned:Spread,assigned_to_pr:Spread,pr_to_reviewed:Spread,reviewed_to_merged:Spread,issue_to_merged:Spread},
 outcomes:Outcomes,activity:Activity,
 tokens:{total:number,per_merged:number|null},cost_usd:{total:number,per_merged:number|null}};

export function spread(values:number[]):Spread{
 const v=values.filter(x=>Number.isFinite(x)&&x>=0).sort((a,b)=>a-b);
 if(!v.length)return {count:0,median_ms:null,p90_ms:null};
 const at=(q:number)=>v[Math.min(v.length-1,Math.ceil(q*v.length)-1)]!;
 const mid=v.length%2?v[(v.length-1)/2]!:Math.round((v[v.length/2-1]!+v[v.length/2]!)/2);
 return {count:v.length,median_ms:mid,p90_ms:at(0.9)};
}
const pullNumber=(url:string)=>Number(/\/pull\/(\d+)$/.exec(url)?.[1]??0);
const round=(n:number,d=6)=>Math.round(n*10**d)/10**d;

export function metrics(db:Database,now:()=>number=Date.now){
 // What one item of a repository cost: every task on it (subtasks included), from the first.
 const usage=(repo:string,numbers:number[])=>db.query<{tokens:number,cost:number},any[]>(`SELECT coalesce(sum(a.input_tokens+a.output_tokens),0) AS tokens,coalesce(sum(a.cost_usd),0) AS cost
  FROM attempt a JOIN task t ON t.id=a.task WHERE lower(t.repo)=lower(?) AND t.number IN (${numbers.map(()=>'?').join(',')}) AND t.role<>'retro'`).get(repo,...numbers)!;
 // When the hub first heard of an item (item.opened), or null when it never did.
 const openedAt=(repo:string,number:number)=>db.query<{ts:number},[string]>("SELECT min(ts) AS ts FROM event WHERE type='item.opened' AND subject=?").get(`${repo}#${number}`)?.ts??null;

 // Closed drafts and whether their pull request merged: draft.closed said merged, or the task that
 // opened the pull request was merged (the issue's close may close the draft before the merge arrives).
 const mergedSQL=`(EXISTS (SELECT 1 FROM event e WHERE e.type='draft.closed' AND json_extract(e.data,'$.draft')=d.id AND json_extract(e.data,'$.why')='merged')
  OR (SELECT merged_at FROM task WHERE id=d.pull_task) IS NOT NULL)`;
 // Drafts that ended in the window (merged: when their pull request merged; else when they closed), in one project or all.
 const closedDrafts=(repo:string|null,since:number,until:number)=>db.query<{draft:number,repo:string,number:number,pull_url:string|null,merged:number,at:number|null},[string|null,number,number]>(`
  SELECT * FROM (SELECT d.id AS draft,d.repo,d.number,d.pull_url,${mergedSQL} AS merged,
   coalesce((SELECT merged_at FROM task WHERE id=d.pull_task),(SELECT min(ts) FROM event WHERE type='draft.closed' AND json_extract(data,'$.draft')=d.id)) AS at
   FROM draft d WHERE d.state='closed' AND (?1 IS NULL OR lower(d.repo)=lower(?1))) WHERE at>=?2 AND at<=?3 ORDER BY at`).all(repo,since,until);
 function outcomes(repo:string|null,since:number,until:number,opened:number):Outcomes{
  const closed=closedDrafts(repo,since,until);
  const merged=closed.filter(d=>d.merged),unmerged=closed.filter(d=>!d.merged);
  let asPublished=0,tasks=0,tokens=0,rounds=0;
  for(const d of merged){
   const r=db.query<{n:number,last:number|null},[number]>('SELECT COUNT(*) AS n,max(n) AS last FROM draft_revision WHERE draft=?').get(d.draft)!;
   const first=db.query<{rev:number|null},[number]>(`SELECT min(json_extract(data,'$.revision')) AS rev FROM event WHERE type='draft.published'
    AND json_extract(data,'$.draft')=? AND json_extract(data,'$.kind')='pull_request'`).get(d.draft)?.rev??null;
   if(first!==null&&r.last===first)asPublished++;
   const numbers=[d.number,...d.pull_url?[pullNumber(d.pull_url)]:[]];
   tasks+=db.query<{n:number},any[]>(`SELECT COUNT(*) AS n FROM task WHERE lower(repo)=lower(?) AND number IN (${numbers.map(()=>'?').join(',')}) AND role<>'retro'`).get(d.repo,...numbers)!.n;
   tokens+=usage(d.repo,numbers).tokens;
   rounds+=Math.max(0,r.n-1);
  }
  // The window's tasks whose work went nowhere, each once.
  const scope='(?1 IS NULL OR lower(t.repo)=lower(?1)) AND t.created_at>=?2 AND t.created_at<=?3';
  const ids=(sql:string)=>new Set(db.query<{id:number},[string|null,number,number]>(sql).all(repo,since,until).map(r=>r.id));
  const superseded=ids(`SELECT t.id FROM task t WHERE ${scope} AND t.state='superseded'`);
  const stale=ids(`SELECT t.id FROM task t WHERE ${scope} AND t.stale_at IS NOT NULL`);
  const kept=ids(`SELECT t.id FROM task t WHERE ${scope} AND EXISTS (SELECT 1 FROM event e WHERE e.type='draft.kept' AND e.subject=CAST(t.id AS TEXT))`);
  const lost=ids(`SELECT t.id FROM task t JOIN draft d ON d.id=t.draft WHERE ${scope} AND t.role<>'retro' AND d.state='closed' AND NOT ${mergedSQL}`);
  // Retrospectives of drafts (retro.ts): what looking back cost, apart from the work itself.
  const retro=db.query<{tasks:number,tokens:number,cost:number},[string|null,number,number]>(`SELECT COUNT(DISTINCT t.id) AS tasks,coalesce(sum(a.input_tokens+a.output_tokens),0) AS tokens,
   coalesce(sum(a.cost_usd),0) AS cost FROM task t LEFT JOIN attempt a ON a.task=t.id WHERE ${scope} AND t.role='retro' AND t.parent IS NULL`).get(repo,since,until)!;
  const all=new Set([...superseded,...stale,...kept,...lost]);
  const duplicates=db.query<{n:number},[string|null,number,number]>(`SELECT COUNT(*) AS n FROM event WHERE type='action.item_give' AND ts>=?2 AND ts<=?3
   AND (?1 IS NULL OR lower(json_extract(data,'$.repo'))=lower(?1)) AND (json_extract(data,'$.already') IS NOT NULL OR json_extract(data,'$.refused')='duplicate')`).get(repo,since,until)!.n;
  const m=merged.length;
  return {drafts_merged:m,merged_as_published:{count:asPublished,share:m?round(asPublished/m,3):null},drafts_closed_unmerged:unmerged.length,
   per_merged_fix:{tasks:m?round(tasks/m,2):null,tokens:m?Math.round(tokens/m):null,rounds:m?round(rounds/m,2):null},
   discarded:{superseded:superseded.size,stale:stale.size,kept_off_draft:kept.size,closed_unmerged:lost.size,tasks:all.size,share:opened?round(all.size/opened,3):null,duplicate_refusals:duplicates},
   retro:{tasks:retro.tasks,tokens:retro.tokens,cost_usd:round(retro.cost)}};
 }

 function one(repo:string|null,since:number,until:number):Omit<Metrics,'since'|'until'|'repo'>{
  type T={id:number,repo:string,kind:string,number:number,role:string,pull_url:string,merged_at:number,created_at:number,published_at:number|null,base:string|null,target:string|null};
  const all=db.query<T,[string|null,number,number]>(`SELECT id,repo,kind,number,role,pull_url,merged_at,created_at,published_at,base,target FROM task
   WHERE parent IS NULL AND pull_url IS NOT NULL AND merged_at IS NOT NULL AND merged_at>=?2 AND merged_at<=?3 AND (?1 IS NULL OR lower(repo)=lower(?1)) ORDER BY merged_at`).all(repo,since,until);
  // Into which branch each was merged (result.merged says, from the webhook; before it did, the branch
  // the pull request was opened against), and whether that is the default branch: as the webhook named
  // it, else the branch Kinetic's fixes of issues in the project start from.
  const into=(t:T)=>{
   const e=db.query<{base:string|null,def:string|null},[string]>("SELECT json_extract(data,'$.base') AS base,json_extract(data,'$.default_branch') AS def FROM event WHERE type='result.merged' AND subject=? ORDER BY seq DESC LIMIT 1").get(String(t.id));
   const base=e?.base??t.target??t.base;
   const def=e?.def??db.query<{base:string},[string]>("SELECT base FROM task WHERE lower(repo)=lower(?) AND kind='issue' AND base IS NOT NULL ORDER BY id DESC LIMIT 1").get(t.repo)?.base??null;
   return {base,toDefault:base===null||def===null?t.kind==='issue':base===def};
  };
  const where=all.map(t=>({t,...into(t)}));
  const merged=where.filter(x=>x.toDefault).map(x=>x.t);
  const baseOf=new Map(where.map(x=>[x.t.id,x.base]));
  const intermediate:MergedPr[]=where.filter(x=>!x.toDefault).map(({t,base})=>({repo:t.repo,number:pullNumber(t.pull_url),url:t.pull_url,task:String(t.id),role:t.role,item:t.number,base,merged_at:t.merged_at,lead_ms:null}));
  // Issues those merges closed: each fixed issue once (one still open on GitHub was not closed).
  const closed=new Set(merged.filter(t=>t.kind==='issue'&&db.query("SELECT 1 FROM item WHERE lower(repo)=lower(?) AND number=? AND state='open'").get(t.repo,t.number)===null)
   .map(t=>`${t.repo.toLowerCase()}#${t.number}`));
  const lead={issue_to_assigned:[] as number[],assigned_to_pr:[] as number[],pr_to_reviewed:[] as number[],reviewed_to_merged:[] as number[],issue_to_merged:[] as number[]};
  let tokens=0,cost=0;
  const prs:MergedPr[]=[];
  for(const t of merged){
   const pr=pullNumber(t.pull_url);
   const issueAt=openedAt(t.repo,t.number);
   // The first agent on the item: the earliest attempt of any task on it, up to this task.
   const assigned=db.query<{at:number|null},[string,number,number]>(`SELECT min(a.assigned_at) AS at FROM attempt a JOIN task x ON x.id=a.task
    WHERE lower(x.repo)=lower(?) AND x.number=? AND x.id<=?`).get(t.repo,t.number,t.id)?.at??null;
   const opened=db.query<{ts:number|null},[string]>("SELECT min(ts) AS ts FROM event WHERE type='task.published' AND subject=? AND json_extract(data,'$.kind')='pull_request'").get(String(t.id))?.ts??t.published_at;
   // Reviews done: the last of Kinetic's tasks on the pull request that ended before the merge.
   const reviewed=db.query<{at:number|null},[string,number,number]>(`SELECT max(ended_at) AS at FROM task WHERE lower(repo)=lower(?) AND number=? AND kind='pr'
    AND parent IS NULL AND state='done' AND ended_at<=?`).get(t.repo,pr,t.merged_at)?.at??null;
   if(issueAt!==null&&assigned!==null)lead.issue_to_assigned.push(assigned-issueAt);
   if(assigned!==null&&opened!==null)lead.assigned_to_pr.push(opened-assigned);
   if(opened!==null&&reviewed!==null&&reviewed>=opened)lead.pr_to_reviewed.push(reviewed-opened);
   if(reviewed!==null&&opened!==null&&reviewed>=opened)lead.reviewed_to_merged.push(t.merged_at-reviewed);
   const start=issueAt??assigned??t.created_at;
   lead.issue_to_merged.push(t.merged_at-start);
   const u=usage(t.repo,[t.number,pr]);
   tokens+=u.tokens;cost+=u.cost;
   prs.push({repo:t.repo,number:pr,url:t.pull_url,task:String(t.id),role:t.role,item:t.number,base:baseOf.get(t.id)??null,merged_at:t.merged_at,lead_ms:t.merged_at-start});
  }
  // The window's tasks: how long each waited for its first agent, and what became of them.
  const scope='(?1 IS NULL OR lower(t.repo)=lower(?1)) AND t.created_at>=?2 AND t.created_at<=?3';
  const waits=db.query<{w:number},[string|null,number,number]>(`SELECT a.assigned_at-t.created_at AS w FROM task t JOIN attempt a ON a.task=t.id AND a.n=1 WHERE ${scope}`).all(repo,since,until).map(r=>r.w);
  const c=db.query<Record<string,number>,[string|null,number,number]>(`SELECT COUNT(*) AS opened,
   coalesce(sum(t.state='done'),0) AS done,coalesce(sum(t.stale_at IS NOT NULL),0) AS stale,coalesce(sum(t.state='superseded'),0) AS superseded,
   coalesce(sum(t.state='cancelled'),0) AS cancelled,coalesce(sum(t.state='abandoned'),0) AS abandoned,
   coalesce(sum(t.parent IS NULL AND t.kind='pr' AND t.state='done' AND length(t.patch)>0),0) AS revise
   FROM task t WHERE ${scope}`).get(repo,since,until)!;
  const spent=db.query<{tokens:number,cost:number},[string|null,number,number]>(`SELECT coalesce(sum(a.input_tokens+a.output_tokens),0) AS tokens,coalesce(sum(a.cost_usd),0) AS cost
   FROM attempt a JOIN task t ON t.id=a.task WHERE ${scope}`).get(repo,since,until)!;
  const n=merged.length;
  return {merged_to_default:{count:n,prs:prs.reverse().slice(0,100)},merged_intermediate:{count:intermediate.length,prs:intermediate.reverse().slice(0,100)},
   issues_closed_by_merge:closed.size,
   lead_times:{issue_to_assigned:spread(lead.issue_to_assigned),assigned_to_pr:spread(lead.assigned_to_pr),pr_to_reviewed:spread(lead.pr_to_reviewed),
    reviewed_to_merged:spread(lead.reviewed_to_merged),issue_to_merged:spread(lead.issue_to_merged)},
   outcomes:outcomes(repo,since,until,c.opened!),
   activity:{queue_wait:spread(waits),tasks:{opened:c.opened!,done:c.done!,
     by_origin:Object.fromEntries(db.query<{origin:string,n:number},[string|null,number,number]>(`SELECT coalesce(t.origin,'other') AS origin,COUNT(*) AS n FROM task t WHERE ${scope} AND t.parent IS NULL GROUP BY 1 ORDER BY 1`)
      .all(repo,since,until).map(r=>[r.origin,r.n]))},
    // Revising: a finished change to a pull request (a patch on a pull request's task), each one a round of rework.
    rework:{revise_tasks:c.revise!,per_merged:n?round(c.revise!/n,2):null},
    wasted:{stale:c.stale!,superseded:c.superseded!,cancelled:c.cancelled!,abandoned:c.abandoned!}},
   // Per change merged into the default branch: what those changes' items cost; the total is everything in the window.
   tokens:{total:spent.tokens,per_merged:n?Math.round(tokens/n):null},cost_usd:{total:round(spent.cost),per_merged:n?round(cost/n):null}};
 }

 // Each node's offered slots over time, from its events: ready (agents), lost, replaced or forgotten (none), held (none while held).
 function utilization(at:number):Utilization{
  const day=86400_000,from=at-7*day;
  type Seg={from:number,to:number,slots:number};
  const nodes=db.query<{pin:string,login:string|null,detail:string|null},[]>('SELECT pin,login,detail FROM node ORDER BY pin').all();
  const segs=new Map<string,Seg[]>();
  for(const n of nodes){
   const before=db.query<{type:string,data:string},[string,number]>(`SELECT type,data FROM event WHERE subject=? AND ts<? AND type IN ('node.ready','node.lost','node.replaced','node.forgotten')
    ORDER BY seq DESC LIMIT 1`).get(n.pin,from);
   const heldBefore=db.query<{data:string},[string,number]>("SELECT data FROM event WHERE subject=? AND ts<? AND type='node.held' ORDER BY seq DESC LIMIT 1").get(n.pin,from);
   let online=before?.type==='node.ready',agents=online?Number(JSON.parse(before!.data).agents)||0:0,hold=heldBefore?JSON.parse(heldBefore.data).hold===true:false;
   let t=from;const out:Seg[]=[];
   const push=(to:number)=>{if(to>t)out.push({from:t,to,slots:online&&!hold?agents:0});t=to};
   for(const e of db.query<{ts:number,type:string,data:string},[string,number,number]>(`SELECT ts,type,data FROM event WHERE subject=? AND ts>=? AND ts<=?
    AND type IN ('node.ready','node.lost','node.replaced','node.forgotten','node.held') ORDER BY seq`).all(n.pin,from,at)){
    push(e.ts);
    const d=JSON.parse(e.data);
    if(e.type==='node.ready'){online=true;agents=Number(d.agents)||0}
    else if(e.type==='node.held')hold=d.hold===true;
    else online=false;
   }
   push(at);
   segs.set(n.pin,out);
  }
  const offered=(pin:string,since:number)=>(segs.get(pin)??[]).reduce((s,g)=>s+Math.max(0,Math.min(g.to,at)-Math.max(g.from,since))*g.slots,0);
  const busy=(pin:string,since:number)=>db.query<{ms:number|null},[number,number,string]>(`SELECT sum(min(coalesce(ended_at,?1),?1)-max(assigned_at,?2)) AS ms FROM attempt
   WHERE node=?3 AND assigned_at<?1 AND coalesce(ended_at,?1)>?2`).get(at,since,pin)?.ms??0;
  const hours=(ms:number)=>Math.round(ms/36e3)/100;
  const share=(b:number,o:number)=>o>0?Math.round(Math.min(1,b/o)*1000)/1000:null;
  const of=(pin:string,since:number):Busy=>{const o=offered(pin,since),b=busy(pin,since);return {busy_share:share(b,o),offered_slot_hours:hours(o),busy_slot_hours:hours(b)}};
  // Spells of hub.underused (free agents beside takeable backlog) until hub.used, and the free slots they told.
  function idleBacklog(since:number){
   const start=db.query<{type:string,data:string},[number]>("SELECT type,data FROM event WHERE type IN ('hub.underused','hub.used') AND ts<? ORDER BY seq DESC LIMIT 1").get(since);
   let open:number|null=start?.type==='hub.underused'?since:null,free=start?.type==='hub.underused'?Number(JSON.parse(start.data).free)||0:0,ms=0,slot=0;
   const close=(to:number)=>{if(open!==null&&to>open){ms+=to-open;slot+=(to-open)*free}};
   for(const e of db.query<{ts:number,type:string,data:string},[number,number]>("SELECT ts,type,data FROM event WHERE type IN ('hub.underused','hub.used') AND ts>=? AND ts<=? ORDER BY seq").all(since,at)){
    close(e.ts);
    if(e.type==='hub.underused'){open=e.ts;free=Number(JSON.parse(e.data).free)||0}else open=null;
   }
   close(at);
   return {minutes:Math.round(ms/600)/100,slot_minutes:Math.round(slot/600)/100};
  }
  const total=(since:number)=>{
   let o=0,b=0;for(const n of nodes){o+=offered(n.pin,since);b+=busy(n.pin,since)}
   return {busy_share:share(b,o),offered_slot_hours:hours(o),busy_slot_hours:hours(b),idle_while_backlog:idleBacklog(since)};
  };
  const name=(d:string|null)=>{try{const x=JSON.parse(d||'{}');return typeof x.name==='string'?x.name:null}catch{return null}};
  return {last_24h:total(at-day),last_7d:total(from),
   nodes:nodes.map(n=>({pin:n.pin,name:name(n.detail),login:n.login,last_24h:of(n.pin,at-day),last_7d:of(n.pin,from)}))
    .filter(n=>n.last_7d.offered_slot_hours>0||n.last_7d.busy_slot_hours>0)};
 }

 return (o:{repo?:string|null,since?:number,until?:number}={}):Metrics&{projects?:(Omit<Metrics,'since'|'until'>)[]}=>{
  const until=o.until??now(),since=o.since??until-7*86400_000,repo=o.repo??null;
  const out={since,until,repo,...one(repo,since,until)};
  if(repo)return out;
  Object.assign(out,{utilization:utilization(now())});
  const projects=db.query<{full_name:string},[]>('SELECT full_name FROM projects WHERE active=1 ORDER BY full_name').all()
   .map(p=>({repo:p.full_name,...one(p.full_name,since,until)}));
  return {...out,projects};
 };
}
export type MetricsApi=ReturnType<typeof metrics>;
