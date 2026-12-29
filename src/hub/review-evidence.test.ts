import {expect,test} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,startHub,type StartedHub} from './testing';

// A merge needs every review of the pull request read (HUB.md, Pull request status; prs.ts, allReviews): what GitHub refused,
// cut short or garbled is no approval, on any page, for pr_status and for the hub's own merge (automerge) alike.

const repo='octo/project',n=40,head='a'.repeat(40),carol={id:43,login:'carol'},dave={id:44,login:'dave'};
const events=(h:StartedHub,type:string)=>h.db.find<{data:string}>('event',{type},{order:'seq',cols:['data']}).map(e=>JSON.parse(e.data));
const review=(id:number,user:{id:number,login:string}|null,state:string)=>({id,user:user as any,state,body:'',submitted_at:new Date(Date.UTC(2026,11,1)+id*1000).toISOString(),commit_id:head});
// So many comments of carol's, then these.
const after=(count:number,...rest:ReturnType<typeof review>[])=>[...Array.from({length:count},(_,i)=>review(i+1,carol,'COMMENTED')),...rest];
const next=(url:URL)=>({Link:`<${url.origin}${url.pathname}?per_page=100&page=${Number(url.searchParams.get('page')??1)+1}>; rel="next"`});

// A green pull request of Kinetic's own in a project with automerge on. answer: what GitHub says of a page of its reviews, when
// not what it has.
async function world(){
 const gh=fakeGitHub(),k=`${repo}#${n}`;
 gh.addRepo(9,{id:100,full_name:repo});
 gh.items.get(repo)!.push({number:n,title:'Fix #6',labels:[],user:{id:99,login:'kinetic[bot]'},pr:{head,headRef:'kinetic/task-77',mergeableState:'clean'}});
 gh.checkRuns.set(head,[{name:'ci',status:'completed',conclusion:'success'}]);
 for(const who of [carol,dave])gh.permissions.set(`${repo} ${who.login}`,'write');
 const net:{answer:((page:number,url:URL)=>Response|null)|null}={answer:null},real=gh.fetch;
 gh.fetch=(async(input:any,init:any={})=>{
  const r=await real(input,init),url=new URL(String(input));
  if((init.method??'GET')!=='GET'||url.pathname!==`/repos/${repo}/pulls/${n}/reviews`)return r;
  return net.answer?.(Number(url.searchParams.get('page')??1),url)??r;
 }) as typeof gh.fetch;
 const h=await startHub({fake:gh,operators:['boss'],prStatus:{delayMs:0}});
 await h.hub.start();
 const op=createToken(h.db,'ops',Date.now(),'operator');
 await h.tool(op,'project_set',{repo,automerge:'kinetic'});
 const w={gh,net,h,
  reviews:(...all:ReturnType<typeof review>[])=>{gh.reviews.set(k,all)},
  add:(x:ReturnType<typeof review>)=>{gh.reviews.set(k,[...gh.reviews.get(k)??[],x])},
  merges:()=>gh.calls.filter(c=>c.startsWith(`PUT /repos/${repo}/pulls/${n}/merge`)).length,
  async idle(){for(let i=0;i<4;i++){await h.hub.prs.idle();await h.hub.pipeline.idle()}},
  // One status check as a webhook starts it, auto-merge asked by itself too, and what pr_status then says.
  async look(){
   await h.hub.prs.check(repo,n);await w.idle();
   await h.hub.pipeline.automerge(repo,n);await w.idle();
   return h.hub.prs.get(repo,n,true);
  }};
 return w;
}
type World=Awaited<ReturnType<typeof world>>;
const run=(name:string,f:(w:World)=>Promise<void>)=>test(name,async()=>{const w=await world();try{await f(w)}finally{await w.h.stop()}});
const unread=(s:any)=>{
 expect(s).toMatchObject({ready_to_merge:false,reviews:{unread:true}});
 expect(s.blockers.find((b:any)=>b.kind==='mergeability-unknown')?.detail).toContain('did not give all of its reviews');
};

run('a readable pull request with nothing against it is merged by the hub, once',async w=>{
 expect((await w.look()).reviews).toEqual({state:'none',reviews:[]});
 await w.look();
 expect(w.merges()).toBe(1);
});

