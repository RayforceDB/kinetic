import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {generateKeyPairSync} from 'node:crypto';
import {githubApp} from './github-app';
import {runIntake} from './intake';
import {initProjects} from './registry';

const pem=generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({format:'pem',type:'pkcs1'}).toString();
const BASE='a'.repeat(40);
const diff='diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-a\n+b\n';
const PROJECT={id:10,full_name:'octo/proj'};

type PR={number:number,head:string,draft?:boolean,author?:number,baseRepo?:{id:number,full_name:string,private:boolean},headRepo?:{private:boolean}|null,patch?:string};

function fakeGitHub(prs:PR[]){
 const calls:{path:string,accept:string,auth:string}[]=[];
 const broken=new Set<string>();
 const pull=(p:PR)=>({number:p.number,state:'open',draft:p.draft??false,user:{id:p.author??501,login:'author'},
  changed_files:1,additions:1,deletions:1,
  base:{sha:BASE,repo:p.baseRepo??{...PROJECT,private:false}},
  head:{sha:p.head,repo:p.headRepo===undefined?{full_name:'fork/proj',private:false}:p.headRepo}});
 const fetch=(async(url:string,init:RequestInit)=>{
  const h=init.headers as Record<string,string>;
  const path=String(url).replace('https://api.github.com','');
  calls.push({path,accept:h.Accept!,auth:h.Authorization!});
  if(init.method==='POST'&&path==='/app/installations/7/access_tokens')
   return Response.json({token:'ghs_installation_secret',expires_at:new Date(Date.now()+3600_000).toISOString()},{status:201});
  if(h.Authorization!=='token ghs_installation_secret')return Response.json({message:'Bad credentials'},{status:401});
  for(const b of broken)if(path.startsWith(b))return Response.json({message:'Server Error'},{status:502});
  if(path==='/repos/octo/proj/issues?labels=kinetic&state=open&per_page=100&page=1')
   return Response.json([...prs.map(p=>({number:p.number,pull_request:{url:'x'}})),{number:99,title:'an issue, not a PR'}]);
  const m=/^\/repos\/octo\/proj\/(?:pulls\/(\d+)|compare\/(\w+)\.\.\.(\w+))$/.exec(path);
  if(m?.[1]){const p=prs.find(p=>p.number===Number(m[1]));if(p)return Response.json(pull(p))}
  if(m?.[3]){const p=prs.find(p=>p.head===m[3]);if(p)return new Response(p.patch??diff)}
  // The file inventory GitHub reports, read for patches over 64 KiB.
  const files=/^\/repos\/octo\/proj\/pulls\/(\d+)\/files\?per_page=100&page=1$/.exec(path);
  if(files)return Response.json([{status:'modified',filename:'a',additions:1,deletions:1}]);
  return Response.json({message:'Not Found'},{status:404});
 }) as unknown as typeof globalThis.fetch;
 return {fetch,calls,broken,prs};
}

function setup(prs:PR[]){
 const db=new Database(':memory:');
 initProjects(db);
 db.run('INSERT INTO projects VALUES (?,?,?,1,0)',[PROJECT.id,PROJECT.full_name,7]);
 db.run("INSERT INTO projects VALUES (11,'octo/archived',7,0,0)");
 const gh=fakeGitHub(prs);
 const app=githubApp({appId:1,privateKey:pem,fetch:gh.fetch});
 return {db,gh,app};
}
const head=(c:string)=>c.repeat(40);

test('labelled, ready, public PRs become review work credited to their authors',async()=>{
 const {db,gh,app}=setup([
  {number:1,head:head('b'),author:501},
  {number:2,head:head('c'),draft:true},
  {number:3,head:head('d'),headRepo:null},
  {number:4,head:head('e'),headRepo:{private:true}},
  {number:5,head:head('f'),baseRepo:{id:66,full_name:'someone/else',private:false}},
  {number:6,head:'1'.repeat(40),patch:diff.replace('+b\n','+'+'x'.repeat(70000)+'\n')},
  {number:7,head:'2'.repeat(40),patch:diff+'Binary files a/x and b/x differ\n'},
  {number:8,head:'3'.repeat(40),author:777},
  {number:9,head:'4'.repeat(40),patch:diff.replace('+b\n','+'+'x'.repeat(2200000)+'\n')},
 ]);
 gh.broken.add('/repos/octo/proj/compare/'+BASE+'...'+'3'.repeat(40));
 const summary=await runIntake(db,app,1000);
 expect(summary).toEqual({projects:1,seen:9,added:2,existing:0,skipped:6,failed:1,
  errors:['octo/proj#8: GitHub response 502 for /repos/octo/proj/compare/'+BASE+'...'+'3'.repeat(40)]});
 // A patch over 64 KiB is reviewed in steps instead of skipped.
 expect(db.query('SELECT repo,number,base,head,role,author_id,state,steps FROM work').all()).toEqual([
  {repo:'octo/proj',number:1,base:BASE,head:head('b'),role:'review',author_id:501,state:'open',steps:1},
  {repo:'octo/proj',number:6,base:BASE,head:'1'.repeat(40),role:'review',author_id:501,state:'open',steps:3},
 ]);
 expect(db.query('SELECT source FROM work WHERE number=1').get()).toEqual({source:diff});
 expect(db.query('SELECT repo,number,head,reason,at FROM intake_skips ORDER BY number').all()).toEqual([
  {repo:'octo/proj',number:7,head:'2'.repeat(40),reason:'unsupported-patch',at:1000},
  {repo:'octo/proj',number:9,head:'4'.repeat(40),reason:'oversize',at:1000},
 ]);
 // Inactive projects are not read; every read is installation-authenticated.
 expect(gh.calls.some(c=>c.path.includes('octo/archived'))).toBe(false);
 for(const c of gh.calls.filter(c=>!c.path.startsWith('/app/')))expect(c.auth).toBe('token ghs_installation_secret');
 expect(gh.calls.find(c=>c.path.includes('/compare/'))!.accept).toBe('application/vnd.github.diff');
 expect(JSON.stringify(summary)).not.toContain('ghs_');
});

test('repeat runs neither refetch known heads nor duplicate work, and a new head supersedes',async()=>{
 const {db,gh,app}=setup([{number:1,head:head('b')},{number:6,head:'1'.repeat(40),patch:diff+'x'.repeat(70000)}]);
 expect(await runIntake(db,app,1000)).toMatchObject({seen:2,added:1,existing:0,skipped:1,failed:0});
 const compares=()=>gh.calls.filter(c=>c.path.includes('/compare/')).length;
 const before=compares();
 expect(await runIntake(db,app,2000)).toMatchObject({seen:2,added:0,existing:1,skipped:1,failed:0});
 expect(compares()).toBe(before);
 // The author pushes: the new head is queued and supersedes the open work.
 gh.prs[0]!.head=head('c');
 expect(await runIntake(db,app,3000)).toMatchObject({added:1,existing:0});
 expect(db.query('SELECT head,state FROM work ORDER BY key').values()).toEqual([[head('b'),'superseded'],[head('c'),'open']]);
});

test('a project that cannot be read is counted and the run continues',async()=>{
 const {db,gh,app}=setup([{number:1,head:head('b')}]);
 db.run("INSERT INTO projects VALUES (12,'octo/aaa-first',7,1,0)");
 gh.broken.add('/repos/octo/aaa-first/');
 const summary=await runIntake(db,app,1000);
 expect(summary).toMatchObject({projects:2,seen:1,added:1,failed:1});
 expect(summary.errors[0]).toStartWith('octo/aaa-first: GitHub response 502');
});
