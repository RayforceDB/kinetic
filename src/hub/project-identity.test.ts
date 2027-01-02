import {expect,test} from 'bun:test';
import {callProjects,githubItem,githubRepo} from '../../board/src/format';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDatabase} from './database';
import {draftOfPull} from './drafts';
import {scopeCorrectable} from './fixed-elsewhere';
import {appByKey,currentName,githubUrl,IDENTITY_TYPE,identityOf,isNamed,isPull,keyNamed,keyOf,keysOf,ownerAndName,projectIn,ProjectNameError,pullIn,pullWhere,samePull,typed,typedIn,unclear,Unseen} from './project-identity';
import {Rdb} from './rdb';
import {createRoom,RoomError} from './rooms';
import {store,type Store} from './store';
import {createToken} from './tokens';
import {fakeGitHub,give,startHub,type BusClient,type FakeGitHub,type StartedHub} from './testing';

// A project's fixed key and its current name (project-identity.ts; ARCHITECTURE.md, Project names): GitHub is asked by the
// current name, its links are matched under every name the project has had, and people may type either.

const key='octo/project',name='acme/engine';
const call=(s:Store,key:string,name:string,repository_id:number|null=null)=>s.write(emit=>emit(IDENTITY_TYPE,key,{key,name,repository_id},false));
const all=()=>true,nobody=()=>false;
const refusal=(f:()=>unknown)=>{try{f()}catch(e){if(e instanceof ProjectNameError)return e.message;throw e}throw Error('not refused')};

// ---------- the mapping ----------

test('with no identity recorded every answer is the name asked with',()=>{
 const db=new Rdb(),s=store(db),sent={repo:key,about:[`${key}#4`],text:name};
 expect(identityOf(db,key)).toBeNull();
 expect([currentName(db,'Octo/Project'),githubUrl(db,key,'/pull/4'),keyOf(db,name,nobody),typed(db,`#${key}/4`,nobody)]).toEqual(['Octo/Project',`https://github.com/${key}/pull/4`,name,`#${key}/4`]);
 expect(typedIn(db,sent,nobody)).toBe(sent);
 expect(unclear(db,sent)).toEqual([]);
 const path=`/repos/${key}/issues/4`,asked:string[]=[];
 const app=appByKey(db,{installationCall:async(_:number,m:string,p:string)=>{asked.push(`${m} ${p}`);return {status:200,body:null}}} as any);
 void app.installationCall(1,'GET',path);
 expect(asked).toEqual([`GET ${path}`]);
 expect('installationLog' in app).toBe(false);
 expect(app.installationLog).toBeUndefined();
 // An identity whose name is the key changes nothing either.
 call(s,key,key);
 expect([currentName(db,key),keyOf(db,key,nobody),typed(db,`${key}#4`,nobody)]).toEqual([key,key,`${key}#4`]);
});

test('a key is asked of GitHub by its current name, the latest recorded, with no GitHub to record it',()=>{
 const db=new Rdb(),s=store(db);
 call(s,key,'octo/between');
 call(s,key,name,7);
 expect(identityOf(db,'OCTO/project')).toEqual({key,name,names:[key,'octo/between',name],repository_id:7});
 expect([currentName(db,key),githubUrl(db,key),isNamed(db,key,'Acme/Engine'),isNamed(db,key,key)]).toEqual([name,`https://github.com/${name}`,true,false]);
 expect(ownerAndName(db,key)).toEqual({owner:'acme',name:'engine'});
 expect(currentName(db,'octo/other')).toBe('octo/other');
 const asked:string[]=[],record=async(...a:unknown[])=>{asked.push(a.filter(x=>typeof x==='string').join(' '));return {status:200,body:null}};
 const app=appByKey(db,{installationCall:record,installationJson:record,installationPost:record,installationLog:record,request:()=>record} as any);
 void app.installationCall(1,'PUT',`/repos/${key}/pulls/4/merge`);
 void app.installationJson(1,`/repos/${key}?x=/repos/${key}`);
 void app.installationPost(1,'/graphql',{});
 void app.installationLog!(1,`/repos/${key}/actions/jobs/3/logs`,9);
 void app.request(1)(`${key}/contents/a`,'json',9);
 void app.installationCall(1,'GET','/repos/octo/other/pulls/4');
 expect(asked).toEqual([`PUT /repos/${name}/pulls/4/merge`,`/repos/${name}?x=/repos/${key}`,'/graphql',`/repos/${name}/actions/jobs/3/logs`,`${name}/contents/a json`,'GET /repos/octo/other/pulls/4']);
});

