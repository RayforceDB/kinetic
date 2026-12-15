import {test,expect} from 'bun:test';
import {codes} from '../shared/bus';
import {createToken} from './tokens';
import {fakeGitHub,startHub,type StartedHub} from './testing';
import {quiet} from './project-items';

// What a brain sees and does (HUB.md, The brain): every issue and pull request of
// the projects as item.* events, what became of Kinetic's pull requests as
// result.* events, and the tools to read items, give them to agents, comment,
// and define roles per project.

const repo='octo/project',other='octo/other';
const user={id:42,login:'maintainer'};
const events=(h:StartedHub,type:string)=>h.db.query<{subject:string,data:string,public:number},[string]>('SELECT subject,data,public FROM event WHERE type=? ORDER BY seq').all(type)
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
  h.db.run("UPDATE task SET state='done',pull_url=? WHERE id=?",[`https://github.com/${repo}/pull/60`,fix.id]);
  const second=h.hub.coord.open({repo,kind:'issue',number:3,ref:'c'.repeat(40),role:'fix',title:'Parser'}).id;
  h.db.run("UPDATE task SET state='done',pull_url=? WHERE id=?",[`https://github.com/${repo}/pull/61`,second]);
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
  expect((await h.tool(brain,'project_items',{repo,labelled:false})).items.map((i:any)=>i.number)).toEqual([3,4]);
  expect((await h.tool(brain,'project_items',{repo,labelled:true})).items.map((i:any)=>i.number)).toEqual([5]);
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
  // item_give: the label goes on through the App; the webhook opens the task with the priority asked for.
  const given=await h.tool(brain,'item_give',{repo,number:3,role:'fix',priority:9,note:'Reproducible and small: @team/core @a @b @c @d please look.'});
  expect(given).toMatchObject({repo,number:3,kind:'issue',role:'fix',label:'kinetic:fix',priority:{value:9,pending:true},comment_url:expect.stringContaining('issuecomment')});
  expect(gh.items.get(repo)![0]!.labels).toEqual(['bug','kinetic:fix']);
  const note=gh.comments.get(`${repo}#3`)!.at(-1)!.body;
  expect(note).toContain("Posted by Kinetic's coordinator");
  expect(note).not.toMatch(/@team\/core|@a\b/);
  expect(h.db.query('SELECT priority FROM pending_priority').all()).toEqual([{priority:9}]);
  await h.webhook('issues',gh.payload('labeled',repo,3,{label:{name:'kinetic:fix'}}));
  const opened=h.hub.coord.liveTasks(repo,3)[0]!;
  expect(opened.priority).toBe(9);
  expect(events(h,'task.prioritized').at(-1)).toEqual({subject:String(opened.id),public:1,priority:9});
  expect(h.db.query('SELECT * FROM pending_priority').all()).toEqual([]);
  expect(events(h,'action.item_give').at(-1)).toMatchObject({subject:`${repo}#3`,role:'fix',priority:9,by:{token:'morsel',scope:'brain'}});
  // Giving it again while the task is live: the priority applies at once, the label stays.
  expect(await h.tool(brain,'item_give',{repo,number:3,role:'fix',priority:2})).toMatchObject({task:String(opened.id),priority:{value:2,task:String(opened.id)}});
  expect(h.hub.coord.task(opened.id)!.priority).toBe(2);
  // Work done but still labelled (a pull request keeps its label): giving it again asks anew.
  h.db.run("UPDATE task SET state='done' WHERE id=?",[opened.id]);
  const calls=gh.calls.length;
  await h.tool(brain,'item_give',{repo,number:3,role:'fix'});
  expect(gh.calls.slice(calls).filter(c=>!c.startsWith('GET'))).toEqual([`DELETE /repos/${repo}/issues/3/labels/kinetic:fix`,`POST /repos/${repo}/issues/3/labels`]);
  // Useful errors.
  await expect(h.tool(brain,'item_give',{repo,number:3,role:'nope'})).rejects.toThrow(`No role nope for ${repo}`);
  await expect(h.tool(brain,'item_give',{repo,number:8,role:'fix'})).rejects.toThrow('is closed');
  await expect(h.tool(brain,'item_give',{repo,number:99,role:'fix'})).rejects.toThrow('No item #99');
  await expect(h.tool(brain,'item_give',{repo:'bad',number:3,role:'fix'})).rejects.toThrow('repo is OWNER/NAME');
  await expect(h.tool(brain,'item_give',{repo,number:3,role:'fix',priority:1.5})).rejects.toThrow('priority');
  // item_withdraw: one role's label, or all of them.
  gh.items.get(repo)![1]!.labels.push('kinetic','kinetic:fix');
  expect(await h.tool(brain,'item_withdraw',{repo,number:4,role:'review'})).toEqual({repo,number:4,removed:['kinetic']});
  expect(await h.tool(brain,'item_withdraw',{repo,number:4})).toEqual({repo,number:4,removed:['kinetic:fix']});
  expect(events(h,'action.item_withdraw').length).toBe(2);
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

