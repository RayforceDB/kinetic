import {expect,test} from 'bun:test';
import {fakeGitHub,give,startHub} from './testing';

const repo='octo/project',a='a'.repeat(40),b='b'.repeat(40),c='c'.repeat(40);
// Seed the finished task and publication receipt directly: intake must also handle old rows,
// independently of what the publisher now does with a review's patch. every: the role is asked for at
// every new head, as a persistent kinetic label did before 1.5.0 and a rule on pull_request.synchronize
// does now (labels ask for nothing).
async function setup(role:string,every=true){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 const pr={head:a,headRef:'feature'};
 gh.items.get(repo)!.push({number:5,title:'Feature',labels:[],user:{id:42,login:'alice'},pr});
 const h=await startHub({fake:gh});
 if(!h.hub.coord.role(role,repo))h.hub.coord.defineRole(role,'Check it.');
 await h.hub.start();
 if(every)h.hub.rules.define('every-head',{on:['pull_request.synchronize'],roles:[{role}]});
 const finish=(ref:string,patch:string,correction:string|null=null,sha:string|null=null,verdict:string|null=null)=>{
  const {id}=h.hub.coord.open({repo,kind:'pr',number:5,role,ref,title:'Feature'});
  // A pushed receipt lands after the result it publishes (publish.ts), as a real one does.
  h.db.run("UPDATE task SET state='done',patch=?,correction=?,correction_sha=?,verdict=?,ended_at=1,corrected_at=CASE WHEN ?='pushed' THEN 2 END WHERE id=?",
   [patch,correction,sha,verdict,correction,id]);
  return id;
 };
 const sync=async(head:string)=>{
  pr.head=head;
  expect((await h.webhook('pull_request',gh.payload('synchronize',repo,5))).status).toBe(200);
 };
 const heads=()=>h.db.query('SELECT ref FROM task WHERE number=5 ORDER BY id').all().map(row=>(row as {ref:string}).ref);
 // Asked for again by a person (the board's give), at the pull request's head.
 const reassign=()=>give(h,repo,5,role);
 return {h,pr,finish,sync,heads,reassign};
}

test('a review asked for at every head survives a stray patch, redelivery and subsequent pushes',async()=>{
 const {h,finish,sync,heads,pr}=await setup('review');
 try{
  finish(a,'stray patch','skipped');
  await sync(b);await sync(b);
  expect(heads()).toEqual([a,b]);
  finish(b,'');
  pr.head=c;
  // Start-up replays a push it missed on a pull request Kinetic worked on, so the rule opens the review;
  // the push's webhook arriving after it opens nothing twice.
  await h.hub.github!.reconcileProject(repo);
  expect(heads()).toEqual([a,b,c]);
  await sync(c);
  expect(heads()).toEqual([a,b,c]);
  await sync(c);
  expect(heads()).toEqual([a,b,c]);
 }finally{await h.stop()}
});

test('a writer does not trigger itself on its correction, but an empty patch is not a write',async()=>{
 const {h,finish,sync,heads}=await setup('fix');
 try{
  finish(a,'');await sync(b);
  expect(heads()).toEqual([a,b]);
  finish(b,'patch','pushed',c);
  h.hub.rules.define('gate',{on:['pull_request.synchronize'],roles:[{role:'fix'}]});
  await sync(c);await h.hub.github!.reconcileProject(repo);
  expect(heads()).toEqual([a,b]);
  expect((await h.hub.prs.get(repo,5,true)).missing_roles).toEqual([]);
 }finally{await h.stop()}
});

test('a review asked for at every head runs on its own correction and on an unrelated push',async()=>{
 const {h,finish,sync,heads}=await setup('review');
 try{
  finish(a,'patch','pushed',b,'approve');await sync(b);
  expect(heads()).toEqual([a,b]);
  finish(b,'');await sync(c);
  expect(heads()).toEqual([a,b,c]);
 }finally{await h.stop()}
});

test('an audit rule requires a fresh verdict, not approval of the patch it just pushed',async()=>{
 const {h,finish,sync,heads,pr}=await setup('audit-api',false);
 try{
  h.hub.rules.define('gate',{on:['pull_request.synchronize'],roles:[{role:'audit-api'}]});
  const id=finish(a,'patch','pushed',b,'approve');
  pr.head=b;
  const status=()=>h.hub.prs.get(repo,5,true);
  expect((await status()).missing_roles).toEqual(['audit-api']);
  await sync(b);await sync(b);
  expect(h.hub.coord.task(id)!.stale_at).not.toBeNull();
  expect(heads()).toEqual([a,b]);
  expect((await status()).missing_roles).toEqual(['audit-api']);
  finish(b,'',null,null,'approve');
  expect((await status()).missing_roles).toEqual([]);
 }finally{await h.stop()}
});