test('a pull request\'s address under any name of its project is the same pull request, and another project\'s is not',()=>{
 const db=new Rdb(),s=store(db),at=(n:string,pull=4)=>`https://github.com/${n}/pull/${pull}`;
 const task=(repo:string,pull_url:string)=>db.insert('task',{repo,kind:'issue',number:1,ref:'main',role:'fix',title:'t',state:'done',created_at:1,pull_url}).id as number;
 const old=task(key,at(key)),now=task(key,at(name)),other=task('octo/other',at('octo/other'));
 task(key,at(key,5));
 const found=(k:string,n=4)=>db.find<{id:number}>('task',pullWhere(db,k,n),{order:'id',cols:['id']}).map(t=>t.id);
 expect([found(key),found('octo/other')]).toEqual([[old],[other]]);
 call(s,key,name);
 expect([found(key),found('octo/other')]).toEqual([[old,now],[other]]);
 expect([samePull(db,key,at(key),at('Acme/Engine')),samePull(db,key,at(key),at(name,5)),samePull(db,key,at(key),at('octo/other'))]).toEqual([true,false,false]);
 expect([pullIn(db,key,at(name)),pullIn(db,key,at('octo/other')),pullIn(db,key,'nothing')]).toEqual([{repo:key,number:4},{repo:'octo/other',number:4},null]);
 expect([isPull(db,key,4,at(key)),isPull(db,key,4,at('octo/other')),isPull(db,key,4,null)]).toEqual([true,false,false]);
 // Another project took a name this one had: the address alone does not say whose it is, the row's project does.
 const taken=task('octo/new',at(key));
 call(s,'octo/new',key);
 expect([found(key),found('octo/new')]).toEqual([[old,now],[taken]]);
});

test('a tool that takes a pull request\'s address takes it under either name',()=>{
 const db=new Rdb();
 const id=db.insert('task',{repo:key,kind:'issue',number:1,ref:'main',role:'fix',title:'t',state:'done',created_at:1,pull_url:`https://github.com/${key}/pull/4`}).id as number;
 const ask=(n:string)=>scopeCorrectable(db,{task:id,pull_url:`https://github.com/${n}/pull/4`,scope:'part'}).id;
 expect(()=>ask(name)).toThrow('nothing written');
 call(store(db),key,name);
 expect([ask(key),ask(name)]).toEqual([id,id]);
 expect(()=>ask('octo/other')).toThrow('nothing written');
});

