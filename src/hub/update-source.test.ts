import {test,expect} from 'bun:test';
import {existsSync,mkdirSync,mkdtempSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {quarantined,stageMain} from './update-source';

// Keep production endpoints closed over constants. Intercept transport only;
// real git still does the fetch, ancestry test and detached checkout.
async function fixture(check:(f:ReturnType<typeof setup>)=>Promise<void>){
 const root=mkdtempSync(join(tmpdir(),'kinetic-update-'));
 const spawn=Bun.spawn,request=globalThis.fetch;
 try{await check(setup(root))}finally{
  globalThis.fetch=request;Bun.spawn=spawn;rmSync(root,{recursive:true,force:true});
 }
}
function setup(root:string){
 const remote=join(root,'remote'),releases=join(root,'releases');
 mkdirSync(remote);
 function git(cwd:string,...args:string[]){
  const p=Bun.spawnSync(['/usr/bin/git','-c','user.name=fixture','-c','user.email=test@example.invalid',...args],
   {cwd,env:{PATH:'/usr/bin:/bin',HOME:root,GIT_CONFIG_NOSYSTEM:'1'}});
  if(p.exitCode)throw Error(p.stderr.toString());
  return p.stdout.toString().trim();
 }
 const commit=()=>{
  git(remote,'add','.');git(remote,'commit','-qm','fixture');return git(remote,'rev-parse','HEAD');
 };
 git(remote,'init','--template=','-b','main');
 writeFileSync(join(remote,'package.json'),JSON.stringify({scripts:{postinstall:'exit 1'}}));
 const current=commit();
 mkdirSync(join(remote,'src/hub'),{recursive:true});mkdirSync(join(remote,'board'));
 writeFileSync(join(remote,'src/hub/kinetic-hub.ts'),'throw Error()');
 writeFileSync(join(remote,'board/index.html'),'board');
 const head=commit(),dest=join(releases,head);
 const repo='RayforceDB/kinetic',repository={full_name:repo};
 const success={head_sha:head,status:'completed',conclusion:'success',run_attempt:2};
 const run={...success,id:72,repository,head_repository:repository,path:'.github/workflows/test.yml',event:'push',head_branch:'main'};
 const job={...success,run_id:run.id,name:'Kinetic suite'};
 const state={head,run,jobs:[job],calls:0,afterFetch:()=>{},hang:false,partial:false};
 const ctl=new AbortController();
 globalThis.fetch=(async (url:string,options:RequestInit&{proxy?:boolean})=>{
  state.calls++;
  expect(options.redirect).toBe('error');expect(options.proxy).toBe(false);
  expect(new Headers(options.headers).has('authorization')).toBe(false);
  const base=`https://api.github.com/repos/${repo}`;
  switch(url){
   case base+'/git/ref/heads/main':return Response.json({ref:'refs/heads/main',object:{type:'commit',sha:state.head}});
   case base+`/actions/workflows/test.yml/runs?event=push&branch=main&head_sha=${head}`:
    return Response.json({total_count:1,workflow_runs:[run]});
   case base+'/actions/runs/72/attempts/2/jobs?per_page=100':return Response.json({total_count:state.jobs.length,jobs:state.jobs});
   default:throw Error(`unexpected URL ${url}`);
  }
 }) as unknown as typeof fetch;
 const spawn=Bun.spawn;
 Bun.spawn=((cmd:string[],opts:NonNullable<Parameters<typeof Bun.spawn>[1]>)=>{
  expect(cmd[0]).toBe('/usr/bin/git');
  expect(opts.env?.GIT_CONFIG_NOSYSTEM).toBe('1');expect(opts.env?.GIT_CONFIG_GLOBAL).toBe('/dev/null');
  expect(opts.env?.GIT_TERMINAL_PROMPT).toBe('0');expect(opts.env?.GIT_ALLOW_PROTOCOL).toBe('https');
  expect(Object.keys(opts.env!).every(k=>/^(PATH|HOME|GIT_(CONFIG_NOSYSTEM|CONFIG_GLOBAL|ATTR_NOSYSTEM|TERMINAL_PROMPT|ALLOW_PROTOCOL|NO_REPLACE_OBJECTS))$/.test(k))).toBe(true);
  if(state.partial&&cmd.includes('status'))rmSync(join(opts.cwd as string,'board/index.html'));
  if(cmd.includes('fetch')){
   expect(cmd.slice(-2)).toEqual([`https://github.com/${repo}.git`,'refs/heads/main']);
   if(state.hang){setTimeout(()=>ctl.abort(),20);return spawn(['/bin/sleep','10'],opts)}
   cmd[cmd.length-2]=remote;
   opts.env={...opts.env,GIT_ALLOW_PROTOCOL:'file'};
   state.afterFetch();
  }
  return spawn(cmd,opts);
 }) as typeof Bun.spawn;
 return {state,root,remote,releases,head,current,dest,git,commit,ctl,stage:(from=current)=>stageMain(root,from,ctl.signal)};
}

test('stages complete detached source only; same SHA is a no-op',()=>fixture(async f=>{
 expect(await f.stage(f.head)).toBeNull();expect(existsSync(f.releases)).toBe(false);
 expect(await f.stage()).toBe(f.head);
 expect(f.git(f.dest,'rev-parse','HEAD')).toBe(f.head);
 expect(f.git(f.dest,'branch','--show-current')).toBe('');
 expect(f.git(f.dest,'status','--porcelain')).toBe('');
 expect(readdirSync(f.releases)).toEqual([f.head]);
}));
test('rejects invalid refs, stale attempts and non-green or ambiguous evidence',()=>fixture(async f=>{
 const {state,stage}=f;
 await expect(stage('main')).rejects.toThrow();expect(state.calls).toBe(0);
 state.head='../bad';await expect(stage()).rejects.toThrow('invalid main');state.head=f.head;
 for(const field of [{path:'other.yml'},{event:'pull_request'},{head_branch:'other'},{head_sha:f.current},
  {conclusion:'failure'},{status:'queued'},{head_repository:{full_name:'other'}}]){
  const saved={...state.run};Object.assign(state.run,field);
  await expect(stage()).rejects.toThrow('workflow');Object.assign(state.run,saved);
 }
 const job=state.jobs[0];
 for(const change of [{run_attempt:1},{run_id:73},{head_sha:f.current},{name:'suite'},{conclusion:'skipped'},{status:'in_progress'}]){
  state.jobs=[{...job,...change}];await expect(stage()).rejects.toThrow('suite');
 }
 state.jobs=[job,job];await expect(stage()).rejects.toThrow('suite');
 expect(existsSync(f.releases)).toBe(false);
}));
test('rechecks attempt and main before publication; cleans up on races',()=>fixture(async f=>{
 f.state.afterFetch=()=>{f.state.run.run_attempt++};
 await expect(f.stage()).rejects.toThrow('rerun');f.state.run.run_attempt=2;
 f.state.afterFetch=()=>{f.state.head=f.current};
 await expect(f.stage()).rejects.toThrow('moved');f.state.head=f.head;
 f.state.afterFetch=()=>{};
 writeFileSync(join(f.remote,'extra'),'new');f.commit();
 await expect(f.stage()).rejects.toThrow('moved during fetch');
 expect(readdirSync(f.releases)).toEqual([]);
}));
test('rejects divergent history and never trusts a partial release',()=>fixture(async f=>{
 f.git(f.remote,'checkout','-qb','side',f.current);
 writeFileSync(join(f.remote,'extra'),'side');const side=f.commit();
 await expect(f.stage(side)).rejects.toThrow('cat-file');
 f.state.partial=true;
 await expect(f.stage()).rejects.toThrow('incomplete checkout');
 expect(readdirSync(f.releases)).toEqual([]);
 f.state.partial=false;
 mkdirSync(f.dest,{recursive:true});
 await expect(f.stage()).rejects.toThrow('already exists');expect(readdirSync(f.dest)).toEqual([]);
}));
test('aborting interrupts git and removes staging directory',()=>fixture(async f=>{
 f.state.hang=true;await expect(f.stage()).rejects.toThrow();expect(readdirSync(f.releases)).toEqual([]);
}));

test('quarantine stops at main ref; manual retry still needs green evidence',()=>fixture(async f=>{
 expect(await stageMain(f.root,f.current,f.ctl.signal,f.head)).toBe(quarantined);
 expect(f.state.calls).toBe(1);
 expect(existsSync(f.releases)).toBe(false);
 f.state.run.conclusion='failure';
 await expect(f.stage()).rejects.toThrow('workflow');
 f.state.run.conclusion='success';
 expect(await f.stage()).toBe(f.head);
}));
test('a different green main stages automatically despite quarantine',()=>fixture(async f=>{
 expect(await stageMain(f.root,f.current,f.ctl.signal,'c'.repeat(40))).toBe(f.head);
 expect(f.git(f.dest,'rev-parse','HEAD')).toBe(f.head);
}));
