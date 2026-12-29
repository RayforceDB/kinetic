import type {CheckFinding} from './pull-rounds';

export type ActionJob={id:number,checkout?:string,facts?:LogFacts};
// What the whole streamed log said about failures. complete: its end was read. truncated: the tail in
// the finding is not the whole log. Each list stops past two entries, since two already make it ambiguous.
export type LogFacts={complete:boolean,truncated:boolean,failures:string[],locations:string[],summaries:number[]};
type Graph=(query:string,variables:Record<string,unknown>)=>Promise<Record<string,any>|null>;
type Read=(path:string)=>Promise<{status:number,body:unknown}>;
const sha=(s:unknown):s is string=>typeof s==='string'&&/^[0-9a-f]{40}$/.test(s);
const id=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>0;

// actions/checkout prints the resolved commit in the job itself. The run's pull_requests
// association may have been refreshed since then. Ignore unrelated hashes and multiple checkouts.
export function checkoutCommit(start:string){
 const groups=start.split(/^##\[group\]Run actions\/checkout@\S+\s*$/m);
 if(groups.length!==2)return;
 const step=groups[1]!.split(/^##\[group\]Run /m)[0]!;
 const logs=step.split(/^\[command\](?:\S+\/)?git log -1 --format=%H\n/m);
 if(logs.length===2)return /^([a-f0-9]{40})\n/.exec(logs[1]!)?.[1];
}

// Read the actual branch tip and PR together, leaving room for commit attribution within nine reads.
const SNAPSHOT=`query ChecksTarget($owner:String!,$name:String!,$number:Int!,$merge:GitObjectID!){
 repository(owner:$owner,name:$name){
  databaseId
  pullRequest(number:$number){headRefOid baseRefName baseRef{target{oid}} changedFiles}
  object(oid:$merge){... on Commit{oid parents(first:3){nodes{oid}}}}
 }
}`;

// Rayforce's runner prints a slash-separated test name and FAIL just above the diagnostic.
// Its C fixtures use test_ followed by that full name with underscores. Keep inline diagnostics separate.
const runnerFailure=/^\s*(\w+(?:\/\w+)+)\s+FAIL\s*$/;

// The runner's last line: "=== 98 of 100 passed (0 skipped, 2 failed) in 1.0 s ===".
const runnerSummary=/\(\d+ skipped, (\d+) failed\)/;
const location=/(?:^|[\s(])([\w./-]{1,200}\.\w+):([1-9]\d{0,7})\b/g;

// Reads a log as it streams and keeps only failure facts. The partial line it holds is bounded.
export function logScanner(){
 const decoder=new TextDecoder(),failures=new Set<string>(),locations=new Set<string>(),summaries:number[]=[];
 let rest='',long=false,runner:string|undefined;
 function line(raw:string){
  const l=raw.replace(/\x1b\[[0-9;?]*[A-Za-z]/g,'').replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/,'');
  const after=runner;
  runner=runnerFailure.exec(l)?.[1];
  if(runner&&failures.size<3)failures.add(runner);
  if(after)for(const m of l.matchAll(location))if(locations.size<3)locations.add(m[1]!.replace(/^\.\//,'')+':'+m[2]);
  const n=runnerSummary.exec(l)?.[1];
  if(n&&summaries.length<3)summaries.push(Number(n));
 }
 function feed(text:string){
  const lines=(rest+text).split(/\r?\n/);
  rest=lines.pop()!;
  for(const l of lines){
   if(!long)line(l);
   long=false;
  }
  // A line this long is no runner output: skip it to its end rather than hold it.
  if(rest.length>4096){rest='';long=true}
 }
 return {
  scan(chunk:Uint8Array){feed(decoder.decode(chunk,{stream:true}))},
  facts(complete:boolean,truncated:boolean):LogFacts{
   feed(decoder.decode());
   if(rest&&!long)line(rest);
   rest='';
   return {complete,truncated,failures:[...failures],locations:[...locations],summaries:[...summaries]};
  },
 };
}

// Only one unambiguous assertion location in a failed job. Never quote arbitrary log text in a question.
// A tail cut from a longer log needs the whole log's count: one runner failure, one summary of one.
function failure(c:CheckFinding,markers:Set<string>,facts?:LogFacts){
 if(c.conclusion!=='failure')return;
 for(const f of facts?.failures??[])markers.add(f);
 let at:{path:string,line:number}|undefined,name:string|undefined;
 for(const source of [c.log,c.summary]){
  const lines=source?.split(/\r?\n/)??[];
  for(const [i,line] of lines.entries()){
   // A crash or timeout can have a FAIL marker without a source location.
   // The same test can also be repeated in the log and the check summary.
   const marker=runnerFailure.exec(line)?.[1]??/\bFAIL\s+([\w./-]+)/i.exec(line)?.[1];
   if(marker)markers.add(marker);
   if(Number(runnerSummary.exec(line)?.[1])>1)return null;
   for(const m of line.matchAll(location)){
    const path=m[1]!.replace(/^\.\//,''),n=Number(m[2]);
    if(at&&(at.path!==path||at.line!==n))return null;
    at={path,line:n};
    const runner=runnerFailure.exec(lines[i-1]??'')?.[1];
    const inline=/\bFAIL(?:ED|URE)?\s+(\w+)\s*$/i.exec(line.slice(0,m.index))?.[1];
    if(inline)markers.add(inline);
    const test=runner?'test_'+runner.replaceAll('/','_'):inline;
    if(!test)continue;
    if(name&&name!==test)return null;
    name=test;
   }
  }
 }
 const failed=facts?.summaries.filter(n=>n>0)??[];
 if(markers.size>1||facts&&(!facts.complete||facts.failures.length>1||facts.locations.length>1||failed.length>1||
  failed.some(n=>n>1)||facts.truncated&&failed[0]!==1))return null;
 if(at&&facts?.locations.length&&facts.locations[0]!==at.path+':'+at.line)return null;
 if(at&&name)return {...at,name};
}

// A hunk can change the setup while leaving the failing assertion as context. Require the named
// function, a change inside it and the exact old line. Context alone in a neighbouring test is unsafe.
function fixture(patch:unknown,at:NonNullable<ReturnType<typeof failure>>){
 if(typeof patch!=='string')return;
 for(const hunk of patch.replace(/\n$/,'').split(/(?:^|\n)@@ /).slice(1)){
  const name=matchingHunk(hunk,at);
  if(name)return name;
 }
}

function matchingHunk(hunk:string,at:NonNullable<ReturnType<typeof failure>>){
 const [header,...lines]=hunk.split('\n');
 const m=/^-([1-9]\d{0,7})(?:,(\d+))? \+([1-9]\d{0,7}|0)(?:,(\d+))? @@ (?:\w+[ \t]+)*(\w+)\([^)]*\)\s*\{\s*$/.exec(header!);
 if(!m||m[3]==='0'&&m[4]!=='0')return;
 const name=m[5]!;
 if(name!==at.name&&!(at.name.includes('_')&&!at.name.startsWith('test_')&&name.endsWith('_'+at.name)))return;
 let old=Number(m[1]),newLines=0,changed=false,found=false;
 for(const l of lines){
  if(!/^[ +-]/.test(l))return;
  if(/^[ +-]}/.test(l)&&!found)return;
  if(l[0]!==' '&&!found&&!/^.[\s]*(?:$|\/\/|\/\*|\*)/.test(l))changed=true;
  if(l[0]!=='+'){
   if(old===at.line&&/^.[ \t]*\w*assert\w*\s*\(/i.test(l))found=true;
   old++;
  }
  if(l[0]!=='-')newLines++;
 }
 if(found&&changed&&old===Number(m[1])+Number(m[2]??1)&&newLines===Number(m[4]??1))return name;
}

// null means a superseded PR. All other failures degrade to the ordinary rounds question.
// One candidate job, one attempt, a net comparison and at most four commit details. No pagination.
export async function checksUpstream(repo:string,pull:number,head:string,checks:CheckFinding[],jobs:WeakMap<CheckFinding,ActionJob>,read:Read,graphql:Graph,deadlineMs=5000){
 const actions=[];
 const names=[];
 for(const c of checks){
  const job=jobs.get(c),markers=new Set<string>();
  if(job)actions.push({...job,at:failure(c,markers,job.facts)});
  const label=c.name.replace(/[^\w .()+/-]/g,' ').slice(0,80);
  names.push(markers.size?label+' ('+[...markers].join(', ').slice(0,200)+')':label);
 }
 const failures=`\nFailed checks: ${names.join(', ')}. CI remains red. Integration is unverified.`;
 const unknown=failures+' Tested target ancestry or fixture overlap is unknown.';
 const candidate=actions.find(c=>c.at);
 if(!candidate?.at)return actions.some(c=>c.at===null)?unknown:failures;
 const {id:jobId,checkout,at}=candidate;
 let expired=false,timer:ReturnType<typeof setTimeout>;
 async function get(path:string):Promise<any>{
  if(expired)throw Error('Deadline');
  const r=await read(path);
  return r.status===200?r.body:null;
 }
 const pr=`/pulls/${pull}`,url=`https://github.com/${repo}`;
 async function snapshot(){
  if(expired)throw Error('Deadline');
  const [owner,name]=repo.split('/');
  return (await graphql(SNAPSHOT,{owner,name,number:pull,merge:checkout}))?.repository;
 }
 async function lookup(){
  if(!sha(checkout)){
   const current=(await get(pr))?.head?.sha;
   return current&&current!==head?null:unknown;
  }
  const current=await snapshot(),p=current?.pullRequest;
  if(p?.headRefOid&&p.headRefOid!==head)return null;
  const target=p?.baseRef?.target?.oid,parents=current?.object?.parents?.nodes;
  if(p?.headRefOid!==head||!sha(target)||!p.baseRefName||!id(current.databaseId)||
   current.object?.oid!==checkout||!Array.isArray(parents)||parents.length!==2||
   !sha(parents[0]?.oid)||parents[1]?.oid!==head)return unknown;
  const note=await compare(parents[0].oid,target,p.baseRefName,current.databaseId,p.changedFiles);
  const live=(await snapshot())?.pullRequest;
  if(live?.headRefOid&&live.headRefOid!==head)return null;
  if(live?.headRefOid!==head||live.baseRef?.target?.oid!==target||live.baseRefName!==p.baseRefName||
   live.changedFiles!==p.changedFiles)return unknown;
  return note;
 }
 async function compare(tested:string,target:string,ref:string,repoId:number,changed:number){
  const job=await get(`/actions/jobs/${jobId}`);
  if(job?.id!==jobId||job.head_sha!==head||job.conclusion!=='failure'||!id(job.run_id)||!id(job.run_attempt))return unknown;
  // The log prefix alone cannot exclude another checkout later in a long job.
  const steps=Array.isArray(job.steps)?job.steps.filter((s:any)=>/^Run actions\/checkout@\S+$/.test(s?.name)):[];
  if(steps.length!==1||steps[0].conclusion!=='success')return unknown;
  const run=await get(`/actions/runs/${job.run_id}/attempts/${job.run_attempt}`);
  if(run?.id!==job.run_id||run.run_attempt!==job.run_attempt||run.event!=='pull_request'||run.head_sha!==head||
   !Array.isArray(run.pull_requests)||run.pull_requests.length!==1)return unknown;
  const p=run.pull_requests[0];
  if(p?.number!==pull||p.head?.sha!==head||!sha(p.base?.sha)||p.base.ref!==ref||p.base.repo?.id!==repoId)return unknown;
  const link=`${url}/actions/runs/${job.run_id}/job/${jobId}`;
  const evidence=`${failures}\n${link} (attempt ${job.run_attempt}) checked out merge ${checkout}. Tested target ${tested}. Observed target ${target}.`;
  if(tested===target)return evidence+' No change on the target since the tested commit.';
  const path=`/compare/${tested}...${target}`,diff=await get(path);
  if(diff?.status!=='ahead'||diff.merge_base_commit?.sha!==tested||diff.base_commit?.sha!==tested||
   !Array.isArray(diff.commits)||diff.commits.length!==diff.total_commits||diff.commits.at(-1)?.sha!==target||
   !Array.isArray(diff.files)||diff.files.length>=300||diff.files.some((x:any)=>!x?.filename))return evidence+' Target ancestry or comparison is unknown.';
  const file=diff.files.find((x:any)=>x.filename===at.path||x.previous_filename===at.path);
  if(!file)return evidence+' No overlap with the failing path.';
  const name=file.status==='modified'&&fixture(file.patch,at);
  if(!name||!Number.isSafeInteger(changed)||changed<0||changed>100)return evidence+' Fixture overlap is unknown.';
  // A line in the integrated checkout is only comparable if the PR left the path alone.
  // Reserve the final PR recheck and spend at most four reads on files and commit details.
  if(diff.total_commits>(changed?3:4))return unknown;
  if(changed){
   const files=await get(pr+'/files?per_page=100');
   if(!Array.isArray(files)||files.length!==changed||files.some(x=>!x?.filename||x.filename===at.path||
    x.previous_filename===at.path||x.status==='renamed'&&!x.previous_filename))return unknown;
  }
  // A net patch excludes a reverted fix. For a longer range, require a unique identical patch.
  let correction=target;
  if(diff.total_commits>1){
   const matches=[];
   for(const c of diff.commits){
    if(!sha(c.sha))return unknown;
    const detail=await get(`/commits/${c.sha}`);
    if(detail?.sha!==c.sha||!Array.isArray(detail.files)||detail.files.length>=300)return unknown;
    if(detail.files.some((x:any)=>x.filename===at.path&&x.patch===file.patch))matches.push(c.sha);
   }
   if(matches.length!==1)return unknown;
   correction=matches[0]!;
  }
  return evidence+`\nPossible upstream correction to ${name} (${at.path}:${at.line}): ${url}/commit/${correction} (${url}${path}). Run ${name} on integration first. Investigate other failures separately.`;
 }
 try{
  // Bound the wait for the question. In-flight requests can finish, but no new reads start after expiry.
  return await Promise.race([lookup(),new Promise<string>(resolve=>{timer=setTimeout(()=>{expired=true;resolve(unknown)},deadlineMs)})]);
 }catch{return unknown}
 finally{clearTimeout(timer!)}
}