test('a name is taken for the key it fits; one that fits two is refused, naming only the projects the asker sees',()=>{
 const db=new Rdb(),s=store(db),second='octo/second';
 for(const [id,full_name] of [[1,key],[2,second]] as const)db.insert('projects',{repo_id:id,installation_id:9,full_name,active:1,synced_at:1});
 call(s,key,name);
 expect([keyOf(db,name,nobody),keyOf(db,'ACME/engine',nobody),keyOf(db,key,nobody),keyNamed(db,name)]).toEqual([key,key,key,key]);
 expect([typed(db,`${name}#4`,nobody),typed(db,`item:${name}#4`,nobody),typed(db,`#${name}`,nobody),typed(db,`#${name}/4`,nobody),typed(db,`#lead/follow-ups/${name}`,nobody)])
  .toEqual([`${key}#4`,`item:${key}#4`,`#${key}`,`#${key}/4`,`#lead/follow-ups/${key}`]);
 expect(['task:4','#lobby','#task/4','#lead/inbox','#4','fix it'].map(t=>[projectIn(t),typed(db,t,nobody)])).toEqual(['task:4','#lobby','#task/4','#lead/inbox','#4','fix it'].map(t=>[null,t]));
 // The second project has the first one's key as its name now.
 call(s,second,key);
 expect(keysOf(db,key)).toEqual([key,second]);
 const sees=(...k:string[])=>(x:string)=>k.includes(x);
 expect(refusal(()=>keyOf(db,key,all))).toBe(`${key} fits ${key} (${name} on GitHub) and ${second} (${key} on GitHub): name it ${name} or ${second}`);
 const one=refusal(()=>keyOf(db,key,sees(key))),two=refusal(()=>keyOf(db,key,sees(second))),none=refusal(()=>keyOf(db,key,nobody));
 expect(one).toBe(`${key} cannot be used for ${key} (${name} on GitHub): name it ${name}`);
 expect(one).not.toContain(second);
 expect(two).toBe(`${key} cannot be used for ${second} (${key} on GitHub): name it ${second}`);
 expect(two).not.toContain(name);
 expect(none).toBe(`${key} is not a project on this hub`);
 expect(refusal(()=>typed(db,`#${key}/4`,nobody))).toBe('No such room');
 // What the refusal says to use is taken.
 expect([keyOf(db,name,nobody),keyOf(db,second,nobody)]).toEqual([key,second]);
 expect(keyNamed(db,key)).toBe(key);
});

test('a request\'s naming fields are read by the key at any depth, and never its text',()=>{
 const db=new Rdb();
 call(store(db),key,name);
 const sent={repo:name,number:4,text:name,why:`${name}#4`,about:[`${name}#4`,'#lobby'],after:[{ref:`${name}#5`,condition:'pr_merged',base:name}],decisions:[{repo:name,until:['#3',`${name}#6`]}],from:3};
 expect(typedIn(db,sent,nobody)).toEqual({repo:key,number:4,text:name,why:`${name}#4`,about:[`${key}#4`,'#lobby'],after:[{ref:`${key}#5`,condition:'pr_merged',base:name}],decisions:[{repo:key,until:['#3',`${key}#6`]}],from:3});
 expect(sent.repo).toBe(name);
});

test('a ref beside a repo is a branch, a tag or a commit of it, never a project',()=>{
 const db=new Rdb();
 call(store(db),key,name);
 for(const ref of [name,`${name}#4`])expect(typedIn(db,{repo:name,role:'design',ref},nobody)).toEqual({repo:key,role:'design',ref});
 expect(typedIn(db,{ref:`${name}#4`,depth:1},nobody)).toEqual({ref:`${key}#4`,depth:1});
});

test('names of projects the asker sees none of are stood in for while the request is answered, and read as typed in the answer',async()=>{
 const db=new Rdb(),s=store(db);
 call(s,key,name);call(s,'octo/second',key);
 const sent={repo:'Octo/Project',at:`${key}#4`,room:`#${key}/4`,after:[name],text:key};
 const unseen=new Unseen(),by=typedIn(db,sent,nobody,unseen);
 expect(by).toMatchObject({after:[key],text:key});
 for(const text of [by.repo,by.at,by.room])expect(keysOf(db,projectIn(text)!)).toEqual([projectIn(text)!]);
 expect([by.repo,by.at,by.room].join(' ').toLowerCase()).not.toContain(key);
 expect(unseen.answer(()=>({...by,low:by.repo.toLowerCase(),by:{[by.at]:[1,null,undefined]}}))).toEqual({...sent,after:[key],low:key,by:{[`${key}#4`]:[1,null,undefined]}} as any);
 expect(await unseen.answer(async()=>[by.repo])).toEqual(['Octo/Project']);
 const no=new RoomError('not-found',`No ${by.repo}`);
 expect(()=>unseen.answer(()=>{throw no})).toThrow(no);
 expect(no.message).toBe('No Octo/Project');
 expect(await unseen.answer(async()=>{throw Error(by.room)}).catch((e:Error)=>e.message)).toBe(`#${key}/4`);
 // With no such name an answer is passed on as it is.
 const value={repo:key};
 expect(new Unseen().answer(()=>value)).toBe(value);
});

