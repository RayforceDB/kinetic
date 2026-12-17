import {ci,lt,ne,oneOf,raw,type Rdb,type Where} from './rdb';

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

export function metrics(db:Rdb,now:()=>number=Date.now){
 const and=(r:Where,w:Where):Where=>Object.assign(r,w);
 const between=(col:string,since:number,until:number)=>raw(`(and (>= ${col} @since) (<= ${col} @until))`,{since,until});
 const item=(repo:string,number:number)=>`${repo.toLowerCase()}#${number}`;
 // Rows by item (repository case-folded, number).
 function byItem<R extends {repo:string,number:number}>(rows:R[]){const m=new Map<string,R[]>();for(const r of rows){const k=item(r.repo,r.number);const l=m.get(k);if(l)l.push(r);else m.set(k,[r])}return m}
 // What the attempts of tasks cost, per task.
 const attemptSums=(ids:number[])=>new Map(ids.length?db.all<{task_:number,tokens:number,cost:number}>(
  '(select {from: $attempt where: (in task @ids) by: {task_: task} tokens: (sum (+ input_tokens output_tokens)) cost: (sum cost_usd)})',{ids}).map(r=>[r.task_,r]):[]);
 // What items of repositories cost: every task on them (subtasks included) apart from retrospectives, read once for the items
 // asked for; then per item (one repository, its numbers) how many tasks and what their attempts cost.
 function itemCosts(numbers:number[]){
  const tasks=db.find<{id:number,repo:string,number:number}>('task',{number:oneOf([...new Set(numbers)]),role:ne('retro')},{cols:['id','repo','number']});
  const sums=attemptSums(tasks.map(t=>t.id)),of=byItem(tasks);
  return (repo:string,numbers:number[])=>{
   let n=0,tokens=0,cost=0;
   for(const t of [...new Set(numbers)].flatMap(x=>of.get(item(repo,x))??[])){n++;const a=sums.get(t.id);if(a){tokens+=a.tokens;cost+=a.cost}}
   return {tasks:n,tokens,cost};
  };
 }
 // When the hub first heard of items (item.opened), by subject (OWNER/REPO#N); missing when it never did.
 const openedAt=(subjects:string[])=>new Map(subjects.length?db.all<{subject_:string,ts:number}>(
  '(select {from: $event where: (and (== type @type) (in subject @subjects)) by: {subject_: subject} ts: (min ts)})',{type:'item.opened',subjects}).map(r=>[r.subject_,r.ts]):[]);

 // The event log's part of the metrics, read once per call: closed drafts (draft.closed said merged; when each first
 // closed), the revision each draft first published as a pull request at, and the tasks kept off a draft (draft.kept).
 type Log={closed:Map<number,{merged:boolean,at:number}>,firstPull:Map<number,number>,kept:Set<string>};
 function log():Log{
  const closed=new Map<number,{merged:boolean,at:number}>();
  for(const e of db.all<{ts:number,draft:unknown,why:unknown}>('(select {from: (select {from: $event where: (== type @type)}) ts: ts draft: (.json.get data "draft") why: (.json.get data "why")})',{type:'draft.closed'})){
   if(typeof e.draft!=='number')continue;
   const c=closed.get(e.draft);
   closed.set(e.draft,{merged:!!c?.merged||e.why==='merged',at:Math.min(c?.at??Infinity,e.ts)});
  }
  const firstPull=new Map<number,number>();
  for(const e of db.all<{draft:unknown,kind:unknown,rev:unknown}>('(select {from: (select {from: $event where: (== type @type)}) draft: (.json.get data "draft") kind: (.json.get data "kind") rev: (.json.get data "revision")})',{type:'draft.published'}))
   if(typeof e.draft==='number'&&e.kind==='pull_request'&&typeof e.rev==='number')firstPull.set(e.draft,Math.min(firstPull.get(e.draft)??Infinity,e.rev));
  const kept=new Set(db.find<{subject:string}>('event',{type:'draft.kept'},{cols:['subject']}).map(r=>r.subject));
  return {closed,firstPull,kept};
 }
 // Closed drafts and whether their pull request merged: draft.closed said merged, or the task that
 // opened the pull request was merged (the issue's close may close the draft before the merge arrives);
 // at: when their pull request merged, else when they closed.
 function ended(ev:Log,drafts:{id:number,pull_task:number|null}[]){
  const pulls=new Map(db.find<{id:number,merged_at:number|null}>('task',{id:oneOf(drafts.flatMap(d=>d.pull_task===null?[]:[d.pull_task]))},{cols:['id','merged_at']}).map(t=>[t.id,t.merged_at]));
  return new Map(drafts.map(d=>{
   const m=d.pull_task===null?null:pulls.get(d.pull_task)??null,c=ev.closed.get(d.id);
   return [d.id,{merged:!!c?.merged||m!==null,at:m??c?.at??null}];
  }));
 }
 // Drafts that ended in the window (merged: when their pull request merged; else when they closed), in one project or all.
 function closedDrafts(ev:Log,repo:string|null,since:number,until:number){
  const drafts=db.find<{id:number,repo:string,number:number,pull_url:string|null,pull_task:number|null}>('draft',{state:'closed',...repo===null?{}:{repo:ci(repo)}},
   {cols:['id','repo','number','pull_url','pull_task']});
  const end=ended(ev,drafts);
  return drafts.map(d=>({draft:d.id,repo:d.repo,number:d.number,pull_url:d.pull_url,...end.get(d.id)!}))
   .filter(d=>d.at!==null&&d.at>=since&&d.at<=until).sort((a,b)=>a.at!-b.at!);
 }
 // The window's tasks (created in it), in one project or all.
 type W={id:number,repo:string,kind:string,role:string,state:string,parent:number|null,stale_at:number|null,origin:string|null,created_at:number,draft:number|null};
 const windowTasks=(repo:string|null,since:number,until:number)=>db.find<W>('task',and(between('created_at',since,until),repo===null?{}:{repo:ci(repo)}),
  {cols:['id','repo','kind','role','state','parent','stale_at','origin','created_at','draft']});
 function outcomes(ev:Log,repo:string|null,since:number,until:number,opened:number,scope:W[]):Outcomes{
  const closed=closedDrafts(ev,repo,since,until);
  const merged=closed.filter(d=>d.merged),unmerged=closed.filter(d=>!d.merged);
  const costs=itemCosts(merged.flatMap(d=>[d.number,...d.pull_url?[pullNumber(d.pull_url)]:[]]));
  let asPublished=0,tasks=0,tokens=0,rounds=0;
  for(const d of merged){
   const revs=db.find<{n:number}>('draft_revision',{draft:d.draft},{cols:['n']});
   const last=revs.length?Math.max(...revs.map(r=>r.n)):null;
   const first=ev.firstPull.get(d.draft)??null;
   if(first!==null&&last===first)asPublished++;
   const u=costs(d.repo,[d.number,...d.pull_url?[pullNumber(d.pull_url)]:[]]);
   tasks+=u.tasks;
   tokens+=u.tokens;
   rounds+=Math.max(0,revs.length-1);
  }
  // The window's tasks whose work went nowhere, each once.
  const ids=(f:(t:W)=>boolean)=>new Set(scope.filter(f).map(t=>t.id));
  const superseded=ids(t=>t.state==='superseded');
  const stale=ids(t=>t.stale_at!==null);
  const kept=ids(t=>ev.kept.has(String(t.id)));
  const onDrafts=scope.filter(t=>t.role!=='retro'&&t.draft!==null);
  const drafts=ended(ev,db.find<{id:number,pull_task:number|null}>('draft',{id:oneOf([...new Set(onDrafts.map(t=>t.draft!))]),state:'closed'},{cols:['id','pull_task']}));
  const lost=new Set(onDrafts.filter(t=>drafts.has(t.draft!)&&!drafts.get(t.draft!)!.merged).map(t=>t.id));
  // Retrospectives of drafts (retro.ts): what looking back cost, apart from the work itself.
  const retros=scope.filter(t=>t.role==='retro'&&t.parent===null);
  const retroSums=[...attemptSums(retros.map(t=>t.id)).values()];
  const retro={tasks:retros.length,tokens:retroSums.reduce((s,a)=>s+a.tokens,0),cost:retroSums.reduce((s,a)=>s+a.cost,0)};
  const all=new Set([...superseded,...stale,...kept,...lost]);
  // Gives the hub refused as duplicates (already given, or refused so).
  const duplicates=db.all<{data:string}>('(select {from: (select {from: $event where: (== type @type)}) where: (and (>= ts @since) (<= ts @until)) data: data})',{type:'action.item_give',since,until})
   .map(e=>JSON.parse(e.data)).filter(d=>(repo===null||(d.repo!=null&&String(d.repo).toLowerCase()===repo.toLowerCase()))&&(d.already!=null||d.refused==='duplicate')).length;
  const m=merged.length;
  return {drafts_merged:m,merged_as_published:{count:asPublished,share:m?round(asPublished/m,3):null},drafts_closed_unmerged:unmerged.length,
   per_merged_fix:{tasks:m?round(tasks/m,2):null,tokens:m?Math.round(tokens/m):null,rounds:m?round(rounds/m,2):null},
   discarded:{superseded:superseded.size,stale:stale.size,kept_off_draft:kept.size,closed_unmerged:lost.size,tasks:all.size,share:opened?round(all.size/opened,3):null,duplicate_refusals:duplicates},
   retro:{tasks:retro.tasks,tokens:retro.tokens,cost_usd:round(retro.cost)}};
 }

 function one(ev:Log,repo:string|null,since:number,until:number):Omit<Metrics,'since'|'until'|'repo'>{
  type T={id:number,repo:string,kind:string,number:number,role:string,pull_url:string,merged_at:number,created_at:number,published_at:number|null,base:string|null,target:string|null};
  const all=db.find<T>('task',and(between('merged_at',since,until),{parent:null,pull_url:ne(null),...repo===null?{}:{repo:ci(repo)}}),
   {order:'merged_at',cols:['id','repo','kind','number','role','pull_url','merged_at','created_at','published_at','base','target']});
  // Into which branch each was merged (result.merged says, from the webhook; before it did, the branch
  // the pull request was opened against), and whether that is the default branch: as the webhook named
  // it, else the branch Kinetic's fixes of issues in the project start from.
  const said=new Map<string,{base:string|null,def:string|null}>();
  for(const e of db.find<{subject:string,data:string}>('event',{type:'result.merged',subject:oneOf(all.map(t=>String(t.id)))},{order:'seq',cols:['subject','data']})){
   const d=JSON.parse(e.data);said.set(e.subject,{base:d.base??null,def:d.default_branch??null});
  }
  const defaults=new Map<string,string|null>();
  const defaultOf=(repo:string)=>{
   const k=repo.toLowerCase();
   if(!defaults.has(k))defaults.set(k,db.get<{base:string}>('task',{repo:ci(repo),kind:'issue',base:ne(null)},{order:[['id','desc']],cols:['base']})?.base??null);
   return defaults.get(k)!;
  };
  const into=(t:T)=>{
   const e=said.get(String(t.id));
   const base=e?.base??t.target??t.base;
   const def=e?.def??defaultOf(t.repo);
   return {base,toDefault:base===null||def===null?t.kind==='issue':base===def};
  };
  const where=all.map(t=>({t,...into(t)}));
  const merged=where.filter(x=>x.toDefault).map(x=>x.t);
  const baseOf=new Map(where.map(x=>[x.t.id,x.base]));
  const intermediate:MergedPr[]=where.filter(x=>!x.toDefault).map(({t,base})=>({repo:t.repo,number:pullNumber(t.pull_url),url:t.pull_url,task:String(t.id),role:t.role,item:t.number,base,merged_at:t.merged_at,lead_ms:null}));
  // Issues those merges closed: each fixed issue once (one still open on GitHub was not closed).
  const issues=merged.filter(t=>t.kind==='issue');
  const stillOpen=new Set(db.find<{repo:string,number:number}>('item',{number:oneOf(issues.map(t=>t.number)),state:'open'},{cols:['repo','number']}).map(i=>`${i.repo.toLowerCase()}#${i.number}`));
  const closed=new Set(issues.map(t=>`${t.repo.toLowerCase()}#${t.number}`).filter(k=>!stillOpen.has(k)));
  // What the merged changes' items saw: when they opened, their tasks' first attempts, Kinetic's finished tasks on their pull requests.
  const opened0=openedAt(merged.map(t=>`${t.repo}#${t.number}`));
  const onItems=db.find<{id:number,repo:string,number:number}>('task',{number:oneOf(merged.map(t=>t.number))},{cols:['id','repo','number']});
  const firstAttempt=new Map(onItems.length?db.all<{task_:number,at:number}>('(select {from: $attempt where: (in task @ids) by: {task_: task} at: (min assigned_at)})',{ids:onItems.map(t=>t.id)})
   .map(r=>[r.task_,r.at]):[]);
  const published=new Map<string,number>();
  for(const e of db.find<{subject:string,ts:number,data:string}>('event',{type:'task.published',subject:oneOf(merged.map(t=>String(t.id)))},{cols:['subject','ts','data']}))
   if(JSON.parse(e.data).kind==='pull_request')published.set(e.subject,Math.min(published.get(e.subject)??Infinity,e.ts));
  const onPulls=byItem(db.find<{repo:string,number:number,ended_at:number|null}>('task',{number:oneOf(merged.map(t=>pullNumber(t.pull_url))),kind:'pr',parent:null,state:'done'},{cols:['repo','number','ended_at']}));
  const items=byItem(onItems);
  const costs=itemCosts(merged.flatMap(t=>[t.number,pullNumber(t.pull_url)]));
  const lead={issue_to_assigned:[] as number[],assigned_to_pr:[] as number[],pr_to_reviewed:[] as number[],reviewed_to_merged:[] as number[],issue_to_merged:[] as number[]};
  let tokens=0,cost=0;
  const prs:MergedPr[]=[];
  for(const t of merged){
   const pr=pullNumber(t.pull_url);
   const issueAt=opened0.get(`${t.repo}#${t.number}`)??null;
   // The first agent on the item: the earliest attempt of any task on it, up to this task.
   const firsts=(items.get(item(t.repo,t.number))??[]).filter(x=>x.id<=t.id&&firstAttempt.has(x.id)).map(x=>firstAttempt.get(x.id)!);
   const assigned=firsts.length?Math.min(...firsts):null;
   const opened=published.get(String(t.id))??t.published_at;
   // Reviews done: the last of Kinetic's tasks on the pull request that ended before the merge.
   const ends=(onPulls.get(item(t.repo,pr))??[]).filter(x=>x.ended_at!==null&&x.ended_at<=t.merged_at).map(x=>x.ended_at!);
   const reviewed=ends.length?Math.max(...ends):null;
   if(issueAt!==null&&assigned!==null)lead.issue_to_assigned.push(assigned-issueAt);
   if(assigned!==null&&opened!==null)lead.assigned_to_pr.push(opened-assigned);
   if(opened!==null&&reviewed!==null&&reviewed>=opened)lead.pr_to_reviewed.push(reviewed-opened);
   if(reviewed!==null&&opened!==null&&reviewed>=opened)lead.reviewed_to_merged.push(t.merged_at-reviewed);
   const start=issueAt??assigned??t.created_at;
   lead.issue_to_merged.push(t.merged_at-start);
   const u=costs(t.repo,[t.number,pr]);
   tokens+=u.tokens;cost+=u.cost;
   prs.push({repo:t.repo,number:pr,url:t.pull_url,task:String(t.id),role:t.role,item:t.number,base:baseOf.get(t.id)??null,merged_at:t.merged_at,lead_ms:t.merged_at-start});
  }
  // The window's tasks: how long each waited for its first agent, and what became of them.
  const scope=windowTasks(repo,since,until);
  const created=new Map(scope.map(t=>[t.id,t.created_at]));
  const waits=db.find<{task:number,assigned_at:number}>('attempt',{task:oneOf(scope.map(t=>t.id)),n:1},{cols:['task','assigned_at']}).map(a=>a.assigned_at-created.get(a.task)!);
  const count=(f:(t:W)=>boolean)=>scope.filter(f).length;
  const c={opened:scope.length,done:count(t=>t.state==='done'),stale:count(t=>t.stale_at!==null),superseded:count(t=>t.state==='superseded'),
   cancelled:count(t=>t.state==='cancelled'),abandoned:count(t=>t.state==='abandoned'),
   revise:db.count('task',and(between('created_at',since,until),{parent:null,kind:'pr',state:'done',patch:ne(''),...repo===null?{}:{repo:ci(repo)}}))};
  const sums=[...attemptSums(scope.map(t=>t.id)).values()];
  const spent={tokens:sums.reduce((s,a)=>s+a.tokens,0),cost:sums.reduce((s,a)=>s+a.cost,0)};
  const origins=new Map<string,number>();
  for(const t of scope)if(t.parent===null)origins.set(t.origin??'other',(origins.get(t.origin??'other')??0)+1);
  const n=merged.length;
  return {merged_to_default:{count:n,prs:prs.reverse().slice(0,100)},merged_intermediate:{count:intermediate.length,prs:intermediate.reverse().slice(0,100)},
   issues_closed_by_merge:closed.size,
   lead_times:{issue_to_assigned:spread(lead.issue_to_assigned),assigned_to_pr:spread(lead.assigned_to_pr),pr_to_reviewed:spread(lead.pr_to_reviewed),
    reviewed_to_merged:spread(lead.reviewed_to_merged),issue_to_merged:spread(lead.issue_to_merged)},
   outcomes:outcomes(ev,repo,since,until,c.opened,scope),
   activity:{queue_wait:spread(waits),tasks:{opened:c.opened,done:c.done,
     by_origin:Object.fromEntries([...origins].sort(([a],[b])=>a<b?-1:a>b?1:0))},
    // Revising: a finished change to a pull request (a patch on a pull request's task), each one a round of rework.
    rework:{revise_tasks:c.revise,per_merged:n?round(c.revise/n,2):null},
    wasted:{stale:c.stale,superseded:c.superseded,cancelled:c.cancelled,abandoned:c.abandoned}},
   // Per change merged into the default branch: what those changes' items cost; the total is everything in the window.
   tokens:{total:spent.tokens,per_merged:n?Math.round(tokens/n):null},cost_usd:{total:round(spent.cost),per_merged:n?round(cost/n):null}};
 }

 // Each node's offered slots over time, from its events: ready (agents), lost, replaced or forgotten (none), held (none while held).
 function utilization(at:number):Utilization{
  const day=86400_000,from=at-7*day;
  type Seg={from:number,to:number,slots:number};
  const nodes=db.find<{pin:string,login:string|null,detail:string|null}>('node',{},{order:'pin',cols:['pin','login','detail']});
  const pins=nodes.map(n=>n.pin);
  const presence=['node.ready','node.lost','node.replaced','node.forgotten'];
  // Each node's last event of the types before the week, by pin.
  const lastBefore=(types:string[])=>{
   const seqs=pins.length?db.all<{seq:number}>('(select {from: $event where: (and (in subject @pins) (in type @types) (< ts @from)) by: {subject_: subject} seq: (max seq)})',{pins,types,from}).map(r=>r.seq):[];
   return new Map(db.find<{subject:string,type:string,data:string}>('event',{seq:oneOf(seqs)},{cols:['subject','type','data']}).map(e=>[e.subject,e]));
  };
  const before=lastBefore(presence),heldBefore=lastBefore(['node.held']);
  const during=new Map<string,{ts:number,type:string,data:string}[]>();
  for(const e of db.find<{subject:string,ts:number,type:string,data:string}>('event',and(between('ts',from,at),{subject:oneOf(pins),type:oneOf([...presence,'node.held'])}),
   {order:'seq',cols:['subject','ts','type','data']})){let l=during.get(e.subject);if(!l)during.set(e.subject,l=[]);l.push(e)}
  const segs=new Map<string,Seg[]>();
  for(const n of nodes){
   const b=before.get(n.pin),h=heldBefore.get(n.pin);
   let online=b?.type==='node.ready',agents=online?Number(JSON.parse(b!.data).agents)||0:0,hold=h?JSON.parse(h.data).hold===true:false;
   let t=from;const out:Seg[]=[];
   const push=(to:number)=>{if(to>t)out.push({from:t,to,slots:online&&!hold?agents:0});t=to};
   for(const e of during.get(n.pin)??[]){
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
  // Each node's attempts that began before now; busy: how long they ran after since (a live one: until now).
  const attempts=new Map<string,{assigned_at:number,ended_at:number|null}[]>();
  for(const a of db.find<{node:string,assigned_at:number,ended_at:number|null}>('attempt',{node:oneOf(pins),assigned_at:lt(at)},{cols:['node','assigned_at','ended_at']})){
   let l=attempts.get(a.node);if(!l)attempts.set(a.node,l=[]);l.push(a);
  }
  const busy=(pin:string,since:number)=>(attempts.get(pin)??[]).reduce((s,a)=>{const end=a.ended_at??at;return end>since?s+Math.min(end,at)-Math.max(a.assigned_at,since):s},0);
  const hours=(ms:number)=>Math.round(ms/36e3)/100;
  const share=(b:number,o:number)=>o>0?Math.round(Math.min(1,b/o)*1000)/1000:null;
  const of=(pin:string,since:number):Busy=>{const o=offered(pin,since),b=busy(pin,since);return {busy_share:share(b,o),offered_slot_hours:hours(o),busy_slot_hours:hours(b)}};
  // Spells of hub.underused (free agents beside takeable backlog) until hub.used, and the free slots they told.
  const spells=['hub.underused','hub.used'];
  function idleBacklog(since:number){
   const start=db.get<{type:string,data:string}>('event',{type:oneOf(spells),ts:lt(since)},{order:[['seq','desc']],cols:['type','data']});
   let open:number|null=start?.type==='hub.underused'?since:null,free=start?.type==='hub.underused'?Number(JSON.parse(start.data).free)||0:0,ms=0,slot=0;
   const close=(to:number)=>{if(open!==null&&to>open){ms+=to-open;slot+=(to-open)*free}};
   for(const e of db.find<{ts:number,type:string,data:string}>('event',and(between('ts',since,at),{type:oneOf(spells)}),{order:'seq',cols:['ts','type','data']})){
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
  const ev=log();
  const out={since,until,repo,...one(ev,repo,since,until)};
  if(repo)return out;
  Object.assign(out,{utilization:utilization(now())});
  const projects=db.find<{full_name:string}>('projects',{active:1},{order:'full_name',cols:['full_name']})
   .map(p=>({repo:p.full_name,...one(ev,p.full_name,since,until)}));
  return {...out,projects};
 };
}
export type MetricsApi=ReturnType<typeof metrics>;