test('a custom role giving a verdict cannot approve its own correction',async()=>{
 const {h,finish,sync,heads}=await setup('quality');
 try{
  finish(a,'patch','pushed',b,'approve');
  await sync(b);
  expect(heads()).toEqual([a,b]);
  expect((await h.hub.prs.get(repo,5,true)).roles.some(r=>r.current&&r.verdict==='approve')).toBe(false);
 }finally{await h.stop()}
});

for(const role of ['refactor','perf'])for(const verdict of ['comment','approve','changes'])
test(`${role}: ${verdict} does not replay a correction or become a current verdict`,async()=>{
 const {h,finish,sync,heads,reassign}=await setup(role);
 try{
  const id=finish(a,'patch','pushed',b,verdict);
  h.db.run("UPDATE task SET changed=1,patch='',compacted=1 WHERE id=?",[id]);
  await sync(b); // the every-head rule alone
  expect(heads()).toEqual([a]);
  h.hub.rules.define('gate',{on:'pull_request.synchronize',roles:[{role}]});
  await sync(b);await h.hub.github!.reconcileProject(repo);
  expect(heads()).toEqual([a]);
  expect(h.hub.coord.task(id)!.stale_at).toBeNull();
  const status=await h.hub.prs.get(repo,5,true);
  expect(status.missing_roles).toEqual([]);
  expect(status.required_roles).toContain(role);
  expect(status.blockers.filter(x=>x.kind.startsWith('verdict-'))).toEqual([]);
  expect(status.roles[0]).toMatchObject({writer_credit_at:b,ref:a,current:false,stale:true});
  await reassign();
  expect(heads()).toEqual([a,b]);
  await sync(c);
  expect(heads()).toEqual([a,b,c]);
 }finally{await h.stop()}
});

for(const role of ['quality','verify','benchmark','perf-review','docs-audit','custom-gate'])
test(`${role}: correction cannot satisfy a fresh rule pass`,async()=>{
 const {h,finish,sync,heads,pr}=await setup(role,false);
 try{
  h.hub.rules.define('gate',{on:'pull_request.synchronize',roles:[{role}]});
  const id=finish(a,'patch','pushed',b,role==='custom-gate'?null:'approve');
  pr.head=b;
  expect((await h.hub.prs.get(repo,5,true)).missing_roles).toEqual([role]);
  await sync(b);await sync(b);
  expect(h.hub.coord.task(id)!.stale_at).not.toBeNull();
  expect(heads()).toEqual([a,b]);
  expect((await h.hub.prs.get(repo,5,true)).missing_roles).toEqual([role]);
 }finally{await h.stop()}
});

for(const receipt of ['pending','pushed','skipped','stale',null])
test(`writer rule: matching SHA with ${receipt} receipt`,async()=>{
 const {h,finish,sync,heads}=await setup('fix',false);
 try{
  h.hub.rules.define('gate',{on:'pull_request.synchronize',roles:[{role:'fix'}]});
  const id=finish(a,'patch',receipt==='stale'?'pushed':receipt,b,'approve');
  if(receipt==='stale')h.db.run('UPDATE task SET stale_at=1 WHERE id=?',[id]);
  await sync(b);await sync(b);
  const reserved=receipt==='pending'||receipt==='pushed';
  expect(heads()).toEqual(reserved?[a]:[a,b]);
  expect(h.hub.coord.task(id)!.stale_at===null).toBe(reserved);
  const status=()=>h.hub.prs.get(repo,5,true);
  const before=await status();
  expect(before.missing_roles).toEqual(receipt==='pushed'?[]:['fix']);
  expect(before.roles[0]!.writer_credit_at).toBe(receipt==='pushed'?b:undefined);
  if(receipt==='pending'){
   h.db.run("UPDATE task SET correction='pushed',corrected_at=2 WHERE id=?",[id]);
   await sync(b);
   expect(heads()).toEqual([a]);
   expect((await status()).missing_roles).toEqual([]);
  }else if(!reserved){
   finish(b,'');
   expect((await status()).missing_roles).toEqual([]);
  }
 }finally{await h.stop()}
});

for(const outcome of ['VERDICT: changes','no verdict'])
test(`a reopened writer whose new attempt ends with ${outcome} loses its earlier push's credit`,async()=>{
 const {h,finish,heads,pr}=await setup('fix',false);
 try{
  h.hub.rules.define('gate',{on:'pull_request.synchronize',roles:[{role:'fix'}]});
  const id=finish(a,'patch','pushed',b);
  // Reopened and finished again before synchronize arrives: attempt 1's receipt is kept, but it is not this result's.
  h.db.run("UPDATE task SET ended_at=3,verdict=?,patch='',changed=0 WHERE id=?",[outcome==='no verdict'?null:'changes',id]);
  pr.head=b;
  const s=await h.hub.prs.get(repo,5,true);
  expect(heads()).toEqual([a]);
  expect(s.roles[0]!.writer_credit_at).toBeUndefined();
  expect(s.missing_roles).toEqual(['fix']);
  expect(s.ready_to_merge).toBe(false);
 }finally{await h.stop()}
});