// Which project, if any, each typed name reaches, for someone who sees them all.
const reach=(db:Rdb,...names:string[])=>Object.fromEntries(names.map(n=>{try{const k=keyOf(db,n,all);return [n,identityOf(db,k)?k:'unknown']}catch(e){if(e instanceof ProjectNameError)return [n,'refused'];throw e}}));

test('a key that another project is now called by is refused as a typed name, and code that holds the key uses it as it is',()=>{
 const db=new Rdb(),s=store(db),second='octo/second';
 call(s,key,name);call(s,second,key);
 expect(reach(db,key,name,second)).toEqual({[key]:'refused',[name]:key,[second]:second});
 expect([currentName(db,key),currentName(db,second)]).toEqual([name,key]);
 expect([githubUrl(db,key),githubUrl(db,second)]).toEqual([`https://github.com/${name}`,`https://github.com/${key}`]);
 expect([identityOf(db,key)?.key,identityOf(db,second)?.key]).toEqual([key,second]);
});

test('two projects that swapped names are reached by neither as typed names, nor by a former name, and keep their keys',()=>{
 const db=new Rdb(),s=store(db);
 call(s,'octo/a','octo/temp');call(s,'octo/b','octo/a');call(s,'octo/a','octo/b');
 expect(reach(db,'octo/a','octo/b','octo/temp')).toEqual({'octo/a':'refused','octo/b':'refused','octo/temp':'unknown'});
 expect(refusal(()=>keyOf(db,'octo/a',all))).toContain('ask the hub\'s operators how to name it');
 expect([currentName(db,'octo/a'),currentName(db,'octo/b')]).toEqual(['octo/b','octo/a']);
});

test('on a disk database after a checkpoint: read in the transaction that writes it, gone after a rollback, the same after a restart',()=>{
 const dir=mkdtempSync(join(tmpdir(),'project-identity-')),path=join(dir,'hub.rdb');
 let db=openDatabase(path);
 try{
  let s=store(db);
  call(s,key,'octo/between');
  s.write(emit=>emit('note','x',{}));
  db.checkpoint();
  expect(currentName(db,key)).toBe('octo/between');
  expect(()=>s.write(emit=>{
   emit(IDENTITY_TYPE,key,{key,name},false);
   expect([currentName(db,key),keyOf(db,name,nobody)]).toEqual([name,key]);
   throw Error('undone');
  })).toThrow('undone');
  expect([currentName(db,key),keyOf(db,name,nobody)]).toEqual(['octo/between',name]);
  s.write(emit=>{
   emit(IDENTITY_TYPE,key,{key,name,repository_id:7},false);
   emit(IDENTITY_TYPE,'octo/second',{key:'octo/second',name:'acme/second'},false);
   expect([currentName(db,key),currentName(db,'octo/second')]).toEqual([name,'acme/second']);
  });
  const before=[identityOf(db,key),identityOf(db,'octo/second')];
  expect(before[0]).toEqual({key,name,names:[key,'octo/between',name],repository_id:7});
  db.close();
  db=openDatabase(path);s=store(db);
  expect([identityOf(db,key),identityOf(db,'octo/second')]).toEqual(before);
  db.checkpoint();
  db.close();
  db=openDatabase(path);
  expect([identityOf(db,key),identityOf(db,'octo/second')]).toEqual(before);
 }finally{try{db.close()}catch{/* closed */}rmSync(dir,{recursive:true,force:true})}
});

test('the board links a project by the current name the snapshot gives, and by its key without one',()=>{
 try{
  callProjects([{repo:key,name},{repo:'octo/other'}]);
  expect([githubItem('Octo/Project','pr',4),githubItem('octo/other','issue',5),githubRepo(key)]).toEqual([`https://github.com/${name}/pull/4`,'https://github.com/octo/other/issues/5',`https://github.com/${name}`]);
 }finally{callProjects([])}
 expect(githubItem(key,'pr',4)).toBe(`https://github.com/${key}/pull/4`);
});

// ---------- the hub ----------

