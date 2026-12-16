import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {migrate} from './schema';
import {DAY,JOURNAL_DAYS,prune} from './retention';
import {store} from './store';
import {coordinator} from './coordinator';
import {githubApp} from './github-app';
import {branchName,marker,publisher} from './publish';
import {fakeGitHub} from './testing';

const repo='octo/project',original=`https://github.com/${repo}/pull/10`,child=`https://github.com/${repo}/pull/11`;
const patch='diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new\n';
function fixture(afterCommit?:(gh:ReturnType<typeof fakeGitHub>)=>void){
 const db=new Database(':memory:');migrate(db);
 const gh=fakeGitHub(),head=gh.addRepo(9,{id:100,full_name:repo,files:{a:'old\n'}});
 const fetch=(async(input:string,init:RequestInit={})=>{
  const r=await gh.fetch(input,init);
  if(init.method==='POST'&&input.endsWith('/git/commits'))afterCommit?.(gh);
  return r;
 }) as typeof globalThis.fetch;
 const app=githubApp({appId:1,privateKey:gh.key,fetch});
 const user={login:'kinetic[bot]',id:99};
 gh.refs.set(`${repo} ${branchName(1)}`,head);
 const items=gh.items.get(repo)!;
 items.push({number:10,title:'Original',labels:[],user,pr:{head,headRef:branchName(1)}});
 const follow={number:11,title:'Follow-up to #10',labels:[],user,body:`Follows up on #10.\n\n${marker(2)}`,
  pr:{head,headRef:branchName(2),base:branchName(1)}};
 items.push(follow);
 db.run('INSERT INTO projects(repo_id,full_name,installation_id,active,synced_at) VALUES(100,?,9,1,0)',[repo]);
 db.run(`INSERT INTO task(id,repo,kind,number,ref,target,role,title,state,patch,pull_url,published_at,created_at,ended_at) VALUES
  (1,?,'issue',6,?,'main','fix','Original','done','',?,1,1,1),
  (2,?,'pr',10,?,?,'fix','Correction','done',?,NULL,NULL,1,?)`,[repo,head,original,repo,head,branchName(1),patch,Date.now()]);
 db.run("INSERT INTO attempt(task,n,node,account,login,assigned_at,outcome) VALUES(2,1,'n',7,'alice',1,'done')");
 const restart=(delays:number[]=[])=>{const s=store(db),coord=coordinator(s);return {...publisher(s,coord,app,()=>{},{delays}),coord}};
 const receipts=()=>db.query<{data:string},[]>("SELECT data FROM event WHERE subject='2' AND type='task.published' ORDER BY seq").all().map(e=>JSON.parse(e.data));
 const writes=()=>gh.calls.filter(c=>/^(POST|PATCH|DELETE) .*\/(git\/|pulls$)/.test(c));
 return {db,gh,items,follow,restart,receipts,writes};
}

for(const posted of [false,true])test(`legacy child: recover pull receipt with comment ${posted?'already published':'outstanding'}`,async()=>{
 const {db,gh,items,follow,restart,receipts,writes}=fixture();
 try{
  if(posted){
   items[1]={...follow,state:'closed'};
   db.run("UPDATE task SET comment_url='saved',published_at=42 WHERE id=2");
  }
  const p=restart();await p.pending();
  expect(p.coord.task(2)).toMatchObject({pull_url:child,correction:null,correction_sha:null,corrected_at:null,publish_error:null});
  expect(p.coord.tasksForPull(repo,10).map(t=>t.id)).toEqual([1]);
  expect(p.coord.tasksForPull(repo,11).map(t=>t.id)).toEqual([2]);
  if(posted)expect(p.coord.task(2)).toMatchObject({comment_url:'saved',published_at:42});
  else expect(p.coord.task(2)).toMatchObject({comment_url:null,published_at:null});
  const again=restart();await again.pending();await again.republish(2,{force:true});
  expect(receipts()).toEqual([{kind:'pull_request',url:child}]);
  expect(gh.calls.filter(c=>c.startsWith('POST ')&&c.endsWith('/comments'))).toHaveLength(0);
  expect(writes()).toEqual([]);
 }finally{db.close()}
});

test('ambiguous, unmarked and transient child results fail closed; restart keeps the recovered receipt without checking comments',async()=>{
 const {db,gh,items,follow,restart,receipts,writes}=fixture();
 try{
  items.push({...follow,number:12});
  const p=restart();await p.pending();
  expect(p.coord.task(2)).toMatchObject({pull_url:null,published_at:null,publish_tries:1});
  items.pop();items[1]={...follow,body:marker(22)};
  await p.republish(2,{force:true});
  expect(p.coord.task(2)!.publish_error).toBeTruthy();
  items[1]=follow;
  gh.limits.fail={call:`GET /repos/${repo}/pulls?`,status:502,times:1};
  await p.pending();expect(p.coord.task(2)!.publish_error).toContain('502');
  expect(receipts()).toEqual([]);
  await p.pending();expect(receipts()).toEqual([{kind:'pull_request',url:child}]);
  gh.comments.set(`${repo}#10`,[{id:1,html_url:'existing',body:marker(2)}]);
  await restart().pending();
  expect(gh.calls.filter(c=>c.includes("/comments"))).toEqual([]);
  expect(receipts()).toEqual([{kind:'pull_request',url:child}]);
  expect(writes()).toEqual([]);
 }finally{db.close()}
});

