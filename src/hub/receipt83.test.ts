import {test,expect} from 'bun:test';
import {fakeGitHub,startHub} from './testing';

const repo='octo/project',user={id:42,login:'maintainer'};
const patch=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;

for(const [role,position] of [['review','head'],['review','ancestor'],['fix','ancestor'],['review','diverged'],['review','rewound']] as const)
test(`lost PATCH then synchronize: ${role} correction ${position}`,async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'README.md':'Hello\n','a.ts':'one\n'}});
 gh.items.get(repo)!.push({number:6,title:'Crash',labels:['kinetic:fix'],user});
 const fetch=(async(input:string,init:RequestInit={})=>{
  const response=await gh.fetch(input,init);
  return init.method==='PATCH'?Response.json({message:'Bad Gateway'},{status:502}):response;
 }) as typeof globalThis.fetch;
 // Drive retries explicitly, after the synchronize webhook.
 const h=await startHub({fake:{...gh,fetch},publish:{delays:[]}});
 try{
  await h.hub.start();
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  async function finish(patch:string){
   const a=await c.next('task.assign');
   await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Done.',patch});
   await h.hub.publish.idle();
   return Number(a.task);
  }
  const branch=`kinetic/task-${await finish(patch('a.ts','one','two'))}`,key=`${repo} ${branch}`;
  const original=gh.refs.get(key)!,pr={head:original,headRef:branch},name=`kinetic:${role}`;
  gh.items.get(repo)!.push({number:1000,title:'Fix #6',labels:[name],user:{id:99,login:'kinetic[bot]'},pr});
  await h.webhook('pull_request',gh.payload('labeled',repo,1000,{label:{name}}));
  const id=await finish(patch('README.md','Hello','Hello!')),sha=gh.refs.get(key)!;
  expect(h.hub.coord.task(id)).toMatchObject({correction:'pending',correction_sha:sha,corrected_at:null});
  if(position==='diverged')gh.refs.set(key,original);
  if(position==='ancestor'||position==='diverged')pr.head=gh.push(repo,branch,{'notes':'extra\n'});
  await h.webhook('pull_request',gh.payload('synchronize',repo,1000));
  expect(h.hub.coord.task(id)!.stale_at).not.toBeNull();
  if(position==='rewound')gh.refs.set(key,original);
  const before=gh.calls.length;
  await Promise.all([h.hub.publish.pending(),h.hub.publish.publish(id)]);
  await h.hub.publish.pending();
  expect(gh.calls.slice(before).filter(c=>/^(POST|PATCH|DELETE) \/repos\//.test(c))).toEqual([]);
  const receipts=h.db.query<{data:string},[string]>("SELECT data FROM event WHERE subject=? AND type='task.published'").all(String(id)).map(e=>JSON.parse(e.data));
  const t=h.hub.coord.task(id)!;
  if(position==='head'||position==='ancestor'){
   expect(t.correction).toBe('pushed');
   expect(t.corrected_at).not.toBeNull();
   expect(receipts).toEqual([expect.objectContaining({kind:'correction',sha,url:`https://github.com/${repo}/pull/1000/commits/${sha}`})]);
  }else{
   expect(t.corrected_at).toBeNull();
   expect(receipts).toEqual([]);
  }
 }finally{await h.stop()}
});