const user={id:42,login:'maintainer'},approve='Fine.\nRAN: bun test\nVERDICT: approve';
const diff=(from:string,to:string)=>`diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-export const a=${from};\n+export const a=${to};\n`;
const settle=async(h:StartedHub)=>{for(let i=0;i<6;i++){await h.hub.publish.idle();await h.hub.pipeline.idle();await h.hub.pullRounds.idle();await h.hub.prs.idle();await Bun.sleep(10)}};
async function finish(h:StartedHub,c:BusClient,output:string,patch=''){
 const a=await c.next('task.assign');
 await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});
 await settle(h);
 return a;
}
// GitHub calls the repository by another name, and answers nothing by the one it had.
function rename(gh:FakeGitHub,from:string,to:string){
 const repo=[...gh.installations.values()].flat().find(r=>r.full_name===from)!;
 repo.full_name=to;
 gh.items.set(to,gh.items.get(from)!);gh.items.delete(from);
 for(const [k,v] of [...gh.refs])if(k.startsWith(`${from} `)){gh.refs.delete(k);gh.refs.set(to+k.slice(from.length),v)}
}
async function world(){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:key,files:{'src/a.ts':'export const a=1;\n'}});
 gh.items.get(key)!.push({number:6,title:'Crash on empty input',labels:[],user},{number:7,title:'Crash on long input',labels:[],user});
 const h=await startHub({fake:gh,operators:['boss'],catalog:true,rules:true,autopublish:true,prStatus:{delayMs:0},publish:{headMs:20,delays:[20,20,20]}});
 await h.hub.start();
 const lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray'),op=createToken(h.db,'ops',Date.now(),'operator');
 const c=await h.connect(h.pairNode({login:'alice',id:7}));
 await c.request('ready',{agents:1,projects:'all',drafts:true});
 // What GitHub's list has of the pull request Kinetic opened.
 const opened=(n:number)=>{const p=gh.pulls[n]!;gh.items.get(p.repo)!.push({number:p.number,title:p.title,body:p.body,labels:[],user:{id:99,login:'kinetic[bot]',type:'Bot'},pr:{head:gh.refs.get(`${p.repo} ${p.head}`)!,headRef:p.head,mergeable:true,mergeableState:'clean'}});return p};
 return {gh,h,lead,op,c,opened};
}

test('assign, publish, retry, review and merge ask GitHub by the current name, and a pull request opened under either name is its task\'s and draft\'s',async()=>{
 const {gh,h,op,c,opened}=await world();
 try{
  await give(h,key,6,'fix');
  const before=await finish(h,c,'Bounded the input.',diff('1','2'));
  expect(before).toMatchObject({repo:key,room:`#${key}/6`});
  await finish(h,c,approve);
  const first=opened(0);
  expect(first).toMatchObject({repo:key,html_url:`https://github.com/${key}/pull/${first.number}`});
  rename(gh,key,name);
  call(h.hub.store,key,name,100);
  const from=gh.calls.length;
  // Assigned by the current name, in the room of the key.
  await give(h,key,7,'fix');
  const assigned=await finish(h,c,'Bounded the length.',diff('1','3'));
  expect(assigned).toMatchObject({repo:name,room:`#${key}/7`});
  // Its publication fails once and is tried again.
  gh.limits.fail={call:`POST /repos/${name}/pulls`,status:502,times:1};
  await finish(h,c,approve);
  for(let i=0;i<50&&gh.pulls.length<2;i++)await settle(h);
  const second=opened(1);
  expect(second).toMatchObject({repo:name,html_url:`https://github.com/${name}/pull/${second.number}`});
  expect(gh.calls.slice(from).filter(x=>x===`POST /repos/${name}/pulls`)).toHaveLength(2);
  expect(gh.calls.slice(from).some(x=>x.startsWith(`GET /repos/${name}/pulls?head=acme:kinetic/task-`))).toBe(true);
  for(const [pull,issue,task] of [[first,6,before],[second,7,assigned]] as const){
   expect(h.hub.coord.tasksForPull(key,pull.number).map(t=>String(t.id))).toEqual([task.task]);
   expect(draftOfPull(h.db,key,pull.number)).toMatchObject({repo:key,number:issue});
   // By either name, one pull request.
   for(const repo of [key,name]){
    const s=await h.tool(op,'pr_status',{repo,number:pull.number});
    expect(s).toMatchObject({repo:key,number:pull.number,kinetic:true,url:`https://github.com/${name}/pull/${pull.number}`});
   }
   expect(await h.tool(op,'item_review',{repo:key,number:pull.number,event:'COMMENT',body:'Read.'})).toBeTruthy();
   expect(await h.tool(op,'item_merge',{repo:name,number:pull.number,force:true})).toMatchObject({repo:key,merged:true,branch_deleted:expect.any(String)});
  }
  const asked=gh.calls.slice(from);
  expect(asked.filter(x=>x.startsWith(`PUT /repos/${name}/pulls/`)).length).toBe(2);
  expect(asked.filter(x=>x.includes(key)||x.includes('octo:'))).toEqual([]);
 }finally{await h.stop()}
});