const bad:Record<string,(url:URL)=>Response>={
 'a 403':()=>Response.json({message:'Resource not accessible by integration'},{status:403}),
 'a 500':()=>Response.json({message:'Server Error'},{status:500}),
 'no list':()=>Response.json({message:'try later'}),
 'no JSON':()=>new Response('<html>'),
 'a review without a state':()=>Response.json([{id:900,user:carol,commit_id:head}]),
 'a state GitHub does not have':()=>Response.json([{...review(900,carol,'LGTM')}]),
 // Its text would be a state GitHub has: what is no string is none (String(['APPROVED']) reads 'APPROVED').
 'a state that is a list':()=>Response.json([{...review(900,carol,'APPROVED'),state:['APPROVED']}]),
 'a state that is an object':()=>Response.json([{...review(900,carol,'APPROVED'),state:{toString:'APPROVED'}}]),
 'a review without its author':()=>Response.json([{...review(900,carol,'COMMENTED'),user:{}}]),
};
for(const [what,answer] of Object.entries(bad))for(const page of [1,2])
 run(`${what} for page ${page} of the reviews: neither ready nor merged, over a change request or over nothing; read whole and approved since, merged once`,async w=>{
  w.net.answer=(p,url)=>p===page?answer(url):null;
  // Nothing against it that the hub can see, then a change request on the page it cannot.
  w.reviews(...after(page===1?0:100));
  unread(await w.look());
  w.add(review(500,dave,'CHANGES_REQUESTED'));
  unread(await w.look());
  expect(w.merges()).toBe(0);
  // Readable: the request itself stands in the way, until its author approves.
  w.net.answer=null;
  const s=await w.look();
  expect(s).toMatchObject({ready_to_merge:false,reviews:{state:'changes_requested'}});
  expect(s.reviews.unread).toBeUndefined();
  expect(s.blockers.map(b=>b.kind)).toEqual(['changes-requested']);
  expect(w.merges()).toBe(0);
  // The approval unread is none either.
  w.add(review(501,dave,'APPROVED'));
  w.net.answer=(p,url)=>p===page?answer(url):null;
  unread(await w.look());
  expect([w.merges(),events(w.h,'action.automerge')]).toEqual([0,[]]);
  w.net.answer=null;
  await w.look();
  await w.look();
  expect(w.merges()).toBe(1);
  expect(events(w.h,'action.automerge')).toEqual([expect.objectContaining({number:n,head,method:'squash'})]);
 });

run('a change request on page two or three blocks the merge, and an approval after it clears it',async w=>{
 w.reviews(...after(100,review(101,dave,'CHANGES_REQUESTED')));
 for(const more of [0,120]){
  if(more)w.reviews(...after(220,review(221,dave,'CHANGES_REQUESTED')));
  const s=await w.look();
  expect(s.ready_to_merge).toBe(false);
  expect(s.blockers).toEqual([{kind:'changes-requested',detail:'changes requested on GitHub by dave, not approved by them since'}]);
  expect(w.merges()).toBe(0);
 }
 w.add(review(222,dave,'APPROVED'));
 await w.look();
 expect(w.merges()).toBe(1);
});

run('a page cut short that GitHub says goes on, one given twice and a list without an end are not taken for all reviews',async w=>{
 // Fewer than asked for, with a next page: the request is there.
 w.reviews(...after(100,review(101,dave,'CHANGES_REQUESTED')));
 w.net.answer=(p,url)=>p===1?Response.json(after(60),{headers:next(url)}):null;
 const s=await w.look();
 unread(s);
 expect(s.blockers.map(b=>b.kind).sort()).toEqual(['changes-requested','mergeability-unknown']);
 // The next page fails: known to be missing.
 w.net.answer=(p,url)=>p===1?Response.json(after(60),{headers:next(url)}):bad['a 500']!(url);
 unread(await w.look());
 // Page one again for page two, once and for ever.
 w.net.answer=p=>p>1?Response.json(after(100)):null;
 unread(await w.look());
 const from=w.gh.calls.length;
 w.net.answer=(p,url)=>Response.json(Array.from({length:100},(_,i)=>review(p*1000+i,carol,'COMMENTED')),{headers:next(url)});
 unread(await w.look());
 expect(w.gh.calls.slice(from).filter(c=>c.includes('/reviews')).length).toBeLessThan(200);
 expect(w.merges()).toBe(0);
});

// The page GitHub cut short, how many of its reviews it gave, how many there are, and which one is dave's request: always in
// the part left out, as the next page starts where the whole one would have ended. Every page after it reads as it should.
for(const [page,given,total,at] of [[1,60,100,61],[1,60,100,100],[1,60,130,61],[1,60,130,80],[1,60,250,100],[2,60,250,161],[1,0,130,1],[2,0,250,101],[2,0,250,200]] as const)
 run(`page ${page} of ${total} reviews with ${given||'none'} of its hundred: the change request ${at} it left out stops the merge, however whole the pages after it, until all are read and it is approved`,async w=>{
  const all=after(total).map(r=>r.id===at?review(at,dave,'CHANGES_REQUESTED'):r);
  w.reviews(...all);
  w.net.answer=(p,url)=>p===page?Response.json(all.slice((page-1)*100,(page-1)*100+given),{headers:next(url)}):null;
  const from=w.gh.calls.length;
  const seen=[await w.look(),await w.look()];
  expect([w.merges(),events(w.h,'action.automerge')]).toEqual([0,[]]);
  seen.forEach(unread);
  // The pages after it are read all the same, for what they show.
  if(total>page*100)expect(w.gh.calls.slice(from).some(c=>c.includes(`/pulls/${n}/reviews?`)&&c.includes(`&page=${page+1}`))).toBe(true);
  w.net.answer=null;
  const s=await w.look();
  expect(s.reviews.unread).toBeUndefined();
  expect(s.blockers.map(b=>b.kind)).toEqual(['changes-requested']);
  expect(w.merges()).toBe(0);
  w.add(review(total+1,dave,'APPROVED'));
  await w.look();
  await w.look();
  expect(w.merges()).toBe(1);
 });

