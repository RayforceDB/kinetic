import {withAddition} from '../shared/role-adds';
import {test,expect} from 'bun:test';
import {codes} from '../shared/bus';
import {createToken} from './tokens';
import {fakeGitHub,give,startHub,type StartedHub} from './testing';
import {quiet} from './project-items';

// What a brain sees and does (HUB.md, The brain): every issue and pull request of
// the projects as item.* events, what became of Kinetic's pull requests as
// result.* events, and the tools to read items, give them to agents, comment,
// and define roles per project.

const repo='octo/project',other='octo/other';
const user={id:42,login:'maintainer'};
const events=(h:StartedHub,type:string)=>h.db.find<{subject:string,data:string,public:number}>('event',{type},{order:'seq',cols:['seq','subject','data','public']})
 .map(e=>({subject:e.subject,public:e.public,...JSON.parse(e.data)}));
const result=async(r:Response)=>((await r.json()) as any).result;

async function world(){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 gh.addRepo(9,{id:101,full_name:other});
 gh.items.get(repo)!.push(
  {number:3,title:'Parser hangs on empty input',body:'Steps:\n'+'x'.repeat(3000),labels:['bug'],user},
  {number:4,title:'Add a streaming API',labels:[],user,pr:{head:'d'.repeat(40),headRef:'stream'}},
  {number:5,title:'Docs typo',labels:['kinetic:fix'],user},
 );
 const h=await startHub({fake:gh,operators:['boss']});
 await h.hub.start();
 // Docs typo was given to fix on the board (its kinetic:fix label is from before 1.5.0 and asks for nothing).
 await give(h,repo,5);
 return {gh,h};
}

test('every issue and pull request becomes a private item event, labelled or not',async()=>{
 const {gh,h}=await world();
 try{
  const sender={login:'alice'};
  // An unlabelled issue is opened, edited, labelled with something else, commented on and closed.
  expect(await result(await h.webhook('issues',gh.payload('opened',repo,3,{sender})))).toBe('ignored');
  const [opened]=events(h,'item.opened');
  expect(opened).toEqual({subject:`${repo}#3`,public:0,repo,number:3,kind:'issue',title:'Parser hangs on empty input',author:'maintainer',labels:['bug'],state:'open',
   url:`https://github.com/${repo}/issues/3`,action:'opened',by:'alice',body:{excerpt:expect.any(String),truncated:true,length:3007}});
  expect(opened.body.excerpt.length).toBe(1000);
  await h.webhook('issues',gh.payload('edited',repo,3,{sender,changes:{title:{from:'Parser hangs'}}}));
  expect(events(h,'item.updated').at(-1)).toMatchObject({action:'edited',changes:['title'],number:3});
  gh.items.get(repo)![0]!.labels.push('help wanted');
  await h.webhook('issues',gh.payload('labeled',repo,3,{sender,label:{name:'help wanted'}}));
  expect(events(h,'item.updated').at(-1)).toMatchObject({action:'labeled',label:'help wanted',labels:['bug','help wanted']});
  const issue=(gh.payload('opened',repo,3) as any).issue;
  await h.webhook('issue_comment',{action:'created',repository:{id:100,full_name:repo,private:false},installation:{id:9},sender,issue,
   comment:{id:77,user:{login:'alice'},body:'Same here, @bob. '+'y'.repeat(1200),html_url:`https://github.com/${repo}/issues/3#issuecomment-77`}});
  expect(events(h,'item.commented')).toEqual([expect.objectContaining({subject:`${repo}#3`,public:0,kind:'issue',action:'created',
   comment:{id:77,author:'alice',excerpt:expect.stringMatching(/^Same here, @bob\. y+$/),truncated:true,length:1217,url:`https://github.com/${repo}/issues/3#issuecomment-77`,kinetic:false}})]);
  gh.items.get(repo)![0]!.state='closed';
  await h.webhook('issues',{...gh.payload('closed',repo,3,{sender}),issue:{...issue,state:'closed',state_reason:'completed'}});
  expect(events(h,'item.closed')).toEqual([expect.objectContaining({number:3,state:'closed',action:'closed',reason:'completed'})]);
  // A pull request: opened, pushed to, review requested, reviewed, checks finished.
  await h.webhook('pull_request',gh.payload('opened',repo,4,{sender}));
  expect(events(h,'item.opened').at(-1)).toMatchObject({subject:`${repo}#4`,kind:'pr',merged:false,draft:false,head:'d'.repeat(40),base:'main',url:`https://github.com/${repo}/pull/4`});
  gh.items.get(repo)![1]!.pr!.head='e'.repeat(40);
  await h.webhook('pull_request',gh.payload('synchronize',repo,4,{sender}));
  expect(events(h,'item.updated').at(-1)).toMatchObject({action:'synchronize',head:'e'.repeat(40)});
  await h.webhook('pull_request',gh.payload('review_requested',repo,4,{sender,requested_reviewer:{login:'carol'}}));
  expect(events(h,'item.updated').at(-1)).toMatchObject({action:'review_requested',reviewer:'carol'});
  const pr=(gh.payload('opened',repo,4) as any).pull_request;
  await h.webhook('pull_request_review',{action:'submitted',repository:{id:100,full_name:repo,private:false},installation:{id:9},sender:{login:'carol'},pull_request:pr,
   review:{id:5,user:{login:'carol'},state:'CHANGES_REQUESTED',body:'Needs tests.',html_url:`https://github.com/${repo}/pull/4#pullrequestreview-5`}});
  expect(events(h,'item.reviewed')).toEqual([expect.objectContaining({subject:`${repo}#4`,kind:'pr',by:'carol',review:expect.objectContaining({author:'carol',state:'changes_requested',excerpt:'Needs tests.'})})]);
  await h.webhook('pull_request',{...gh.payload('opened',repo,4),action:'assigned'});
  expect(events(h,'item.updated').length).toBe(4);
  // Checks: a suite names its pull requests; a commit status is matched by head.
  const suite=(conclusion:string,slug:string)=>({action:'completed',repository:{id:100,full_name:repo,private:false},installation:{id:9},
   check_suite:{head_sha:'e'.repeat(40),conclusion,app:{slug},pull_requests:[{number:4,base:{repo:{full_name:repo}}}]}});
  await h.webhook('check_suite',suite('success','github-actions'));
  expect(events(h,'item.checks').at(-1)).toMatchObject({subject:`${repo}#4`,title:'Add a streaming API',check:{name:'github-actions',conclusion:'success',sha:'e'.repeat(40),source:'check_suite'},checks:'success',failing:[]});
  await h.webhook('status',{repository:{id:100,full_name:repo,private:false},installation:{id:9},sha:'e'.repeat(40),state:'failure',context:'ci/lint',target_url:'https://ci.example/9'});
  expect(events(h,'item.checks').at(-1)).toMatchObject({check:{name:'ci/lint',conclusion:'failure',url:'https://ci.example/9',source:'status'},checks:'failure',failing:['ci/lint']});
  await h.webhook('status',{repository:{id:100,full_name:repo,private:false},installation:{id:9},sha:'e'.repeat(40),state:'pending',context:'ci/lint'});
  expect(events(h,'item.checks').length).toBe(2);
  // A status on a commit no pull request has: GitHub is asked, and nothing is recorded.
  await h.webhook('status',{repository:{id:100,full_name:repo,private:false},installation:{id:9},sha:'f'.repeat(40),state:'success',context:'ci'});
  expect(gh.calls).toContain(`GET /repos/${repo}/commits/${'f'.repeat(40)}/pulls`);
  expect(events(h,'item.checks').length).toBe(2);
  // Item events are private: nobody without a token or an operator's sign-in sees or subscribes to them.
  const anon=await h.board();
  await expect(anon.request('subscribe',{topics:['items']})).rejects.toMatchObject({code:codes.denied});
  const stranger=await h.board(h.signIn('stranger',5));
  await expect(stranger.request('subscribe',{topics:['items','results']})).rejects.toMatchObject({code:codes.denied});
  await anon.request('subscribe',{topics:['public'],since:0});
  const op=await h.board(h.signIn('boss',1));
  await op.request('subscribe',{topics:['items'],since:0});
  const brain=await h.connect(createToken(h.db,'morsel',Date.now(),'brain'));
  expect(await brain.request('subscribe',{topics:['items','results'],since:0})).toMatchObject({replayed:11});
  await Bun.sleep(30);
  expect(anon.seen('event').filter((e:any)=>e.type.startsWith('item.'))).toEqual([]);
  expect(op.seen('event').map((e:any)=>e.type)).toContain('item.reviewed');
  // Live, too.
  await h.webhook('issues',gh.payload('opened',repo,5,{sender}));
  expect((await brain.next('event')).type).toBe('item.opened');
 }finally{await h.stop()}
});