test('who maintains a project is asked of GitHub by its key',async()=>{
 const {gh,h}=await world();
 try{
  rename(gh,key,name);
  call(h.hub.store,key,name);
  await h.hub.access.prepare({kind:'person',login:'maint',account:1},[key]);
  expect(gh.calls.at(-1)).toContain(`/repos/${key}/collaborators/maint/permission`);
 }finally{await h.stop()}
});

test('rooms and MCP tools take the key and the current name for one project, without GitHub',async()=>{
 const h=await startHub({operators:['boss'],catalog:true});
 try{
  const lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray');
  h.db.insert('projects',{repo_id:1,installation_id:9,full_name:key,active:1,synced_at:1});
  h.hub.store.write(emit=>createRoom(emit,h.hub.store,`#${key}`,false));
  call(h.hub.store,key,name);
  const posted=await h.tool(lead,'room_post',{room:`#${name}`,text:`Of ${name}.`});
  expect(posted).toMatchObject({room:`#${key}`,text:`Of ${name}.`});
  for(const room of [`#${key}`,`#${name}`,`#${name.toUpperCase()}`])expect((await h.tool(lead,'room_read',{room})).map((m:any)=>m.seq)).toContain(posted.seq);
  expect(await h.tool(lead,'remember',{title:'Slow test',text:'It fails by chance.',repo:name,about:[`${name}#4`]})).toBeTruthy();
  expect(JSON.stringify(await h.tool(lead,'recall',{at:`${name}#4`}))).toContain('Slow test');
  expect(JSON.stringify(await h.tool(lead,'recall',{repo:key}))).toContain('Slow test');
  const boss=await h.board(h.signIn('boss',1)),read=(room:string)=>boss.request('room.read',{room}).then((r:any)=>r.messages.map((m:any)=>m.seq));
  expect([await read(`#${name}`),await read(`#${key}`)]).toEqual([[posted.seq],[posted.seq]]);
  // The public API's room, by either name; an unknown one is not there.
  h.hub.store.write(emit=>createRoom(emit,h.hub.store,`#${key}/4`,true));
  for(const n of [key,name])for(const at of [`${n}/4`,`%23${n}/4`]){
   const r=await fetch(`${h.url}/api/v1/rooms/${at}`);
   expect([r.status,((await r.json()) as any).room]).toEqual([200,`#${key}/4`]);
  }
  expect((await fetch(`${h.url}/api/v1/rooms/octo/unknown/4`)).status).toBe(404);
  // The board's links go by the current name.
  expect(((await boss.request('snapshot')) as any).board.projects).toEqual([{repo:key,paused:false,name}]);
 }finally{await h.stop()}
});

