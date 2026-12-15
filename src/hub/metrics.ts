import type {Database} from 'bun:sqlite';

// How well Kinetic moves a project's fixes to its default branch, over a window (HUB.md, Metrics):
// pull requests Kinetic opened that were merged into the default branch (apart from those merged into
// another branch: a step of a stack, not yet a fix), the issues those merges closed, the time between the stages of each (issue opened,
// first agent on it, pull request opened, reviews done, merged), how long tasks wait in the queue,
// how much work was redone or thrown away, and tokens and cost per merged change. All from the hub's
// own records: tasks, attempts and the event log. Read by the brain (metrics) and the board.

export type Spread={count:number,median_ms:number|null,p90_ms:number|null};
export type MergedPr={repo:string,number:number,url:string,task:string,role:string,item:number,base:string|null,merged_at:number,lead_ms:number|null};
export type Metrics={since:number,until:number,repo:string|null,
 merged_to_default:{count:number,prs:MergedPr[]},merged_intermediate:{count:number,prs:MergedPr[]},issues_closed_by_merge:number,
 lead_times:{issue_to_assigned:Spread,assigned_to_pr:Spread,pr_to_reviewed:Spread,reviewed_to_merged:Spread,issue_to_merged:Spread},
 queue_wait:Spread,
 tasks:{opened:number,done:number},
 rework:{revise_tasks:number,per_merged:number|null},
 wasted:{stale:number,superseded:number,cancelled:number,abandoned:number},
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
  FROM attempt a JOIN task t ON t.id=a.task WHERE lower(t.repo)=lower(?) AND t.number IN (${numbers.map(()=>'?').join(',')})`).get(repo,...numbers)!;
 // When the hub first heard of an item (item.opened), or null when it never did.
 const openedAt=(repo:string,number:number)=>db.query<{ts:number},[string]>("SELECT min(ts) AS ts FROM event WHERE type='item.opened' AND subject=?").get(`${repo}#${number}`)?.ts??null;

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
   queue_wait:spread(waits),tasks:{opened:c.opened!,done:c.done!},
   // Revising: a finished change to a pull request (a patch on a pull request's task), each one a round of rework.
   rework:{revise_tasks:c.revise!,per_merged:n?round(c.revise!/n,2):null},
   wasted:{stale:c.stale!,superseded:c.superseded!,cancelled:c.cancelled!,abandoned:c.abandoned!},
   // Per change merged into the default branch: what those changes' items cost; the total is everything in the window.
   tokens:{total:spent.tokens,per_merged:n?Math.round(tokens/n):null},cost_usd:{total:round(spent.cost),per_merged:n?round(cost/n):null}};
 }

 return (o:{repo?:string|null,since?:number,until?:number}={}):Metrics&{projects?:(Omit<Metrics,'since'|'until'>)[]}=>{
  const until=o.until??now(),since=o.since??until-7*86400_000,repo=o.repo??null;
  const out={since,until,repo,...one(repo,since,until)};
  if(repo)return out;
  const projects=db.query<{full_name:string},[]>('SELECT full_name FROM projects WHERE active=1 ORDER BY full_name').all()
   .map(p=>({repo:p.full_name,...one(p.full_name,since,until)}));
  return {...out,projects};
 };
}
export type MetricsApi=ReturnType<typeof metrics>;