test('outcome of Kinetic\'s own pull requests: merged, closed, reviewed and checked, kept on the task',async()=>{
 const {gh,h}=await world();
 try{
  const fix=h.hub.coord.liveTasks(repo,5)[0]!;
  // Kinetic opened pull request 60 for task fix, and 61 for another.
  gh.items.get(repo)!.push({number:60,title:'Fix #5: Docs typo',labels:[],user:{id:1,login:'kinetic[bot]'},pr:{head:'a'.repeat(40),headRef:`kinetic/task-${fix.id}`}},
   {number:61,title:'Fix #3',labels:[],user:{id:1,login:'kinetic[bot]'},pr:{head:'b'.repeat(40)}});
  h.db.update('task',{id:fix.id},{state:'done',pull_url:`https://github.com/${repo}/pull/60`});
  const second=h.hub.coord.open({repo,kind:'issue',number:3,ref:'c'.repeat(40),role:'fix',title:'Parser'}).id;
  h.db.update('task',{id:second},{state:'done',pull_url:`https://github.com/${repo}/pull/61`});
  const brain=await h.connect(h.token('brain'));
  await brain.request('subscribe',{topics:['results'],since:h.hub.store.head()});
  const pr=(gh.payload('opened',repo,60) as any).pull_request;
  await h.webhook('pull_request_review',{action:'submitted',repository:{id:100,full_name:repo,private:false},installation:{id:9},sender:{login:'maintainer'},pull_request:pr,
   review:{id:8,user:{login:'maintainer'},state:'APPROVED',body:'',html_url:'https://github.com/x'}});
  expect(await brain.next('event')).toMatchObject({type:'result.reviewed',subject:String(fix.id),data:{task:String(fix.id),repo,number:60,role:'fix',item:5,item_kind:'issue',
   url:`https://github.com/${repo}/pull/60`,review:{author:'maintainer',state:'approved'}}});
  await h.webhook('check_suite',{action:'completed',repository:{id:100,full_name:repo,private:false},installation:{id:9},
   check_suite:{head_sha:'a'.repeat(40),conclusion:'failure',app:{slug:'github-actions'},pull_requests:[{number:60}]}});
  expect(await brain.next('event')).toMatchObject({type:'result.checks',data:{task:String(fix.id),number:60,check:{name:'github-actions',conclusion:'failure'},checks:'failure',failing:['github-actions']}});
  gh.items.get(repo)!.find(i=>i.number===60)!.pr!.merged=true;
  gh.items.get(repo)!.find(i=>i.number===60)!.state='closed';
  await h.webhook('pull_request',gh.payload('closed',repo,60,{sender:{login:'maintainer'}}));
  expect(await brain.next('event')).toMatchObject({type:'result.merged',subject:String(fix.id),data:{task:String(fix.id),number:60,item:5,by:'maintainer'}});
  expect(events(h,'item.closed').at(-1)).toMatchObject({number:60,merged:true});
  gh.items.get(repo)!.find(i=>i.number===61)!.state='closed';
  await h.webhook('pull_request',gh.payload('closed',repo,61));
  expect(await brain.next('event')).toMatchObject({type:'result.closed',subject:String(second),data:{number:61,item:3}});
  expect(events(h,'result.merged')[0].public).toBe(0);
  // Kept on the task: the REST API, MCP and the board show it.
  expect(h.hub.coord.task(fix.id)).toMatchObject({merged_at:expect.any(Number),closed_at:null,review_state:'approved'});
  const work=(await (await fetch(h.url+'/api/v1/work')).json() as any).items;
  expect(work.find((w:any)=>w.id===fix.id).outcome).toEqual({state:'merged',merged_at:expect.any(Number),closed_at:null,review:'approved',checks:'failure',failing:['github-actions']});
  expect(work.find((w:any)=>w.id===second).outcome).toMatchObject({state:'closed',review:null,checks:null});
  const anon=await (await h.board()).request('task.get',{task:String(fix.id)});
  expect(anon.task.outcome).toMatchObject({state:'merged',review:'approved'});
  expect(anon.timeline.filter((e:any)=>e.type.startsWith('result.'))).toEqual([]);
  const view=await (await h.board(h.signIn('boss',1))).request('task.get',{task:String(fix.id)});
  expect(view.timeline.map((e:any)=>e.type)).toEqual(expect.arrayContaining(['result.merged','result.reviewed','result.checks']));
 }finally{await h.stop()}
});