test('mass mentions are neutralised',()=>{
 expect(quiet('@a and @b')).toBe('@a and @b');
 expect(quiet('ping @org/team')).toBe('ping @​org/team');
 expect(quiet('@a @b @c @d')).toBe('@​a @​b @​c @​d');
 expect(quiet('mail me@example.org')).toBe('mail me@example.org');
});

test('project roles: valid in their project only, win over the hub-wide role, labelled there only',async()=>{
 const {gh,h}=await world();
 try{
  const op=h.token('op');
  await expect(h.tool(op,'role_define',{name:'docs',prompt:'x',project:'nobody/here'})).rejects.toThrow('nobody/here is not a project on this hub');
  expect(await h.tool(op,'role_define',{name:'docs',prompt:'Write docs for octo.',project:'OCTO/Project'})).toEqual({name:'docs',version:1,project:repo});
  expect(await h.tool(op,'role_define',{name:'fix',prompt:'Fix it the octo way.',project:repo})).toEqual({name:'fix',version:1,project:repo});
  await Bun.sleep(30);
  // Its label is created in its own repository only.
  expect(gh.labels.get(repo)).toContain('kinetic:docs');
  expect(gh.labels.get(other)??[]).not.toContain('kinetic:docs');
  expect(events(h,'role.defined').at(-1)).toMatchObject({subject:'fix',project:repo,version:1});
  // The project's fix wins there; elsewhere the hub-wide one; docs exists in its project only.
  expect(h.hub.coord.role('fix',repo)!.prompt).toBe('Fix it the octo way.');
  expect(h.hub.coord.role('fix',other)!.prompt).toStartWith('You are fixing a GitHub issue');
  expect(h.hub.coord.role('docs',other)).toBeNull();
  gh.items.get(other)!.push({number:1,title:'Docs please',labels:['kinetic:docs'],user});
  await h.webhook('issues',gh.payload('labeled',other,1,{label:{name:'kinetic:docs'}}));
  expect(h.hub.coord.liveTasks(other,1)).toEqual([]);
  await expect(h.tool(op,'item_give',{repo:other,number:1,role:'docs'})).rejects.toThrow(`No role docs for ${other}`);
  // A node gets the project's prompt for a task there.
  const n=h.pairNode({login:'alice',id:7}),c=await h.connect(n);
  await c.request('ready',{agents:1,projects:[repo]});
  const assign=await c.next('task.assign');
  expect(assign).toMatchObject({repo,number:5,role:{name:'fix',prompt:'Fix it the octo way.'}});
  // Its agent may split off a subtask with a role of the project.
  expect(await h.tool(assign.mcp.token,'task_spawn',{role:'docs',title:'Docs too',prompt:'x'})).toEqual({task:expect.any(String)});
  // The board lists both scopes; an operator sets the scope there too.
  const boss=await h.board(h.signIn('boss',1));
  const list=await boss.request('roles.list',{});
  expect(list.projects).toEqual([other,repo]);
  expect(list.roles.map((r:any)=>[r.name,r.project])).toEqual([['docs',repo],['fix',null],['fix',repo],['review',null]]);
  expect(list.roles.find((r:any)=>r.name==='fix'&&r.project===repo)).toMatchObject({builtin:false,default_for:[],tasks:{total:1,live:1}});
  expect(list.roles.find((r:any)=>r.name==='fix'&&r.project===null).tasks).toEqual({total:0,live:0});
  expect(await boss.request('role.define',{name:'triage',prompt:'Sort.',base:0,project:other})).toEqual({name:'triage',version:1,project:other});
  await expect(boss.request('role.define',{name:'triage',prompt:'Sort again.',base:0,project:other})).rejects.toMatchObject({code:codes.stale});
  expect(await boss.request('role.define',{name:'triage',prompt:'Hub-wide.',base:0})).toEqual({name:'triage',version:1});
  expect((await boss.request('role.history',{name:'triage',project:other})).versions).toEqual([expect.objectContaining({version:1,prompt:'Sort.',by:'boss'})]);
  // Removing: a project's role with live tasks is refused; the hub-wide one of that name is not in use there.
  await expect(h.tool(op,'role_remove',{name:'fix',project:repo})).rejects.toThrow(`Role fix of ${repo} has open tasks`);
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
