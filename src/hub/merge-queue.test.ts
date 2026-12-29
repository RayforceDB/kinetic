import {expect,test} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,startHub,type StartedHub} from './testing';

// A base branch that takes changes only through GitHub's merge queue (HUB.md, item_merge): the hub puts a ready pull request in it.

const repo='octo/project',user={id:42,login:'maintainer'},head='a'.repeat(40);
const only='Repository rule violations found\n\nChanges must be made through the merge queue';
const events=(h:StartedHub,type:string)=>h.db.find<{data:string}>('event',{type},{order:'seq',cols:['data']}).map(e=>JSON.parse(e.data));

async function world(){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 gh.items.get(repo)!.push({number:6,title:'Fix the parser',labels:[],user,pr:{head,block:only}});
 gh.checkRuns.set(head,[{name:'test',status:'completed',conclusion:'success'}]);
 gh.graphql.set(`${repo}#6`,{mergeStateStatus:'CLEAN'});
 const h=await startHub({fake:gh,operators:['boss']});
 await h.hub.start();
 h.hub.settings.set(repo,'lead_merges_people_prs','on');
 const lead=createToken(h.db,'morsel',Date.now(),'lead');
 const asked=()=>gh.writes.filter(w=>w==='POST /graphql').length;
 return {gh,h,lead,asked,merge:(a:object={})=>h.tool(lead,'item_merge',{repo,number:6,sha:head,...a}) as any};
}

test('a ready pull request goes into the queue at its head, once, and its status says so',async()=>{
 const {gh,h,lead,asked,merge}=await world();
 try{
  expect(await merge()).toMatchObject({merged:false,queued:{position:1,state:'queued'},sha:null});
  expect(events(h,'action.item_queue')).toMatchObject([{number:6,position:1,by:{token:'morsel'}}]);
  expect(events(h,'action.item_merge')).toEqual([]);
  expect((await merge()).queued).toMatchObject({already:true,position:1});
  expect(asked()).toBe(1);
  expect(events(h,'action.item_queue')).toHaveLength(1);
  const s=await h.tool(lead,'pr_status',{repo,number:6}) as any;
  expect(s.ready_to_merge).toBe(false);
  expect(s.blockers).toMatchObject([{kind:'queued',detail:expect.stringContaining('position 1')}]);
 }finally{await h.stop()}
});

test('force does not go past the queue, an App without the permission is said plainly, a lost answer is read back',async()=>{
 const {gh,h,lead,asked,merge}=await world();
 try{
  await expect(merge({force:true})).rejects.toThrow('force does not go past it');
  expect(asked()).toBe(0);
  gh.queue.denied=true;
  await expect(merge()).rejects.toThrow('has no permission for it (Resource not accessible by integration)');
  expect(events(h,'action.item_queue')).toEqual([]);
  // Not let to read the queue, the rest of GitHub's verdict still counts.
  expect(await h.tool(lead,'pr_status',{repo,number:6})).toMatchObject({merge_state_status:'CLEAN',ready_to_merge:true});
  gh.queue.denied=false;gh.queue.lost=true;
  expect((await merge()).queued).toEqual({position:1,state:'queued'});
 }finally{await h.stop()}
});

test('a removal without a merge reaches the lead with GitHub\'s reason, and is not queued again; a merge says nothing here',async()=>{
 const {gh,h,lead,asked,merge}=await world();
 try{
  await merge();
  await h.tool(lead,'room_post',{room:`#${repo}/6`,text:'In the queue.'}).catch(()=>h.tool(lead,'ask',{who:'boss',room:`#${repo}/6`,text:'Fine?'}));
  const notes=()=>events(h,'room.message').filter(e=>e.from.name==='hub'&&/merge queue/.test(e.text));
  await h.webhook('pull_request',{...gh.payload('dequeued',repo,6),reason:'MERGE'});
  expect(notes()).toEqual([]);
  await h.webhook('pull_request',{...gh.payload('dequeued',repo,6),reason:'CI_FAILURE'});
  expect(notes()).toMatchObject([{mentions:['lead'],text:expect.stringContaining('ci failure')}]);
  expect(asked()).toBe(1);
 }finally{await h.stop()}
});