test('MCP: project_items, item_get, item_give with a pending priority and a note, item_withdraw, item_comment',async()=>{
 const {gh,h}=await world();
 try{
  const brain=createToken(h.db,'morsel',Date.now(),'brain');
  gh.comments.set(`${repo}#4`,[{id:1,body:'First!',html_url:'https://github.com/c/1'},{id:2,body:'Second.',html_url:'https://github.com/c/2'}]);
  gh.files.set(`${repo}#4`,[{filename:'src/stream.ts',status:'added',additions:3,deletions:0},{filename:'README.md',status:'modified',additions:0,deletions:1}]);
  gh.reviews.set(`${repo}#4`,[{id:1,user:{login:'carol'},state:'COMMENTED',body:'Why not a generator?',submitted_at:'2026-12-01T00:00:00Z'}]);
  gh.checkRuns.set('d'.repeat(40),[{name:'test',status:'completed',conclusion:'success'},{name:'lint',status:'in_progress',conclusion:null}]);
  gh.statuses.set('d'.repeat(40),[{context:'ci/legacy',state:'failure'}]);
  // project_items: every open item, filtered.
  const all=await h.tool(brain,'project_items',{repo});
  expect(all.items.map((i:any)=>i.number)).toEqual([3,4,5]);
  expect(all.items.find((i:any)=>i.number===5).tasks).toEqual([expect.objectContaining({role:'fix',state:'open'})]);
  expect((await h.tool(brain,'project_items',{repo,kind:'pr'})).items.map((i:any)=>i.number)).toEqual([4]);
  expect((await h.tool(brain,'project_items',{repo,live:false})).items.map((i:any)=>i.number)).toEqual([3,4]);
  expect((await h.tool(brain,'project_items',{repo,live:true})).items.map((i:any)=>i.number)).toEqual([5]);
  gh.items.get(repo)!.push({number:8,title:'Old',labels:[],user,state:'closed'});
  expect((await h.tool(brain,'project_items',{repo,state:'closed'})).items.map((i:any)=>[i.number,i.state])).toEqual([[8,'closed']]);
  await expect(h.tool(brain,'project_items',{repo:'nobody/here'})).rejects.toThrow('not a project on this hub');
  // item_get: an issue and a pull request whole.
  const issue=await h.tool(brain,'item_get',{repo,number:3});
  expect(issue).toMatchObject({repo,number:3,kind:'issue',state:'open',author:'maintainer',labels:['bug'],comments_total:0,comments:[],tasks:[]});
  expect(issue.body.length).toBe(3007);
  const pull=await h.tool(brain,'item_get',{repo,number:4});
  expect(pull).toMatchObject({kind:'pr',draft:false,merged:false,mergeable:true,head:{ref:'stream',sha:'d'.repeat(40)},base:{ref:'main'},diff:{additions:3,deletions:1,changed_files:2},
   files:[{path:'src/stream.ts',status:'added',additions:3,deletions:0},{path:'README.md',status:'modified',additions:0,deletions:1}],
   reviews:[{author:'carol',state:'commented',excerpt:'Why not a generator?'}],
   comments:[{id:1,body:'First!'},{id:2,body:'Second.'}],comments_total:2,
   checks:{sha:'d'.repeat(40),state:'pending',failing:['ci/legacy']}});
  expect(pull.checks.runs.map((r:any)=>[r.name,r.conclusion])).toEqual([['test','success'],['lint',null],['ci/legacy','failure']]);
  await expect(h.tool(brain,'item_get',{repo,number:99})).rejects.toThrow('No item #99');
  // item_give: the hub opens the task itself, with the priority asked for; only the public note goes to GitHub.
  const writes=()=>gh.calls.filter(c=>/^(POST|PATCH|PUT|DELETE) \/repos\//.test(c));
  let before=writes().length;
  const given=await h.tool(brain,'item_give',{why:'Asked for in #lobby.',repo,number:3,role:'fix',priority:9,note:'Reproducible and small: @team/core @a @b @c @d please look.'});
  const opened=h.hub.coord.liveTasks(repo,3)[0]!;
  expect(given).toMatchObject({repo,number:3,kind:'issue',role:'fix',task:String(opened.id),opened:true,priority:{value:9,task:String(opened.id)},comment_url:expect.stringContaining('issuecomment')});
  expect(given.label).toBeUndefined();
  expect(writes().slice(before)).toEqual([`POST /repos/${repo}/issues/3/comments`]);
  expect(gh.items.get(repo)![0]!.labels).toEqual(['bug']);
  const note=gh.comments.get(`${repo}#3`)!.at(-1)!.body;
  expect(note).toContain("Posted by Kinetic's coordinator");
  expect(note).not.toMatch(/@team\/core|@a\b/);
  expect(opened.priority).toBe(9);
  expect(h.db.get('task',{id:opened.id},{cols:['origin']})).toEqual({origin:'lead'});
  expect(events(h,'task.prioritized').at(-1)).toEqual({subject:String(opened.id),public:1,priority:9});
  expect(h.db.find('pending_priority')).toEqual([]);
  expect(events(h,'action.item_give').at(-1)).toMatchObject({subject:`${repo}#3`,role:'fix',priority:9,task:String(opened.id),opened:true,origin:'lead',by:{token:'morsel',scope:'lead'}});
  // Giving it again while the task is live: the same task, the priority applies at once.
  expect(await h.tool(brain,'item_give',{why:'Asked for in #lobby.',repo,number:3,role:'fix',priority:2})).toMatchObject({task:String(opened.id),opened:false,priority:{value:2,task:String(opened.id)}});
  expect(h.hub.coord.task(opened.id)!.priority).toBe(2);
  // Work done: giving it again opens a new task, with no write to GitHub.
  h.db.update('task',{id:opened.id},{state:'done'});
  before=writes().length;
  const again=await h.tool(brain,'item_give',{why:'Asked for in #lobby.',repo,number:3,role:'fix'});
  expect(again).toMatchObject({opened:true});
  expect(Number(again.task)).toBeGreaterThan(opened.id);
  expect(writes().slice(before)).toEqual([]);
  // An operator token's give is the operator's.
  const op=h.token('op');
  const byOp=await h.tool(op,'item_give',{repo,number:4,role:'review'});
  expect(h.db.get('task',{id:Number(byOp.task)},{cols:['origin']})).toEqual({origin:'operator'});
  // Useful errors.
  await expect(h.tool(brain,'item_give',{why:'Asked for in #lobby.',repo,number:3,role:'nope'})).rejects.toThrow(`No role nope for ${repo}`);
  await expect(h.tool(brain,'item_give',{why:'Asked for in #lobby.',repo,number:8,role:'fix'})).rejects.toThrow('is closed');
  await expect(h.tool(brain,'item_give',{why:'Asked for in #lobby.',repo,number:99,role:'fix'})).rejects.toThrow('No item #99');
  await expect(h.tool(brain,'item_give',{why:'Asked for in #lobby.',repo:'bad',number:3,role:'fix'})).rejects.toThrow('repo is OWNER/NAME');
  await expect(h.tool(brain,'item_give',{why:'Asked for in #lobby.',repo,number:3,role:'fix',priority:1.5})).rejects.toThrow('priority');
  // item_withdraw: cancels one role's live task, or all of them, on the hub; nothing goes to GitHub.
  await h.tool(op,'item_give',{repo,number:4,role:'fix'});
  before=writes().length;
  expect(await h.tool(brain,'item_withdraw',{repo,number:4,role:'review'})).toEqual({repo,number:4,cancelled:[byOp.task]});
  expect(h.hub.coord.liveTasks(repo,4).map(t=>t.role)).toEqual(['fix']);
  expect(await h.tool(brain,'item_withdraw',{repo,number:4})).toMatchObject({repo,number:4,cancelled:[expect.any(String)]});
  expect(h.hub.coord.liveTasks(repo,4)).toEqual([]);
  expect(await h.tool(brain,'item_withdraw',{repo,number:4})).toEqual({repo,number:4,cancelled:[]});
  expect(writes().slice(before)).toEqual([]);
  expect(events(h,'action.item_withdraw').length).toBe(3);
  // item_comment: as the App, signed, mass mentions neutralised.
  const posted=await h.tool(brain,'item_comment',{repo,number:4,text:'Thanks @carol, see #3. <!-- hidden -->'});
  expect(posted).toMatchObject({repo,number:4,url:expect.stringContaining('issuecomment')});
  expect(gh.comments.get(`${repo}#4`)!.at(-1)!.body).toBe("Thanks @carol, see #3.  hidden \n\n<sub>Posted by Kinetic's coordinator for this hub.</sub>");
  await expect(h.tool(brain,'item_comment',{repo,number:4,text:' '})).rejects.toThrow('text is 1 to');
  // The App's own comment comes back as an item event marked kinetic, so the brain can tell.
  const c=gh.comments.get(`${repo}#4`)!.at(-1)! as any;
  await h.webhook('issue_comment',{action:'created',repository:{id:100,full_name:repo,private:false},installation:{id:9},issue:{...(gh.payload('opened',repo,3) as any).issue,number:4,pull_request:{}},comment:{...c,user:{login:'kinetic[bot]'}}});
  expect(events(h,'item.commented').at(-1)).toMatchObject({kind:'pr',comment:{kinetic:true}});
 }finally{await h.stop()}
});

test('MCP: item_merge merges through the App, refusing drafts, conflicts, moved heads and unfinished checks, and deletes Kinetic\'s branch',async()=>{
 const {gh,h}=await world();
 try{
  const brain=createToken(h.db,'morsel',Date.now(),'brain');
  // These are people's pull requests: this project lets the lead merge and close them (lead_merges_people_prs).
  h.hub.settings.set(repo,'lead_merges_people_prs','on');
  const ok='a'.repeat(40),bot={id:7,login:'kinetic[bot]'};
  gh.items.get(repo)!.push(
   {number:6,title:'Fix the parser',labels:['kinetic:fix'],user:bot,pr:{head:ok,headRef:'kinetic/task-7'}},
   {number:7,title:'WIP',labels:[],user,pr:{head:'b'.repeat(40),draft:true}},
   {number:9,title:'Conflicts',labels:[],user,pr:{head:'c'.repeat(40),mergeable:false}},
   {number:10,title:'Needs a review',labels:[],user,pr:{head:ok,block:'At least 1 approving review is required by reviewers with write access.'}},
  );
  gh.refs.set(`${repo} kinetic/task-7`,ok);
  gh.checkRuns.set(ok,[{name:'test',status:'completed',conclusion:'success'}]);
  gh.checkRuns.set('d'.repeat(40),[{name:'test',status:'completed',conclusion:'success'},{name:'lint',status:'in_progress',conclusion:null}]);
  gh.statuses.set('d'.repeat(40),[{context:'ci/legacy',state:'failure'}]);
  // Checks not finished, or failing: refused with the summary, unless forced.
  await expect(h.tool(brain,'item_merge',{repo,number:4})).rejects.toThrow(`${repo}#4 is not ready: checks failing: ci/legacy; pending: lint. Wait for them, or pass force: true`);
  // Refusals before GitHub is asked.
  await expect(h.tool(brain,'item_merge',{repo,number:7})).rejects.toThrow('is a draft');
  await expect(h.tool(brain,'item_merge',{repo,number:9})).rejects.toThrow('conflicts with its base branch');
  await expect(h.tool(brain,'item_merge',{repo,number:3})).rejects.toThrow(`${repo}#3 is an issue, not a pull request`);
  await expect(h.tool(brain,'item_merge',{repo,number:99})).rejects.toThrow(`No pull request #99 in ${repo}`);
  await expect(h.tool(brain,'item_merge',{repo,number:6,sha:'e'.repeat(40)})).rejects.toThrow(`moved: its head is ${ok}`);
  await expect(h.tool(brain,'item_merge',{repo,number:6,method:'octopus'})).rejects.toThrow();
  // GitHub's own refusal (branch protection) comes back with its status and message.
  await expect(h.tool(brain,'item_merge',{repo,number:10})).rejects.toThrow(`${repo}#10 was not merged: GitHub answered 405: At least 1 approving review is required`);
  expect(gh.calls.filter(c=>c.startsWith('PUT')).length).toBe(1);
  // Kinetic's pull request, checks green: squashed by default, its branch deleted, the action recorded.
  const calls=gh.calls.length;
  const merged=await h.tool(brain,'item_merge',{repo,number:6,sha:ok,title:'Fix the parser (#6)'});
  expect(merged).toMatchObject({repo,number:6,merged:true,method:'squash',message:'Pull Request successfully merged',branch_deleted:'kinetic/task-7',checks:{state:'success'}});
  expect(merged.sha).toMatch(/^[0-9a-f]{40}$/);
  expect(gh.calls.slice(calls).filter(c=>!c.startsWith('GET'))).toEqual([`PUT /repos/${repo}/pulls/6/merge`,`DELETE /repos/${repo}/git/refs/heads/kinetic/task-7`]);
  expect(gh.refs.has(`${repo} kinetic/task-7`)).toBe(false);
  expect(events(h,'action.item_merge')).toEqual([{subject:`${repo}#6`,public:0,repo,number:6,kind:'pr',method:'squash',sha:merged.sha,branch_deleted:'kinetic/task-7',by:{token:'morsel',scope:'lead'}}]);
  await expect(h.tool(brain,'item_merge',{repo,number:6})).rejects.toThrow('is already merged');
  // Forced past its checks, as the owner said; someone else's branch stays.
  const forced=await h.tool(brain,'item_merge',{repo,number:4,force:true,method:'merge'});
  expect(forced).toMatchObject({merged:true,method:'merge',forced:true,checks:{state:'pending',failing:['ci/legacy']}});
  expect(forced.branch_deleted).toBeUndefined();
  // The repository's allowed methods decide the default; a method it forbids is refused.
  const r=gh.installations.get(9)!.find(r=>r.full_name===other)!;
  r.allow={squash:false};r.required=['test'];
  h.hub.settings.set(other,'lead_merges_people_prs','on');
  gh.items.get(other)!.push({number:1,title:'A',labels:[],user,pr:{head:'f'.repeat(40)}},{number:2,title:'B',labels:[],user,pr:{head:'1'.repeat(40)}});
  // Only the required checks count: lint is still running, test passed.
  gh.checkRuns.set('f'.repeat(40),[{name:'test',status:'completed',conclusion:'success'},{name:'lint',status:'in_progress',conclusion:null}]);
  await expect(h.tool(brain,'item_merge',{repo:other,number:1,method:'squash'})).rejects.toThrow(`${other} does not allow squash merges; it allows merge, rebase`);
  expect(await h.tool(brain,'item_merge',{repo:other,number:1})).toMatchObject({merged:true,method:'merge'});
  // A required check that has not reported is pending.
  await expect(h.tool(brain,'item_merge',{repo:other,number:2})).rejects.toThrow('required checks pending: test');
 }finally{await h.stop()}
});

test('MCP: item_close, item_reopen, item_review, item_labels and item_update_branch through the App, each recorded',async()=>{
 const {gh,h}=await world();
 try{
  const brain=createToken(h.db,'morsel',Date.now(),'brain'),op=createToken(h.db,'anna');
  h.hub.settings.set(repo,'lead_merges_people_prs','on');
  const bot={id:7,login:'kinetic[bot]'};
  gh.items.get(repo)!.push({number:6,title:'Kinetic fix',labels:[],user:bot,pr:{head:'a'.repeat(40),headRef:'kinetic/task-7'}},{number:9,title:'Conflicts',labels:[],user,pr:{head:'c'.repeat(40),mergeable:false}});
  // Close with a reason, posted first; then reopen.
  const closed=await h.tool(brain,'item_close',{repo,number:3,comment:'Duplicate of #5.'});
  expect(closed).toMatchObject({repo,number:3,kind:'issue',state:'closed',comment_url:expect.stringContaining('issuecomment')});
  expect(gh.items.get(repo)![0]!.state).toBe('closed');
  expect(gh.comments.get(`${repo}#3`)!.at(-1)!.body).toStartWith('Duplicate of #5.');
  const comments=gh.comments.get(`${repo}#3`)!.length;
  await expect(h.tool(brain,'item_close',{repo,number:3,comment:'Again'})).rejects.toThrow(`${repo}#3 is already closed`);
  expect(gh.comments.get(`${repo}#3`)!.length).toBe(comments);
  expect(await h.tool(op,'item_reopen',{repo,number:3})).toEqual({repo,number:3,kind:'issue',state:'open'});
  await expect(h.tool(op,'item_reopen',{repo,number:3})).rejects.toThrow('is already open');
  expect(await h.tool(brain,'item_close',{repo,number:4})).toEqual({repo,number:4,kind:'pr',state:'closed'});
  expect(gh.calls).toContain(`PATCH /repos/${repo}/pulls/4`);
  await h.tool(brain,'item_reopen',{repo,number:4});
  expect(events(h,'action.item_close').map(e=>[e.subject,e.by.token])).toEqual([[`${repo}#3`,'morsel'],[`${repo}#4`,'morsel']]);
  expect(events(h,'action.item_reopen').map(e=>[e.subject,e.by])).toEqual([[`${repo}#3`,{token:'anna',scope:'operator'}],[`${repo}#4`,{token:'morsel',scope:'lead'}]]);
  // Reviews: approve someone's pull request; GitHub refuses approving the App's own; a body is needed to ask for changes.
  const approved=await h.tool(brain,'item_review',{repo,number:4,event:'APPROVE',body:'Tested locally: @team/core fine.'});
  expect(approved).toMatchObject({repo,number:4,event:'APPROVE',state:'approved',url:expect.stringContaining('pullrequestreview')});
  expect(gh.reviews.get(`${repo}#4`)!.at(-1)!.body).toContain("Posted by Kinetic's coordinator");
  expect(gh.reviews.get(`${repo}#4`)!.at(-1)!.body).not.toContain('@team/core');
  await expect(h.tool(brain,'item_review',{repo,number:6,event:'APPROVE'})).rejects.toThrow('GitHub answered 422: Unprocessable Entity (Can not approve your own pull request)');
  await expect(h.tool(brain,'item_review',{repo,number:4,event:'REQUEST_CHANGES'})).rejects.toThrow('body says why');
  await expect(h.tool(brain,'item_review',{repo,number:4,event:'LGTM',body:'x'})).rejects.toThrow();
  await expect(h.tool(brain,'item_review',{repo,number:3,event:'COMMENT',body:'x'})).rejects.toThrow('is an issue, not a pull request');
  expect(await h.tool(brain,'item_review',{repo,number:6,event:'REQUEST_CHANGES',body:'Add a test.'})).toMatchObject({state:'changes_requested'});
  expect(events(h,'action.item_review').map(e=>e.event)).toEqual(['APPROVE','REQUEST_CHANGES']);
  // Labels: any labels, spaces and all; adding only adds, removing sets the whole list.
  expect(await h.tool(brain,'item_labels',{repo,number:3,add:['good first issue','bug']})).toEqual({repo,number:3,labels:['bug','good first issue'],added:['good first issue'],removed:[]});
  expect(gh.calls.at(-1)).toBe(`POST /repos/${repo}/issues/3/labels`);
  expect(await h.tool(brain,'item_labels',{repo,number:3,add:['triaged'],remove:['BUG','absent']})).toEqual({repo,number:3,labels:['good first issue','triaged'],added:['triaged'],removed:['bug']});
  expect(gh.calls.at(-1)).toBe(`PUT /repos/${repo}/issues/3/labels`);
  expect(gh.items.get(repo)![0]!.labels).toEqual(['good first issue','triaged']);
  await expect(h.tool(brain,'item_labels',{repo,number:3})).rejects.toThrow('at least one');
  await expect(h.tool(brain,'item_labels',{repo,number:3,add:['a,b']})).rejects.toThrow('no commas');
  await expect(h.tool(brain,'item_labels',{repo,number:99,add:['x']})).rejects.toThrow('No item #99');
  expect(events(h,'action.item_labels').at(-1)).toMatchObject({subject:`${repo}#3`,added:['triaged'],removed:['bug'],by:{token:'morsel'}});
  // Update a branch; conflicts are GitHub's to report.
  expect(await h.tool(brain,'item_update_branch',{repo,number:4})).toEqual({repo,number:4,updated:true,message:'Updating pull request branch.'});
  await expect(h.tool(brain,'item_update_branch',{repo,number:9})).rejects.toThrow(`${repo}#9 was not updated: GitHub answered 422: merge conflict between base and head`);
  expect(events(h,'action.item_update_branch').length).toBe(1);
  // A merged pull request cannot be reopened.
  gh.checkRuns.set('a'.repeat(40),[{name:'test',status:'completed',conclusion:'success'}]);
  await h.tool(brain,'item_merge',{repo,number:6});
  await expect(h.tool(brain,'item_reopen',{repo,number:6})).rejects.toThrow(`${repo}#6 is merged`);
  await expect(h.tool(brain,'item_close',{repo,number:6})).rejects.toThrow(`${repo}#6 is merged`);
  // The board: the project's activity and the task's page show what was done, and by whom.
  const boss=await h.board(h.signIn('boss',1));
  const seen=await boss.request('project.items',{repo});
  const acts=seen.activity.filter((a:any)=>a.type.startsWith('action.'));
  expect(acts[0]).toMatchObject({type:'action.item_merge',number:6,by:'morsel',scope:'lead',method:'squash'});
  expect(acts.map((a:any)=>a.type)).toContain('action.item_labels');
  await h.webhook('issues',gh.payload('labeled',repo,5,{label:{name:'kinetic:fix'}}));
  h.db.update('task',{number:5},{pull_url:`https://github.com/${repo}/pull/6`});
  const id=h.db.get<{id:number}>('task',{number:5})!.id;
  const page=await boss.request('task.get',{task:String(id)});
  expect(page.actions.map((a:any)=>[a.type,a.number])).toEqual([['action.item_review',6],['action.item_merge',6]]);
  const anon=await h.board();
  expect((await anon.request('task.get',{task:String(id)})).actions).toBeUndefined();
 }finally{await h.stop()}
});

test('MCP: item_give carries private instructions apart from the public note, pending until the task opens, then on the task',async()=>{
 const {gh,h}=await world();
 try{
  const brain=createToken(h.db,'morsel',Date.now(),'brain');
  const given=await h.tool(brain,'item_give',{why:'Asked for in #lobby.',repo,number:3,role:'fix',instructions:'Base dev. Do not touch storage/. Done when the empty-input test passes.',note:'Small and reproducible.'});
  // The task opened with them at once.
  expect(given.instructions).toEqual({task:given.task,delivered:false});
  // The note is public on GitHub; the instructions are not.
  const comments=gh.comments.get(`${repo}#3`)!.map(c=>c.body).join('\n');
  expect(comments).toContain('Small and reproducible.');
  expect(comments).not.toContain('storage/');
  expect(h.db.find('pending_instructions')).toEqual([]);
  expect((await h.tool(brain,'item_get',{repo,number:3})).pending_instructions).toBeUndefined();
  expect(events(h,'action.item_give').at(-1)).toMatchObject({instructions:71});
  const t=h.hub.coord.liveTasks(repo,3)[0]!;
  expect(t.instructions).toBe('Base dev. Do not touch storage/. Done when the empty-input test passes.');
  expect(events(h,'task.instructed').at(-1)).toMatchObject({subject:String(t.id),public:0,pending:true,append:false});
  expect(h.db.find('pending_instructions')).toEqual([]);
  expect(h.hub.coord.assignment(t.id,1,'tok').instructions).toBe(t.instructions!);
  // Given again while the task is live: they replace the task's at once (no agent works on it yet).
  expect((await h.tool(brain,'item_give',{why:'Asked for in #lobby.',repo,number:3,role:'fix',instructions:'Only the parser.'})).instructions).toEqual({task:String(t.id),delivered:false});
  expect(h.hub.coord.task(t.id)!.instructions).toBe('Only the parser.');
  // Withdrawing the item cancels its task, instructions and all.
  const review=await h.tool(brain,'item_give',{why:'Asked for in #lobby.',repo,number:4,role:'review',instructions:'Check the API shape only.'});
  expect(h.hub.coord.task(Number(review.task))!.instructions).toBe('Check the API shape only.');
  await h.tool(brain,'item_withdraw',{repo,number:4});
  expect(h.hub.coord.task(Number(review.task))!.state).toBe('cancelled');
  expect(h.db.count('pending_instructions')).toBe(0);
  // A refused give keeps nothing pending; bad instructions are refused before GitHub is asked.
  await expect(h.tool(brain,'item_give',{why:'Asked for in #lobby.',repo,number:99,role:'fix',instructions:'x'})).rejects.toThrow('No item #99');
  expect(h.db.count('pending_instructions')).toBe(0);
  await expect(h.tool(brain,'item_give',{why:'Asked for in #lobby.',repo,number:4,role:'review',instructions:' '})).rejects.toThrow('instructions are 1 to');
  await expect(h.tool(brain,'item_give',{why:'Asked for in #lobby.',repo,number:4,role:'review',instructions:'x'.repeat(16*1024+1)})).rejects.toThrow('16384 bytes');
 }finally{await h.stop()}
});

test('a pull request\'s task at a new head keeps the instructions of the one it supersedes',async()=>{
 const {h}=await world();
 try{
  const o={repo,kind:'pr' as const,number:4,base:'main',role:'review',title:'Add a streaming API'};
  const first=h.hub.coord.open({...o,ref:'a'.repeat(40)}).id;
  h.hub.coord.instruct(first,'Review only src/stream.ts.');
  const next=h.hub.coord.open({...o,ref:'b'.repeat(40)}).id;
  expect(h.hub.coord.task(first)!.state).toBe('superseded');
  expect(h.hub.coord.task(next)!.instructions).toBe('Review only src/stream.ts.');
  expect(events(h,'task.instructed').at(-1)).toMatchObject({subject:String(next),from:String(first)});
 }finally{await h.stop()}
});

test('mass mentions are neutralised',()=>{
 expect(quiet('@a and @b')).toBe('@a and @b');
 expect(quiet('ping @org/team')).toBe('ping @​org/team');
 expect(quiet('@a @b @c @d')).toBe('@​a @​b @​c @​d');
 expect(quiet('mail me@example.org')).toBe('mail me@example.org');
});

test('project roles: valid in their project only, add to the hub-wide role; no labels made',async()=>{
 const {gh,h}=await world();
 try{
  const op=h.token('op');
  await expect(h.tool(op,'role_define',{name:'docs',prompt:'x',project:'nobody/here'})).rejects.toThrow('nobody/here is not a project on this hub');
  expect(await h.tool(op,'role_define',{name:'docs',prompt:'Write docs for octo.',project:'OCTO/Project'})).toEqual({name:'docs',version:1,project:repo});
  expect(await h.tool(op,'role_define',{name:'fix',prompt:'Fix it the octo way.',project:repo})).toEqual({name:'fix',version:1,project:repo});
  await Bun.sleep(30);
  // No label is created for it anywhere (1.5.0).
  expect(gh.labels.get(repo)??[]).toEqual([]);
  expect(gh.labels.get(other)??[]).toEqual([]);
  expect(events(h,'role.defined').at(-1)).toMatchObject({subject:'fix',project:repo,version:1});
  // The project's fix adds to the hub-wide one there; docs exists in its project only.
  const both=withAddition(h.hub.coord.role('fix',other)!.prompt,'Fix it the octo way.',repo);
  expect(h.hub.coord.role('fix',repo)!.prompt).toBe(both);
  expect(h.hub.coord.role('fix',other)!.prompt).toStartWith('You are fixing a GitHub issue');
  expect(h.hub.coord.role('docs',other)).toBeNull();
  gh.items.get(other)!.push({number:1,title:'Docs please',labels:['kinetic:docs'],user});
  await h.webhook('issues',gh.payload('labeled',other,1,{label:{name:'kinetic:docs'}}));
  expect(h.hub.coord.liveTasks(other,1)).toEqual([]);
  await expect(h.tool(op,'item_give',{why:'Asked for in #lobby.',repo:other,number:1,role:'docs'})).rejects.toThrow(`No role docs for ${other}`);
  // A node gets the project's prompt for a task there.
  const n=h.pairNode({login:'alice',id:7}),c=await h.connect(n);
  await c.request('ready',{agents:1,projects:[repo]});
  const assign=await c.next('task.assign');
  expect(assign).toMatchObject({repo,number:5,role:{name:'fix',prompt:both}});
  // Its agent may split off a subtask with a role of the project.
  expect(await h.tool(assign.mcp.token,'task_spawn',{role:'docs',title:'Docs too',prompt:'x'})).toEqual({task:expect.any(String)});
  // The board lists both scopes; an operator sets the scope there too.
  const boss=await h.board(h.signIn('boss',1));
  const list=await boss.request('roles.list',{});
  expect(list.projects).toEqual([other,repo]);
  expect(list.roles.map((r:any)=>[r.name,r.project])).toEqual([['docs',repo],['fix',null],['fix',repo],['review',null]]);
  expect(list.roles.find((r:any)=>r.name==='fix'&&r.project===repo)).toMatchObject({builtin:false,default_for:[],tasks:{total:1,live:1}});
  expect(list.roles.find((r:any)=>r.name==='fix'&&r.project===null).tasks).toEqual({total:1,live:1});   // the project's adds to it
  expect(await boss.request('role.define',{name:'triage',prompt:'Sort.',base:0,project:other})).toEqual({name:'triage',version:1,project:other});
  await expect(boss.request('role.define',{name:'triage',prompt:'Sort again.',base:0,project:other})).rejects.toMatchObject({code:codes.stale});
  expect(await boss.request('role.define',{name:'triage',prompt:'Hub-wide.',base:0})).toEqual({name:'triage',version:1});
  expect((await boss.request('role.history',{name:'triage',project:other})).versions).toEqual([expect.objectContaining({version:1,prompt:'Sort.',by:'boss'})]);
  // Removing: a project's own role, or the hub-wide one, with live tasks is refused; an addition leaves its tasks the hub-wide role.
  await expect(h.tool(op,'role_remove',{name:'docs',project:repo})).rejects.toThrow(`Role docs of ${repo} has open tasks`);
  await expect(h.tool(op,'role_remove',{name:'fix'})).rejects.toThrow('Role fix has open tasks');
  expect(await h.tool(op,'role_remove',{name:'fix',project:repo})).toEqual({removed:'fix',project:repo});
  expect(h.hub.coord.role('fix',repo)!.prompt).toStartWith('You are fixing a GitHub issue');
  expect(await h.tool(op,'role_remove',{name:'triage',project:other})).toEqual({removed:'triage',project:other});
  expect(h.hub.coord.roleIn('triage','')).toMatchObject({prompt:'Hub-wide.'});
  await expect(h.tool(op,'role_remove',{name:'triage',project:other})).rejects.toThrow(`No role triage in ${other}`);
 }finally{await h.stop()}
});

test('operators see a project\'s item activity on the board; others do not',async()=>{
 const {gh,h}=await world();
 try{
  await h.webhook('issues',gh.payload('opened',repo,3,{sender:{login:'alice'}}));
  await h.webhook('pull_request',gh.payload('opened',repo,4,{sender:{login:'bob'}}));
  const boss=await h.board(h.signIn('boss',1)),anon=await h.board();
  const seen=await boss.request('project.items',{repo});
  expect(seen.activity.map((a:any)=>[a.type,a.number,a.by])).toEqual([['item.opened',4,'bob'],['item.opened',3,'alice']]);
  expect(seen.activity[1].text).toStartWith('Steps:');
  expect((await anon.request('project.items',{repo})).activity).toBeUndefined();
 }finally{await h.stop()}
});

// The instructions the lead really sent (design/room-first.md; context.test.ts checks them in detail).
const example='Partial private draft only. Follow 1917 and design 1884 option A where equivalent. Do not change ANY result, effect or error including depth 10–14 LIST vs length pending decision 333045. If needed exclude ambiguous (+ v N) paths and document remaining limits rather than changing semantics. No evaluator, stack heuristic, inlining or #2905 changes. Require linear node counts for safe N cases, same outputs as dev for bounded controls including incompatible lengths, unaltered #1991/#2271, timings and make test. Bound probes per process and files in private scratch; clean generated files. If unsafe stop and explain in room. SCOPE: partial, Refs #2729.';

test('item_give: context resolved into excerpts, scope as a field, notes on instructions an agent cannot use',async()=>{
 const {gh,h}=await world();
 try{
  const brain=createToken(h.db,'morsel',Date.now(),'brain');
  const earlier=h.hub.coord.liveTasks(repo,5)[0]!;
  h.db.update('task',{id:earlier.id},{state:'done',verdict:'changes',output:'Looked at the parser.\nVERDICT: changes'});
  const seq=h.db.get<{seq:number}>('event',{type:'room.message'},{order:'seq'})?.seq
   ?? (await h.tool(brain,'room_post',{room:`#${repo}/5`,text:'Option A it is.'})).seq;
  const writes=()=>gh.calls.filter(c=>/^(POST|PATCH|PUT|DELETE) \/repos\//.test(c)).length;
  const before=writes();
  const given=await h.tool(brain,'item_give',{why:'The maintainer asked for a partial fix.',repo,number:3,role:'fix',scope:'partial',trivial:true,instructions:example,
   context:[{task:earlier.id,note:'the earlier attempt'},{message:seq},{item:`${repo}#4`,note:'the API it must keep'}]});
  expect(writes()).toBe(before);
  expect(given.scope).toBe('partial');
  expect(given.context.map((c:any)=>[c.kind,c.ref])).toEqual([['task',`task ${earlier.id}`],['message',expect.stringMatching(new RegExp(`^message ${seq} in #`))],['item',`${repo}#4`]]);
  const t=h.hub.coord.task(Number(given.task))!;
  expect(t).toMatchObject({scope_given:'partial',origin:'lead'});
  const ctx=JSON.parse(t.context!);
  expect(ctx[0].text).toContain('verdict changes');
  expect(ctx[0].text).toContain('Looked at the parser.');
  expect(ctx[0]).toMatchObject({kind:'task',ref:`task ${earlier.id}`,note:'the earlier attempt'});
  expect(ctx[2]).toMatchObject({kind:'item',title:'Add a streaming API',url:`https://github.com/${repo}/pull/4`,note:'the API it must keep'});
  // Notes: warnings, the work was given anyway. 1917, design 1884 and decision 333045 are not in its context.
  expect(given.notes.join('\n')).toContain('"design 1884"');
  expect(given.notes.some((n:string)=>n.includes('SCOPE:'))).toBe(true);
  expect(given.notes.some((n:string)=>n.startsWith('The instructions shout'))).toBe(true);
  expect(events(h,'action.item_give').at(-1)).toMatchObject({scope:'partial',context:[`task ${earlier.id}`,expect.any(String),`${repo}#4`]});
  // Refused: an unknown reference, a scope on a read role or a pull request, a malformed context.
  await expect(h.tool(brain,'item_give',{why:'x',repo,number:4,role:'review',context:[{task:9999}]})).rejects.toThrow('no task 9999');
  await expect(h.tool(brain,'item_give',{why:'x',repo,number:4,role:'review',scope:'partial'})).rejects.toThrow('scope is for a writer');
  await expect(h.tool(brain,'item_give',{why:'x',repo,number:4,role:'fix',scope:'fix'})).rejects.toThrow('scope is for work on an issue');
  await expect(h.tool(brain,'item_give',{why:'x',repo,number:4,role:'review',context:[{issue:3}]})).rejects.toThrow('context is a list');
  expect(h.hub.coord.liveTasks(repo,4)).toEqual([]);
  // Plain instructions with their references in context: no notes.
  h.db.update('task',{id:earlier.id},{verdict:null});
  const plain=await h.tool(brain,'item_give',{why:'x',repo,number:4,role:'review',context:[{task:earlier.id}],instructions:'Goal: check the API shape of the parser module before the release, because people call it from plugins. Must not change: nothing. Done when: each public function is reviewed and listed.'});
  expect(plain.notes).toBeUndefined();
  const [reportOnly]=JSON.parse(h.hub.coord.task(Number(plain.task))!.context!);
  expect(reportOnly.text).toContain('VERDICT: changes');
  expect(reportOnly.text).not.toContain('verdict changes');
 }finally{await h.stop()}
});

test('context and scope reach the agent: as fields for a node that renders them, as text for an older one; task_instruct replaces them',async()=>{
 const {h}=await world();
 try{
  const brain=createToken(h.db,'morsel',Date.now(),'brain');
  const earlier=h.hub.coord.liveTasks(repo,5)[0]!;
  h.db.update('task',{id:earlier.id},{state:'done',output:'Done half of it.'});
  const given=await h.tool(brain,'item_give',{why:'The maintainer asked.',repo,number:3,role:'fix',scope:'partial',trivial:true,instructions:'Goal: the parser part.',context:[{task:earlier.id}]});
  // A node from 1.5 says context in ready: fields.
  const n=h.pairNode({login:'alice',id:7}),c=await h.connect(n);
  await c.request('ready',{agents:1,projects:'all',context:true});
  const a=await c.next('task.assign');
  expect(a.task).toBe(given.task);
  // The role's kind goes with it (1.6.0): the node words the prompt's end by it.
  expect(a.role.kind).toBe('writes');
  expect(a).toMatchObject({scope:'partial',instructions:'Goal: the parser part.',context:[{kind:'task',ref:`task ${earlier.id}`}]});
  // An older node: the same as a section after the instructions.
  h.db.update('node',{pin:n.pin},{detail:'{}'});
  const text=h.hub.coord.assignment(Number(given.task),1,'tok');
  expect(text.context).toBeUndefined();
  expect(text.scope).toBeUndefined();
  expect(text.instructions).toStartWith('Goal: the parser part.\n\nScope: partial.');
  expect(text.instructions).toContain(`## Related work`);
  expect(text.instructions).not.toContain('coordinator');
  expect(text.instructions).toContain(`### task ${earlier.id}: `);
  expect(text.instructions).toContain('> fix on octo/project#5, done.');
  // task_instruct with context replaces it, and the working agent hears of it at once.
  const told=await h.tool(brain,'task_instruct',{task:given.task,context:[{item:`${repo}#4`,note:'keep its API'}]});
  expect(told).toMatchObject({task:given.task,context:[{kind:'item',ref:`${repo}#4`}],delivered:true});
  const note=await c.next('room.message');
  expect(note.text).toStartWith('Related work for this task:\n\nScope: partial.');
  expect(note.text).toContain('\n\n## Related work\n\n');
  expect(note.text).not.toContain('coordinator');
  // From the lead token that gave it, with its scope, as its room posts are.
  expect(note.from).toEqual({kind:'brain',name:'morsel',scope:'lead'});
  expect(note.text).toContain('keep its API');
  expect(JSON.parse(h.hub.coord.task(Number(given.task))!.context!)).toEqual([expect.objectContaining({kind:'item',ref:`${repo}#4`})]);
  // [] clears it.
  await h.tool(brain,'task_instruct',{task:given.task,context:[]});
  expect(h.hub.coord.task(Number(given.task))!.context).toBeNull();
  await expect(h.tool(brain,'task_instruct',{task:given.task})).rejects.toThrow('Give instructions, requires, context');
 }finally{await h.stop()}
});

test('labels_cleanup: operators only, a dry run by default, deletes only kinetic labels',async()=>{
 const {gh,h}=await world();
 try{
  const lead=createToken(h.db,'morsel',Date.now(),'brain'),op=h.token('op');
  gh.items.get(repo)![1]!.labels.push('kinetic','kinetic:review');
  await expect(h.tool(lead,'labels_cleanup',{repo})).rejects.toThrow('operator tokens');
  const before=gh.calls.filter(c=>!c.startsWith('GET')).length;
  const dry=await h.tool(op,'labels_cleanup',{repo});
  expect(dry).toMatchObject({repo,applied:false,items:2});
  expect(dry.labels.map((l:any)=>[l.name,l.items,l.deleted]).sort()).toEqual([['kinetic',[4],false],['kinetic:fix',[5],false],['kinetic:review',[4],false]]);
  expect(dry.note).toStartWith('Dry run: 3 labels would be deleted');
  expect(gh.calls.filter(c=>!c.startsWith('GET')).length).toBe(before);
  expect(events(h,'action.labels_cleanup')).toEqual([]);
  const done=await h.tool(op,'labels_cleanup',{repo,apply:true});
  expect(done.applied).toBe(true);
  expect(done.labels.every((l:any)=>l.deleted)).toBe(true);
  expect(gh.calls.filter(c=>c.startsWith('DELETE')).sort()).toEqual([`DELETE /repos/${repo}/labels/kinetic`,`DELETE /repos/${repo}/labels/kinetic:fix`,`DELETE /repos/${repo}/labels/kinetic:review`]);
  // Other labels are never touched.
  expect(gh.calls.filter(c=>c.startsWith('DELETE')&&c.includes('bug'))).toEqual([]);
  expect(events(h,'action.labels_cleanup').map(e=>[e.subject,[...e.deleted].sort(),e.items])).toEqual([[repo,['kinetic','kinetic:fix','kinetic:review'],2]]);
  // A repository without kinetic labels: nothing to do.
  expect((await h.tool(op,'labels_cleanup',{repo:other})).note).toBe(`${other} has no kinetic labels.`);
 }finally{await h.stop()}
});
