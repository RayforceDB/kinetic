import {test,expect} from 'bun:test';
import {fakeGitHub,shipDraft,startHub} from './testing';

const repo='octo/project',user={id:42,login:'maintainer'};
const patch=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;

for(const [role,position] of [['review','head'],['review','ancestor'],['fix','ancestor'],
 ['fix','closed-head'],['fix','merged-ancestor'],['fix','closed-unrelated'],['fix','closed-original'],
 ['review','diverged'],['review','rewound'],['review','retry-head'],['review','retry-unapplied']] as const)
test(`lost PATCH recovery: ${role} correction ${position}`,async()=>{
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
   // The issue's draft is published, then closed: a Kinetic pull request as hubs made them before drafts.
   if(await shipDraft(h,Number(a.task)))h.db.run("UPDATE draft SET state='closed'");
   return Number(a.task);
  }
  const branch=`kinetic/task-${await finish(patch('a.ts','one','two'))}`,key=`${repo} ${branch}`;
  const original=gh.refs.get(key)!,pr={head:original,headRef:branch},name=`kinetic:${role}`;
  gh.items.get(repo)!.push({number:1000,title:'Fix #6',labels:[name],user:{id:99,login:'kinetic[bot]'},pr});
  await h.webhook('pull_request',gh.payload('labeled',repo,1000,{label:{name}}));
  const change=patch('README.md','Hello','Hello!');
  let id:number;
  if(role==='review'){
   // Recreate a pre-upgrade review whose PATCH landed but lost its reply.
   const a=await c.next('task.assign'),now=Date.now();
   id=Number(a.task);
   pr.head=gh.push(repo,branch,{'README.md':'Hello!\n'});
   h.db.run("UPDATE attempt SET outcome='done',ended_at=? WHERE task=? AND n=?",[now,id,a.attempt]);
   h.db.run(`UPDATE task SET state='done',output='Done.',patch=?,ended_at=?,correction='pending',
    correction_sha=?,publish_tries=1,publish_error='Bad Gateway' WHERE id=?`,[change,now,pr.head,id]);
  }else id=await finish(change);
  const sha=gh.refs.get(key)!;
  expect(h.hub.coord.task(id)).toMatchObject({correction:'pending',correction_sha:sha,corrected_at:null});
  if(position==='retry-head'||position==='retry-unapplied'){
   // Before synchronize the task is still current. Recover a landed commit,
   // but never send a pending review's ref update, even at the original head.
   const landed=position==='retry-head';
   if(!landed)gh.refs.set(key,pr.head=original);
   const before=gh.calls.length;
   await h.hub.publish.pending();
   expect(gh.calls.slice(before).filter(c=>/^(POST|PATCH|DELETE) .*\/git\//.test(c))).toEqual([]);
   expect(h.hub.coord.task(id)).toMatchObject({patch:change,correction_sha:sha,correction:landed?'pushed':'skipped',
    corrected_at:landed?expect.any(Number):null});
   return;
  }
  const closed=position==='closed-head'||position==='merged-ancestor'||position==='closed-unrelated'||position==='closed-original';
  if(closed){
   const item=gh.items.get(repo)!.find(i=>i.number===1000)!;
   item.state='closed';
   if(position==='closed-original'){
    gh.refs.set(key,pr.head=original);
   }else if(position==='closed-unrelated'){
    // The live branch contains the correction, but the frozen PR head does not.
    pr.head=gh.push(repo,'main',{'notes':'unrelated\n'});
   }else{
    item.pr!.merged=position==='merged-ancestor';
    pr.head=item.pr!.merged?gh.push(repo,branch,{'notes':'extra\n'}):sha;
    gh.refs.delete(key);
   }
   // Cover both local knowledge of closure and discovery on the retry itself.
   if(item.pr!.merged)await h.webhook('pull_request',gh.payload('closed',repo,1000));
  }else{
   if(position==='diverged')gh.refs.set(key,original);
   if(position==='ancestor'||position==='diverged')pr.head=gh.push(repo,branch,{'notes':'extra\n'});
   await h.webhook('pull_request',gh.payload('synchronize',repo,1000));
   expect(h.hub.coord.task(id)!.stale_at).not.toBeNull();
   if(position==='rewound')gh.refs.set(key,original);
  }
  const before=gh.calls.length;
  await Promise.all([h.hub.publish.pending(),h.hub.publish.publish(id)]);
  await h.hub.publish.pending();
  expect(gh.calls.slice(before).filter(c=>/^(POST|PATCH|DELETE) \/repos\//.test(c))).toEqual([]);
  if(closed)expect(gh.calls.slice(before).filter(c=>c.includes('/git/ref/'))).toEqual([]);
  const receipts=h.db.query<{data:string},[string]>("SELECT data FROM event WHERE subject=? AND type='task.published'").all(String(id)).map(e=>JSON.parse(e.data));
  const t=h.hub.coord.task(id)!;
  if(position==='head'||position==='ancestor'||position==='closed-head'||position==='merged-ancestor'){
   expect(t.correction).toBe('pushed');
   expect(t.publish_error).toBeNull();
   expect(t.corrected_at).not.toBeNull();
   expect(receipts).toEqual([expect.objectContaining({kind:'correction',sha,url:`https://github.com/${repo}/pull/1000/commits/${sha}`})]);
  }else{
   expect(t.corrected_at).toBeNull();
   expect(receipts).toEqual([]);
  }
 }finally{await h.stop()}
});