test('empty lookup still allows one attributed correction, never a new child',async()=>{
 const {db,gh,items,restart,writes}=fixture();
 try{
  items.pop();const p=restart();await p.pending();await restart().pending();
  expect(p.coord.task(2)!.correction).toBe('pushed');
  expect(gh.commits.get(p.coord.task(2)!.correction_sha!)!.message).toContain('Co-authored-by: alice');
  expect(writes().filter(c=>c.startsWith('PATCH '))).toHaveLength(1);
  expect(gh.pulls).toEqual([]);
 }finally{db.close()}
});

test('startup with a saved comment is receipt-only, even after a lookup failure',async()=>{
 const {db,gh,items,restart,writes,receipts}=fixture();
 try{
  db.run("UPDATE task SET comment_url='saved',published_at=42 WHERE id=2");
  gh.limits.fail={call:`GET /repos/${repo}/pulls?`,status:502,times:1};
  await restart().pending();
  items.pop();const p=restart();await p.pending();
  expect(p.coord.task(2)).toMatchObject({published_at:42,comment_url:'saved',pull_url:null,publish_error:null});
  expect(writes()).toEqual([]);expect(receipts()).toEqual([]);
 }finally{db.close()}
});

test('a reopened writer reports its new patch without automatically pushing it',async()=>{
 const {db,items,restart,writes}=fixture();
 try{
  items.pop(); // no existing follow-up pull request
  const p=restart();
  p.coord.reopen(2);
  db.run("UPDATE task SET state='done',attempts=2,output='New output' WHERE id=2");
  await p.pending();
  await p.publish(2,'first');
  expect(writes()).toEqual([]);
  expect(db.query("SELECT json_extract(data,'$.text') AS text FROM event WHERE type='room.message' AND json_extract(data,'$.task')=2").all()).toEqual([{text:'New output'}]);
 }finally{db.close()}
});

for(const when of ['timer','restart','reopened again'] as const)test(`failed explicit correction on a reopened writer: ${when}`,async()=>{
 const {db,gh,items,restart,writes,receipts}=fixture();
 try{
  items.pop();
  db.run("UPDATE task SET published_at=42,comment_url='saved' WHERE id=2");
  const p=restart(when==='timer'?[20]:[]);
  const redo=async()=>{
   p.coord.reopen(2);
   db.run("UPDATE task SET state='done',attempts=attempts+1,ended_at=? WHERE id=2",[Date.now()]);
   await p.publish(2,'first');
  };
  await redo();
  expect(writes()).toEqual([]);
  gh.limits.fail={call:`GET /repos/${repo}/pulls?`,status:502,times:1};
  expect(await p.republish(2)).toMatchObject({published:false,error:expect.stringContaining('502')});
  if(when==='reopened again'){
   await redo();
   await restart().pending();await p.publish(2);
   expect(writes()).toEqual([]);
   expect(p.coord.task(2)!.publish_error).toContain('502');
   return;
  }
  if(when==='timer'){
   for(let i=0;i<100&&!receipts().length;i++)await Bun.sleep(10);
   await p.idle();
  }else await restart().pending();
  expect(p.coord.task(2)).toMatchObject({correction:'pushed',publish_error:null});
  await restart().pending();await p.republish(2);
  expect(receipts()).toHaveLength(1);
  expect(writes().filter(c=>c.startsWith('PATCH '))).toHaveLength(1);
  expect(db.query("SELECT seq FROM event WHERE type='room.message' AND json_extract(data,'$.task')=2").all()).toHaveLength(1);
 }finally{db.close()}
});