// Every full page names the next one, as GitHub's do, and the one named comes back empty and names none: the reviews it was
// to give, dave's request among them, are missing.
for(const [page,total,at] of [[2,130,101],[2,130,130],[3,230,201],[3,230,230]] as const)
 run(`page ${page} of ${total} reviews, named by the page before it, comes back empty: the change request ${at} it left out stops the hub's merge and the lead's, until all are read and it is approved`,async w=>{
  const all=after(total).map(r=>r.id===at?review(at,dave,'CHANGES_REQUESTED'):r);
  let hidden=true;
  w.reviews(...all);
  w.net.answer=(p,url)=>p===page&&hidden?Response.json([]):
   w.gh.reviews.get(`${repo}#${n}`)!.length>p*100?Response.json(w.gh.reviews.get(`${repo}#${n}`)!.slice((p-1)*100,p*100),{headers:next(url)}):null;
  const from=w.gh.calls.length;
  const seen=[await w.look(),await w.look()];
  await expect(w.h.hub.prs.forMerge(repo,n)).rejects.toThrow('Cannot verify all reviews for self-merge');
  expect(w.gh.calls.slice(from).filter(c=>/^(PUT|POST|PATCH|DELETE) \/repos\//.test(c))).toEqual([]);
  expect(events(w.h,'action.automerge')).toEqual([]);
  seen.forEach(unread);
  hidden=false;
  const s=await w.look();
  expect(s.reviews.unread).toBeUndefined();
  expect(s.blockers.map(b=>b.kind)).toEqual(['changes-requested']);
  expect(w.merges()).toBe(0);
  w.add(review(total+1,dave,'APPROVED'));
  await w.look();
  await w.look();
  expect(w.merges()).toBe(1);
 });

// The next page named as GitHub does, only while there is one: an empty first page and a full last one end the list.
for(const total of [0,1,99,100,101,200,230,300])run(`all ${total} reviews read whole, each page naming the next while there is one: merged once`,async w=>{
 const all=after(total);
 w.reviews(...all);
 w.net.answer=(p,url)=>total>p*100?Response.json(all.slice((p-1)*100,p*100),{headers:next(url)}):null;
 const s=await w.look();
 await w.look();
 expect(s.reviews.unread).toBeUndefined();
 expect(w.merges()).toBe(1);
});

for(const total of [99,100,101,200,250])run(`all ${total} reviews read whole, none against it: merged once`,async w=>{
 w.reviews(...after(total));
 const s=await w.look();
 await w.look();
 expect(s.reviews.unread).toBeUndefined();
 expect(w.merges()).toBe(1);
});

run('a request the hub did read still counts while a later page is unread, and a deleted account\'s review is no unread one',async w=>{
 w.reviews(review(1,dave,'CHANGES_REQUESTED'),...after(100).map(r=>({...r,id:r.id+1})));
 w.net.answer=(p,url)=>p===2?bad['a 403']!(url):null;
 const s=await w.look();
 unread(s);
 expect(s.blockers.map(b=>b.kind)).toContain('changes-requested');
 w.net.answer=null;
 w.reviews(review(1,null,'COMMENTED'));
 await w.look();
 expect(w.merges()).toBe(1);
});

run('the check before a lead\'s own merge refuses reviews it cannot read whole, and a hundred or more as before',async w=>{
 await w.h.tool(createToken(w.h.db,'ops2',Date.now(),'operator'),'project_set',{repo,automerge:'off'});
 expect((await w.h.hub.prs.forMerge(repo,n)).ready_to_merge).toBe(true);
 for(const answer of Object.values(bad)){
  w.net.answer=(_,url)=>answer(url);
  await expect(w.h.hub.prs.forMerge(repo,n)).rejects.toThrow('Cannot verify all reviews for self-merge');
 }
 // Fewer than a hundred given in all, and more left out of the first page.
 w.net.answer=(p,url)=>p===1?Response.json(after(60),{headers:next(url)}):Response.json([]);
 await expect(w.h.hub.prs.forMerge(repo,n)).rejects.toThrow('Cannot verify all reviews for self-merge');
 w.net.answer=null;
 w.reviews(...after(100));
 await expect(w.h.hub.prs.forMerge(repo,n)).rejects.toThrow('Cannot verify all reviews for self-merge');
});
