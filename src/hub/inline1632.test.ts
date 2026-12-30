import {expect,test} from 'bun:test';
import {fakeGitHub,give,startHub} from './testing';
import {createToken} from './tokens';
import {autofill} from './autofill';

// Offline characterization. Synthetic identities, text, root id, SHA suffixes and Kinetic task.
const repo='octo/rayforce',number=1632,key=`${repo}#${number}`,url=`https://github.com/${repo}/pull/${number}`;
const author={login:'erin',id:5},reviewer={login:'carol',id:6};
const old='1928ac78'.padEnd(40,'0'),current='e30ff615'.padEnd(40,'0');
const inlineCall=`GET /repos/${repo}/pulls/${number}/comments?sort=created&direction=desc&per_page=31`;
for(const moved of [true,false])test(`Rayforce #1632: inline return, ${moved?'changed':'unchanged'} head`,async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 const pr={head:moved?old:current,headRef:'contribution'};
 gh.items.get(repo)!.push({number,title:'Contribution',labels:[],user:author,pr});
 const h=await startHub({fake:gh,autofill:false,backlog:{refreshMs:0,minMs:0}});
 try{
  h.hub.coord.defineRole('review','Review.');
  const lead=createToken(h.db,'lead',Date.now(),'lead');
  await h.hub.start();
  const bus=await h.connect(lead);
  await bus.request('subscribe',{topics:['items']});
  const request={id:6171972725,user:reviewer,state:'CHANGES_REQUESTED',commit_id:pr.head,body:'See inline.',submitted_at:'2026-12-03T14:42:00Z',html_url:`${url}#pullrequestreview-6171972725`};
  gh.reviews.set(key,[request]);
  await h.webhook('pull_request_review',gh.payload('submitted',repo,number,{sender:reviewer,review:request}));
  expect(await bus.next('event')).toMatchObject({type:'item.reviewed',data:{review:{id:request.id,state:'changes_requested',commit:pr.head}}});
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  await give(h,repo,number,'review');
  const a=await c.next('task.assign');
  await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Needs tests.\nVERDICT: changes',patch:''});
  await Bun.sleep(5); // personAfter compares local event time strictly to ended_at
  const backlog=()=>h.tool(lead,'backlog',{accounted:true});
  expect((await backlog()).accounted[0]).toMatchObject({reason:'reviewed',detail:expect.stringContaining('(changes)')});
  if(moved){
   pr.head=current;
   await h.webhook('pull_request',gh.payload('synchronize',repo,number,{sender:author}));
   expect(await bus.next('event')).toMatchObject({type:'item.updated',data:{action:'synchronize',head:current}});
  }
  const wrapper={id:6173042144,user:author,state:'COMMENTED',commit_id:current,body:'',submitted_at:'2026-12-03T15:38:26Z',html_url:`${url}#pullrequestreview-6173042144`};
  const reply={id:4787167123,commit_id:current,path:'src/a.ts',line:1,user:author,body:'Added the regression case.',in_reply_to_id:23,pull_request_review_id:wrapper.id,created_at:wrapper.submitted_at,html_url:`${url}#discussion_r4787167123`};
  gh.threads.set(key,[{id:'T',isResolved:false,isOutdated:false,path:'src/a.ts',line:1,comments:[
   {databaseId:23,body:'Add regression coverage.',author:{...reviewer,__typename:'User'},url:`${url}#discussion_r23`},
   {databaseId:reply.id,body:reply.body,author:{...author,__typename:'User'},url:reply.html_url}]}]);
  gh.inlineComments.set(key,[reply]);
  const inline=await h.webhook('pull_request_review_comment',gh.payload('created',repo,number,{sender:author,comment:reply}));
  expect(await inline.json()).toMatchObject({result:'ignored'});
  const initial=await backlog();
  if(moved)expect(initial.entries[0]).toMatchObject({step:'review',courtesy:true});
  else expect(initial.accounted[0].reason).toBe('reviewed');
  gh.reviews.get(key)!.push(wrapper);
  await h.webhook('pull_request_review',gh.payload('submitted',repo,number,{sender:author,review:wrapper}));
  const event=await bus.next('event');
  expect(event).toMatchObject({type:'item.reviewed',subject:key,data:{review:{id:wrapper.id,author:author.login,state:'commented',commit:current,excerpt:'',length:0}}});
  expect(h.db.find('event',{type:'item.commented'})).toHaveLength(0);
  const reads=()=>gh.calls.filter(c=>c.includes(`/pulls/${number}/comments`));
  expect(reads()).toEqual([]);
  const item=await h.tool(lead,'item_get',{repo,number});
  expect(reads()).toEqual([inlineCall]);
  expect(item.inline_comments).toEqual([{id:reply.id,review_id:wrapper.id,in_reply_to_id:23,author:author.login,author_id:author.id,
   url:reply.html_url,commit:current,path:reply.path,line:reply.line,created_at:reply.created_at,excerpt:reply.body,length:reply.body.length,truncated:false}]);
  expect(item.inline_comments_truncated).toBe(false);
  expect(item.comments).toEqual([]);
  expect(item.reviews.at(-1)).toMatchObject({id:wrapper.id,excerpt:'',length:0});
  const after=await backlog();
  expect(after.entries).toHaveLength(1);
  expect(after.entries[0]).toMatchObject({number,next_role:'review',people:true,step:moved?'review':'relook'});
  for(const text of [reply.body,String(reply.id)])expect(JSON.stringify([event,item.comments,item.reviews,after])).not.toContain(text);
  // Drive a single pass manually with the lead's matched snapshot, no background filler.
  const filler=autofill(h.hub.store,h.hub.coord,{items:h.hub.items,enabled:true});
  const fill=()=>filler.fill(after,()=>true,h.hub.backlog.drafted);
  const pass=await fill();
  const again=()=>h.tool(lead,'item_give',{repo,number,role:'review',why:'Check author response.'});
  if(moved){
   expect(after.entries[0]).toMatchObject({courtesy:true,since:initial.entries[0].since});
   expect(pass.opened).toMatchObject([{number,role:'review'}]);
   expect(await again()).toMatchObject({task:String(pass.opened[0]!.task),opened:false});
   expect((await fill()).opened).toEqual([]);
   const b=await c.next('task.assign');
   await c.request('task.done',{task:b.task,attempt:b.attempt,output:'Still needs tests.\nVERDICT: changes',patch:''});
   expect(await again()).toMatchObject({already:{task:String(b.task),verdict:'changes',head:current}});
   expect((await backlog()).entries).toEqual([]);
   expect(h.hub.backlog.still(after.entries,after.computed_at)).toEqual([]);
   // Negative control only: bypass capacity’s backlog.still and replay an obsolete snapshot.
   // The low-level filler alone has no same-head completed-review guard.
   expect((await fill()).opened).toMatchObject([{number,role:'review'}]);
  }else{
   expect(after.entries[0]).toMatchObject({since:event.ts,why:expect.stringContaining('erin reviewed (commented)')});
   expect(pass.left[0]).toMatchObject({not_autofilled:'lead-decides'});
   expect(await again()).toMatchObject({already:{task:String(a.task),verdict:'changes',head:current}});
   expect((await backlog()).entries[0].step).toBe('relook');
   expect(pass.opened).toEqual([]);
   const settled=await h.tool(lead,'backlog_decide',{decisions:[{repo,number,decision:'skip',why:`Read ${reply.html_url}; no new work at ${current}.`}]});
   expect(settled.decisions[0]).toMatchObject({number,next_role:'review',decision:'skip'});
   const done=await backlog();
   expect(done.entries).toEqual([]);
   expect(done.accounted[0]).toMatchObject({number,reason:'decided'});
   expect(h.hub.coord.liveTasks(repo,number)).toHaveLength(0);
   expect(h.db.find('task',{repo,number})).toHaveLength(1);
  }
  expect(gh.calls.filter(c=>/^(POST|PUT|PATCH|DELETE) \/repos\//.test(c))).toEqual([]);
 }finally{await h.stop()}
});

test('item_get: PR-only, empty, unavailable and one page of recent inline comments; no attribution by proximity',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 gh.items.get(repo)!.push({number:1,title:'Issue',labels:[],user:author},{number,title:'Contribution',labels:[],user:author,pr:{head:current}});
 const h=await startHub({fake:gh,autofill:false});
 try{
  // An operator's token: the lead gets what fits (fit.ts).
  const lead=createToken(h.db,'ops',Date.now(),'operator');
  await h.hub.start();
  const get=(n=number)=>h.tool(lead,'item_get',{repo,number:n});
  const reads=()=>gh.calls.filter(c=>/\/pulls\/\d+\/comments/.test(c));
  expect((await get(1)).inline_comments).toBeUndefined();
  expect(reads()).toEqual([]);
  const wrapper={id:42,user:author,state:'COMMENTED',body:'',submitted_at:'2026-12-03T15:38:26Z'};
  gh.reviews.set(key,[wrapper]);
  expect(await get()).toMatchObject({inline_comments:[],inline_comments_truncated:false});
  gh.limits.fail={call:inlineCall,status:503,times:1};
  expect(await get()).toMatchObject({head:{sha:current},reviews:[{id:42}],inline_comments:null,inline_comments_truncated:null});
  const all=Array.from({length:32},(_,i)=>({id:i+1,user:author,body:'x'.repeat(2500),pull_request_review_id:41,
   html_url:`${url}/files#discussion_r${i+1}`,created_at:wrapper.submitted_at}));
  gh.inlineComments.set(key,all);
  const item=await get();
  expect(item.inline_comments_truncated).toBe(true);
  expect(item.inline_comments.map((c:any)=>c.id)).toEqual(all.slice(-30).map(c=>c.id));
  expect(item.inline_comments.at(-1)).toMatchObject({review_id:41,in_reply_to_id:null,url:all[31]!.html_url,excerpt:'x'.repeat(2000),truncated:true,length:2500});
  expect(item.reviews).toEqual([{id:42,author:author.login,state:'commented',submitted_at:wrapper.submitted_at,excerpt:'',length:0,truncated:false}]);
  expect(reads()).toEqual([inlineCall,inlineCall,inlineCall]);
 }finally{await h.stop()}
});