test('a name that fits two projects is refused, and the refusal names only those the asker sees: one, both or none',async()=>{
 const gh=fakeGitHub(),second='octo/second';
 gh.addRepo(9,{id:1,full_name:key});gh.addRepo(9,{id:2,full_name:second});
 for(const [repo,login] of [[key,'one'],[key,'both'],[second,'both']])gh.permissions.set(`${repo} ${login}`,'maintain');
 const h=await startHub({fake:gh,operators:['boss'],catalog:true});
 try{
  await h.hub.start();
  const lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray');
  call(h.hub.store,key,name);
  call(h.hub.store,second,key);
  const said=(p:Promise<unknown>)=>p.then(()=>'taken',e=>String((e as Error).message??e));
  const ask=async(login:string|null,id:number)=>{
   const b=await h.board(login===null?null:h.signIn(login,id));
   return [await said(b.request('project.backlog',{repo:key})),await said(b.request('room.read',{room:`#${key}/4`}))];
  };
  const oneSees=`${key} cannot be used for ${key} (${name} on GitHub): name it ${name}`,bothSee=`${key} fits ${key} (${name} on GitHub) and ${second} (${key} on GitHub): name it ${name} or ${second}`;
  const [one,both]=[await ask('one',11),await ask('both',12)];
  expect(one).toEqual([oneSees,oneSees]);
  expect(both).toEqual([bothSee,bothSee]);
  for(const text of one)expect(text).not.toContain(second);
  // Who sees none gets each method's own answer for an unknown project, though the key has work, a pull request, a hold and a room.
  const done=h.db.insert('task',{repo:key,kind:'issue',number:4,ref:'main',role:'fix',title:'t',state:'done',created_at:1,pull_url:`https://github.com/${key}/pull/9`}).id;
  h.db.insert('attempt',{task:done,n:1,node:'p',account:99,login:'other',assigned_at:1,ended_at:2,outcome:'done'});
  h.hub.store.write(emit=>createRoom(emit,h.hub.store,`#${key}/4`,true));
  gh.items.get(key)!.push({number:4,title:'Crash',labels:[],user},{number:9,title:'Fix',labels:[],user,pr:{head:'a'.repeat(40),headRef:'x'}});
  await h.tool(lead,'remember',{title:'Slow test',text:'It fails by chance.',repo:name,about:[`${name}#4`]});
  const unknown='octo/unknown';
  const requests=(repo:string):[string,object][]=>[
   ...['project.items','project.prs','project.settings','project.backlog','metrics','work.list','findings.list','recommendations.list','memory.list'].map((m):[string,object]=>[m,{repo}]),
   ...['pr.status','pr.held','pr.release','draft.migration','draft.successor','project.give','project.withdraw','plans.list'].map((m):[string,object]=>[m,{repo,number:4}]),
   ['pr.status',{repo,number:9}],['work.list',{repo,number:4}],['pr.hold',{repo,number:9,why:'x'}],['project.configure',{repo,work:'all'}],['project.set',{repo,active:false}],['memory.list',{at:`${repo}#4`}],
   ['role.history',{name:'fix',project:repo}],['role.remove',{name:'fix',project:repo}],['role.define',{name:'fix',prompt:'x',project:repo}],
   ['decisions.list',{room:`#${repo}/4`}],['room.typing',{room:`#${repo}/4`}],['room.seen',{room:`#${repo}/4`,seq:3}],['room.seen',{room:`#${repo}/4`,seq:1}],
   ...[`#${repo}`,`#${repo}/4`,`#lead/follow-ups/${repo}`].flatMap((room):[string,object][]=>[['room.read',{room}],['room.post',{room,text:'x'}],['room.route',{room,text:'x'}],['room.ask',{room,who:'boss',text:'x'}]]),
   ['watch',{reads:[{id:1,method:'project.items',params:{repo}}]}],
  ];
  const answers=async(b:BusClient,repo:string)=>{
   const out:string[]=[];
   for(const [method,params] of requests(repo))
    out.push(`${method} ${JSON.stringify(await b.request(method,params).then(v=>({v}),(e:any)=>({code:e.code,message:e.message}))).replaceAll(repo,'NAME')}`);
   return out;
  };
  for(const [login,id] of [['none',13],[null,0]] as const){
   const b=await h.board(login===null?null:h.signIn(login,id)),told=await answers(b,key);
   expect(told).toEqual(await answers(b,unknown));
   for(const text of told)for(const other of [name,second,key,'nseen-'])expect(text).not.toContain(other);
   expect(h.db.find<{room:string}>('room_read',{},{cols:['room']}).filter(r=>/unseen-/i.test(r.room))).toEqual([]);
   expect(told.find(t=>t.startsWith('project.backlog'))).toContain('maintainers of NAME');
  }
  // Who had work in a project sees it, whoever maintains it.
  const worker=h.db.insert('task',{repo:second,kind:'issue',number:4,ref:'main',role:'fix',title:'t',state:'done',created_at:1}).id;
  h.db.insert('attempt',{task:worker,n:1,node:'p',account:13,login:'none',assigned_at:1,ended_at:2,outcome:'done'});
  expect(await ask('none',13)).toEqual(Array(2).fill(`${key} cannot be used for ${second} (${key} on GitHub): name it ${second}`));
  // The lead and the operators see every project.
  expect(await said(h.tool(lead,'project_items',{repo:key}))).toBe(bothSee);
  expect(await said(h.tool(lead,'room_post',{room:`#${key}`,text:'x'}))).toBe(bothSee);
  expect(await ask('boss',1)).toEqual([bothSee,bothSee]);
  // By the name it says, each is reached.
  expect(await said(h.tool(lead,'room_post',{room:`#${name}`,text:'x'}))).toBe('taken');
  expect(await said(h.tool(lead,'room_post',{room:`#${second}`,text:'x'}))).toBe('taken');
  // A reads list with such a name among others leaves that one as it was sent.
  const b=await h.board(h.signIn('one',11));
  expect(await said(b.request('watch',{reads:[{id:1,method:'project.backlog',params:{repo:key}},{id:2,method:'project.backlog',params:{repo:name}}]}))).toBe('taken');
  // An agent sees the project of its task.
  gh.items.get(second)!.push({number:5,title:'Crash',labels:[],user});
  rename(gh,key,name);rename(gh,second,key);
  await give(h,second,5,'fix');
  const c=await h.connect(h.pairNode({login:'alice',id:21}));
  await c.request('ready',{agents:1,projects:'all',drafts:true});
  const a=await c.next('task.assign');
  expect(a).toMatchObject({repo:key,room:`#${second}/5`});
  const told=await said(h.tool(a.mcp!.token,'room_read',{room:`#${key}/5`}));
  expect(told).toBe(`${key} cannot be used for ${second} (${key} on GitHub): name it ${second}`);
  expect(told).not.toContain(name);
  expect(await said(h.tool(a.mcp!.token,'room_read',{room:`#${second}/5`}))).toBe('taken');
  // One whose project is neither hears of these what it hears of an unknown one.
  gh.addRepo(9,{id:3,full_name:'octo/third'});
  gh.items.get('octo/third')!.push({number:5,title:'Crash',labels:[],user});
  await h.webhook('installation_repositories',{action:'added',installation:{id:9},repositories_added:[{id:3,full_name:'octo/third',private:false}],repositories_removed:[]});
  await give(h,'octo/third',5,'fix');
  const d=await h.connect(h.pairNode({login:'dave',id:22}));
  await d.request('ready',{agents:1,projects:'all',drafts:true});
  const token=(await d.next('task.assign')).mcp!.token;
  for(const [tool,args] of [['room_read',{}],['room_post',{text:'x'}],['room_ask',{question:'x',wait_seconds:0}]] as const){
   const of=(repo:string)=>said(h.tool(token,tool,{room:`#${repo}/4`,...args})).then(t=>t.replaceAll(repo,'NAME'));
   const told=await of(key);
   expect(told).toBe(await of(unknown));
   expect(told).not.toBe('taken');
  }
 }finally{await h.stop()}
});

test('task_open keeps a branch that is spelled as a project\'s name',async()=>{
 const {h,lead}=await world();
 try{
  call(h.hub.store,'octo/other',name);
  // No such branch here: the refusal has it as typed.
  const asked=h.tool(lead,'task_open',{repo:key,role:'design',title:'Look',instructions:'Read it.',why:'Asked.',ref:name});
  const t=await asked.then(r=>r.ref,e=>String(e.message));
  expect(t).toContain(name);
  expect(t).not.toContain('octo/other');
 }finally{await h.stop()}
});
