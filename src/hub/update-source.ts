import {lstat,mkdir,mkdtemp,rename,rm} from 'node:fs/promises';
import {join,resolve} from 'node:path';

const repo='RayforceDB/kinetic';
const api=`https://api.github.com/repos/${repo}`;
const origin=`https://github.com/${repo}.git`;
const sha=(s:unknown):s is string=>typeof s==='string'&&/^[0-9a-f]{40}$/.test(s)&&s!=='0'.repeat(40);
const id=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>0;

async function get(path:string,signal:AbortSignal){
 signal.throwIfAborted();
 const r=await fetch(api+path,{signal,redirect:'error',proxy:false,credentials:'omit',
  headers:{accept:'application/vnd.github+json','user-agent':'kinetic-hub','cache-control':'no-cache'}});
 if(r.status!==200||r.redirected)throw Error(`GitHub update check: HTTP ${r.status}`);
 return await r.json() as Record<string,unknown>;
}
async function main(signal:AbortSignal){
 const ref=await get('/git/ref/heads/main',signal);
 const obj=ref.object as {type?:unknown,sha?:unknown};
 if(ref.ref!=='refs/heads/main'||obj?.type!=='commit'||!sha(obj.sha))throw Error('invalid main ref');
 return obj.sha;
}

// Never filter by conclusion: that can hide a newer pending or failed attempt.
async function greenRun(head:string,signal:AbortSignal){
 const data=await get(`/actions/workflows/test.yml/runs?event=push&branch=main&head_sha=${head}`,signal);
 const runs=data.workflow_runs;
 if(data.total_count!==1||!Array.isArray(runs)||runs.length!==1)throw Error('missing or ambiguous main test run');
 const run=runs[0];
 if(!id(run?.id)||!id(run.run_attempt)||run.path!=='.github/workflows/test.yml'||
    run.repository?.full_name!==repo||run.head_repository?.full_name!==repo||
    run.event!=='push'||run.head_branch!=='main'||run.head_sha!==head||
    run.status!=='completed'||run.conclusion!=='success')throw Error('main test workflow not green');
 return {run:run.id,attempt:run.run_attempt};
}
async function greenSuite(head:string,run:number,attempt:number,signal:AbortSignal){
 const {jobs,total_count}=await get(`/actions/runs/${run}/attempts/${attempt}/jobs?per_page=100`,signal);
 if(!Array.isArray(jobs)||total_count!==jobs.length)throw Error('incomplete workflow jobs');
 const suite=jobs.filter(j=>j?.name==='Kinetic suite');
 const job=suite[0];
 if(suite.length!==1||job.run_id!==run||job.run_attempt!==attempt||job.head_sha!==head||
    job.status!=='completed'||job.conclusion!=='success')throw Error('main suite job not green');
}

// No ambient Git config, helpers, hooks, proxies, tokens or SSH. Kill transport
// helpers with their parent on cancellation; never forward their diagnostics.
async function git(cwd:string,signal:AbortSignal,...args:string[]){
 signal.throwIfAborted();
 const child=Bun.spawn(['/usr/bin/git','-c','core.hooksPath=/dev/null','-c','http.followRedirects=false',
  '-c','credential.helper=','-c','fetch.fsckObjects=true',...args],{
  cwd,detached:true,stdin:'ignore',stdout:'pipe',stderr:'ignore',
  env:{PATH:'/usr/bin:/bin',HOME:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',
   GIT_ATTR_NOSYSTEM:'1',GIT_TERMINAL_PROMPT:'0',GIT_ALLOW_PROTOCOL:'https',GIT_NO_REPLACE_OBJECTS:'1'},
 });
 const stop=()=>{try{process.kill(-child.pid,'SIGKILL')}catch{child.kill('SIGKILL')}};
 signal.addEventListener('abort',stop,{once:true});
 try{
  const [code,out]=await Promise.all([child.exited,child.stdout.text()]);
  signal.throwIfAborted();
  if(code!==0)throw Error(`update git ${args[0]} failed`);
  return out.trimEnd();
 }finally{signal.removeEventListener('abort',stop)}
}

async function checkout(dir:string,current:string,head:string,signal:AbortSignal){
 const run=(...args:string[])=>git(dir,signal,...args);
 await run('init','--template=','--initial-branch=main');
 await run('fetch','--no-tags','--no-recurse-submodules',origin,'refs/heads/main');
 if(await run('rev-parse','--verify','FETCH_HEAD')!==head)throw Error('main moved during fetch');
 if(await run('cat-file','-t',current)!=='commit')throw Error('invalid current commit');
 await run('merge-base','--is-ancestor',current,head);
 // Kinetic source is self-contained. No links out of the release or gitlinks
 // requiring a second, unverified fetch.
 const tree=await run('ls-tree','-rz',head);
 if(tree.split('\0').some(entry=>entry&&!/^100(644|755) blob /.test(entry)))throw Error('unsupported source tree');
 await run('checkout','--detach','--no-recurse-submodules',head);
 if(await run('rev-parse','HEAD')!==head||await run('status','--porcelain','--ignored'))throw Error('incomplete checkout');
 for(const path of ['package.json','src/hub/kinetic-hub.ts','board/index.html']){
  const file=await lstat(join(dir,path));
  if(!file.isFile()||!file.size)throw Error(`invalid release file: ${path}`);
 }
}

export const quarantined=Symbol('quarantined main');

/** Stage only. Never run source, install dependencies, or modify an existing release. */
export async function stageMain(root:string,current:string,signal:AbortSignal,skip:string|null=null):Promise<string|null|typeof quarantined>{
 if(!sha(current))throw Error('expected full current commit');
 signal=AbortSignal.any([signal,AbortSignal.timeout(120_000)]);
 const head=await main(signal);
 signal.throwIfAborted();
 if(head===current)return null;
 if(head===skip)return quarantined;
 const {run,attempt}=await greenRun(head,signal);
 await greenSuite(head,run,attempt,signal);
 const releases=resolve(root,'releases'),dest=join(releases,head);
 await mkdir(releases,{recursive:true,mode:0o700});
 if(!(await lstat(releases)).isDirectory())throw Error('invalid releases directory');
 const dir=await mkdtemp(join(releases,'.stage-'));
 try{
  await checkout(dir,current,head,signal);
  const latest=await greenRun(head,signal);
  if(latest.run!==run||latest.attempt!==attempt)throw Error('main workflow rerun');
  if(await main(signal)!==head)throw Error('main moved while staging');
  const exists=await lstat(dest).catch(e=>{if(e.code!=='ENOENT')throw e});
  if(exists)throw Error('release already exists');
  signal.throwIfAborted();
  await rename(dir,dest);
  return head;
 }catch(e){await rm(dir,{recursive:true,force:true});throw e}
}