for(const receipt of ['legacy pull','pending correction','new correction','existing issue pull','existing issue branch','new issue pull'])test(`replacement patch retention after republish: ${receipt}`,async()=>{
 const {db,gh,items,restart,receipts}=fixture();
 try{
  const p=restart(),s=store(db),replacement=patch.replace('+new','+replacement');
  db.run('UPDATE task SET attempts=1 WHERE id=2');
  if(receipt.includes('issue'))db.run("UPDATE task SET kind='issue',target='main' WHERE id=2");
  if(!['legacy pull','existing issue pull'].includes(receipt))items.pop();
  if(receipt==='existing issue branch')gh.refs.set(`${repo} ${branchName(2)}`,p.coord.task(2)!.ref);
  if(receipt==='pending correction'){
   gh.limits.fail={call:`PATCH /repos/${repo}/git/refs/heads/`,status:502,times:1};
   await p.publish(2,'first');
   const pending=p.coord.task(2)!;
   expect(pending.correction).toBe('pending');
   gh.refs.set(`${repo} ${branchName(1)}`,pending.correction_sha!);
  }
  p.coord.reopen(2);
  const now=Date.now();
  s.write(emit=>{
   db.run("UPDATE task SET state='done',attempts=2,patch=?,ended_at=? WHERE id=2",[replacement,now]);
   emit('task.journal','2',{attempt:2,n:1,entries:['replacement']},false);
   emit('task.done','2',{attempt:2});
  });
  await p.publish(2,'first');
  await p.republish(2);
  expect(receipts()).toHaveLength(1);
  if(receipt==='pending correction')expect(p.coord.task(2)!.publish_error).toContain('prior-correction');
  else expect(p.coord.task(2)!.publish_error).toBeNull();
  prune(db,now+JOURNAL_DAYS*DAY);
  const fresh=receipt.startsWith('new');
  expect(db.query('SELECT patch,compacted FROM task WHERE id=2').get()).toEqual({patch:fresh?'':replacement,compacted:fresh?1:0});
  expect(s.since(0,1,{types:['task.journal']})[0]!.data.entries).toEqual(fresh?[]:['replacement']);
 }finally{db.close()}
});

for(const same of [false,true])test(`pending correction after restart belongs to ${same?'this':'an earlier'} attempt`,async()=>{
 const {db,gh,items,restart,writes,receipts}=fixture();
 try{
  items.pop();
  const p=restart(),s=store(db),now=Date.now(),replacement=patch.replace('+new','+replacement');
  db.run('UPDATE task SET attempts=1 WHERE id=2');
  const redo=()=>{
   p.coord.reopen(2);
   s.write(emit=>{
    db.run("UPDATE task SET state='done',attempts=2,patch=?,ended_at=? WHERE id=2",[replacement,now]);
    emit('task.done','2',{attempt:2});
   });
  };
  if(same)redo();
  gh.limits.fail={call:`PATCH /repos/${repo}/git/refs/heads/`,status:502,times:1};
  await p.republish(2);
  const saved=p.coord.task(2)!;
  expect(saved.correction).toBe('pending');
  if(!same)redo();
  const before=writes().length;
  await restart().republish(2,{force:true});
  expect(writes().slice(before)).toEqual(same?[`PATCH /repos/${repo}/git/refs/heads/${branchName(1)}`]:[]);
  expect(gh.refs.get(`${repo} ${branchName(1)}`)).toBe(same?saved.correction_sha!:saved.ref);
  expect(receipts()).toHaveLength(same?1:0);
  prune(db,now+JOURNAL_DAYS*DAY);
  expect(p.coord.task(2)!.patch).toBe(same?'':replacement);
 }finally{db.close()}
});

for(const race of ['closed','push','head','branch','repository'])test(`correction rechecks PR after preparing commit: ${race}`,async()=>{
 const {db,items,restart,writes,receipts}=fixture(gh=>{
  const item=gh.items.get(repo)![0]!;
  if(race==='closed')item.state='closed';
  if(race==='push')gh.push(repo,branchName(1),{b:'other\n'});
  if(race==='head')item.pr!.head='b'.repeat(40);
  if(race==='branch')item.pr!.headRef='feature';
  if(race==='repository')gh.installations.get(9)![0]!.id=101;
 });
 try{
  items.pop();
  const p=restart();
  await p.publish(2,'first');
  expect(writes().filter(c=>c.startsWith('PATCH '))).toEqual([]);
  expect(p.coord.task(2)).toMatchObject({correction:'skipped',correction_sha:expect.any(String),patch,corrected_at:null});
  expect(receipts()).toEqual([]);
 }finally{db.close()}
});

for(const failure of ['superseded','transport'])test(`a late ${failure} failure cannot report, skip or schedule a retry for the replacement`,async()=>{
 const {db,items,restart,writes}=fixture(()=>{
  p.coord.reopen(2);
  db.run("UPDATE task SET state='done',attempts=2,patch='replacement' WHERE id=2");
  if(failure==='transport')throw Error('response lost');
 });
 const p=restart([1000]);
 try{
  items.pop();
  await p.publish(2,'first');
  expect(p.coord.task(2)).toMatchObject({patch:'replacement',publish_error:null,publish_tries:0,correction:null,correction_sha:null});
  expect(db.query("SELECT type FROM event WHERE type IN ('room.message','task.publish_skipped','task.publish_failed')").all()).toEqual([]);
  expect(writes().filter(c=>c.startsWith('PATCH '))).toEqual([]);
 }finally{p.stop();db.close()}
});
