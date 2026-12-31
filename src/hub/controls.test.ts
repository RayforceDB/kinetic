import {expect,test} from 'bun:test';
import {eventsOf} from './drafts';
import {catalog} from './catalog';
import {fakeGitHub,startHub} from './testing';
import {createToken} from './tokens';

// What an operator does with the hub, by the lead and the advisor (controls.ts, HUB.md, Who controls the hub).

const repo='octo/project',kinetic='RayforceDB/kinetic';
async function world(){
 let at=Date.now();
 const gh=fakeGitHub();gh.addRepo(9,{id:100,full_name:repo});gh.addRepo(9,{id:101,full_name:kinetic});
 const h=await startHub({fake:gh,catalog:true,operators:['boss'],now:()=>++at});
 await h.hub.start();
 const lead=createToken(h.db,'claude',at,'lead'),advisor=createToken(h.db,'morsel',at,'advisor');
 const boss=await h.board(h.signIn('boss',5));
 const says=async(text:string,b=boss,room='#control')=>(await b.request('room.post',{room,text})).seq as number;
 const told=()=>eventsOf(h.db,{type:'room.message',subject:'#control'}).filter(e=>e.data.kind==='note').map(e=>String(e.data.text));
 return {gh,h,lead,advisor,boss,says,told,later:(ms:number)=>{at+=ms}};
}
const why='The audit starts today.';

test('the lead and the advisor set a project up themselves: what for is recorded and told in the control room',async()=>{
 const {h,lead,advisor,told}=await world();
 try{
  expect(await h.tool(lead,'project_set',{repo,audit:'on',importance:'high',autofill:false,why})).toMatchObject({repo,autofill:false,settings:{audit:true,importance:'high'}});
  expect(told()).toEqual([`The lead (claude) changed ${repo}: autofill off, audit on, importance high. Why: ${why}`]);
  // Either changes what the other did: neither is a person.
  await h.tool(advisor,'project_set',{repo,audit:'off',why:'It found nothing.'});
  await h.tool(advisor,'rule_switch',{name:'people-pr-review',on:false,project:repo,why:'They asked for quiet.'});
  expect(told().slice(1)).toEqual([`The advisor (morsel) changed ${repo}: audit off. Why: It found nothing.`,
   `The advisor (morsel) turned the rule people-pr-review off in ${repo}. Why: They asked for quiet.`]);
  expect(eventsOf(h.db,{type:'project.setting'}).at(-1)!.data.by).toEqual({token:'morsel',scope:'advisor',why:'They asked for quiet.'});
  // What already is changes nothing, asks for no reason and is not told.
  await h.tool(lead,'project_set',{repo,audit:'off'});
  expect(told()).toHaveLength(3);
 }finally{await h.stop()}
});

test('what a person decided is changed on a person\'s word only: theirs to give, newer than it, and saying yes',async()=>{
 const {h,lead,advisor,boss,says,told,later}=await world();
 try{
  const early=await says('Turn it back to automatic when you like.');
  await boss.request('project.configure',{repo,work:'given'});
  const auto=(o:Record<string,unknown>={},t=lead)=>h.tool(t,'project_set',{repo,work:'auto',why,...o});
  for(const t of [lead,advisor])await expect(auto({},t)).rejects.toThrow('@boss decided this');
  await expect(auto({word:early})).rejects.toThrow('older than what @boss decided');
  // Not anybody's word, nor the lead's own, nor one that says no or asks.
  const own=await h.board(h.signIn('reader',9));
  await expect(auto({word:await says('Turn it on.',own,'#lead/reader')})).rejects.toThrow('does not operate the hub');
  await expect(auto({word:(await h.tool(lead,'room_post',{room:'#control',text:'@boss said yes.'}) as any).seq})).rejects.toThrow('person\'s message');
  await expect(auto({word:await says('Нет, пусть пока так.')})).rejects.toThrow('says no');
  await expect(auto({word:await says('Which one?')})).rejects.toThrow('asks something');
  await expect(auto({word:999_999})).rejects.toThrow('person\'s message');
  // Too old to go by.
  const stale=await says('Включай обратно.');
  later(8*86_400_000);
  await expect(auto({word:stale})).rejects.toThrow('days old');
  expect(h.hub.store.db.get('project_setting',{repo,key:'work'})).toMatchObject({value:'given'});
  // Another setting of the same project, which nobody decided, needs no word.
  await h.tool(lead,'project_set',{repo,importance:'high',why});
  const word=await says('Включай обратно.');
  await auto({word});
  expect(told().at(-1)).toBe(`The lead (claude) changed ${repo}: work auto. Why: ${why}\n\nOn the word of @boss (message ${word}): "Включай обратно."`);
  expect(eventsOf(h.db,{type:'project.setting'}).at(-1)!.data).toMatchObject({key:'work',value:'auto',by:{token:'claude',word:{message:word,login:'boss'}}});
  // Done on their word, it is their decision: the same word does not undo it.
  await expect(h.tool(advisor,'project_set',{repo,work:'given',why})).rejects.toThrow('@boss decided this');
  await expect(h.tool(advisor,'project_set',{repo,work:'given',why,word})).rejects.toThrow('older than');
 }finally{await h.stop()}
});

test('what widens the lead\'s own powers takes a person\'s word from the start; who has access is not theirs at all',async()=>{
 const {h,lead,advisor,says}=await world();
 try{
  const own=(o={})=>h.tool(lead,'project_set',{repo:kinetic,lead_merges_own_prs:true,why,...o});
  await expect(own()).rejects.toThrow('widens what you may do yourself');
  await own({word:await says('Merge your own there.')});
  await expect(h.tool(advisor,'project_set',{repo,lead_merges_people_prs:true,why})).rejects.toThrow('widens');
  for(const t of [lead,advisor])for(const n of ['token_create','token_revoke','token_github'])await expect(h.tool(t,n,{name:'x'})).rejects.toThrow('Unknown tool');
 }finally{await h.stop()}
});

test('roles: made at once with a reason, a copy of one there is refused, a person\'s own kept until they say otherwise',async()=>{
 const {h,lead,advisor,boss,says,told}=await world();
 try{
  const make=(t:string,o:Record<string,unknown>)=>h.tool(t,'role_define',{name:'parser-expert',prompt:'You know the parser.',why:'Half the backlog is in the parser.',...o});
  await expect(make(lead,{why:undefined})).rejects.toThrow('why is required');
  expect(await make(lead,{})).toMatchObject({version:1});
  expect(told()).toEqual(['The lead (claude) made the role parser-expert. Why: Half the backlog is in the parser.']);
  await expect(make(advisor,{name:'mender',prompt:catalog.find(c=>c.name==='fix')!.prompt})).rejects.toThrow('largely the role fix');
  await expect(make(lead,{name:'review',prompt:'Look.'})).rejects.toThrow('built-in role');
  await boss.request('role.define',{name:'parser-expert',prompt:'You know the parser. Speed first.',base:1});
  await expect(make(advisor,{prompt:'Be brief.'})).rejects.toThrow('@boss decided this');
  await expect(h.tool(lead,'role_remove',{name:'parser-expert',why})).rejects.toThrow('@boss decided this');
  await h.tool(lead,'role_remove',{name:'parser-expert',why,word:await says('Drop the parser role.')});
  expect(h.db.exists('role',{name:'parser-expert'})).toBe(false);
 }finally{await h.stop()}
});

test('nodes: the lead and the advisor hand back work, ask for an update and forget one that is gone',async()=>{
 const {h,lead,advisor,told}=await world();
 try{
  const n=h.pairNode({login:'alice',id:7}),c=await h.connect(n);
  await c.request('ready',{agents:1,projects:'all'});
  h.hub.coord.open({repo,number:6,kind:'issue',ref:'a'.repeat(40),role:'fix',title:'Crash'} as never);
  const a=await c.next('task.assign');
  await expect(h.tool(advisor,'node_release',{pin:n.pin})).rejects.toThrow('why is required');
  expect(await h.tool(advisor,'node_release',{pin:n.pin,why:'It hangs.'})).toEqual({pin:n.pin,released:[{task:Number(a.task),attempt:a.attempt}]});
  expect(await c.next('task.cancel')).toMatchObject({task:a.task,reason:'handoff: released by the advisor'});
  expect(told()).toEqual([`The advisor (morsel) handed back the tasks of the node ${n.pin.slice(0,8)}. Why: It hangs.`]);
  await expect(h.tool(lead,'node_forget',{pin:n.pin,why})).rejects.toThrow('online');
  await expect(h.tool(lead,'node_forget',{pin:'0'.repeat(64),why})).rejects.toThrow('No such node');
  c.close();
  for(let i=0;i<200&&h.db.exists('node',{pin:n.pin,online:1});i++)await Bun.sleep(5);
  expect(await h.tool(lead,'node_forget',{pin:n.pin,why})).toMatchObject({forgotten:true});
 }finally{await h.stop()}
});

test('a person\'s hold is released on the word of an operator or of the project\'s maintainer; an agent\'s by either agent',async()=>{
 const {gh,h,lead,advisor,boss}=await world();
 try{
  gh.items.get(repo)!.push({number:5,title:'Speed up',labels:[],user:{id:42,login:'maintainer'},pr:{head:'b'.repeat(40),headRef:'speed'}});
  gh.permissions.set(`${repo} mia`,'write');
  const at={repo,number:5};
  await h.tool(lead,'pr_hold',{...at,why:'A finding.'});
  await h.tool(advisor,'pr_release',at);
  await h.tool(advisor,'pr_hold',{...at,why:'Its numbers.'});
  expect(eventsOf(h.db,{type:'pr.held'}).at(-1)!.data).toMatchObject({by:'morsel',by_kind:'advisor'});
  await h.tool(lead,'pr_release',at);
  await boss.request('pr.hold',{...at,why:'After the release.'});
  await expect(h.tool(lead,'pr_release',{...at,why})).rejects.toThrow('boss decided this');
  const mia=await h.board(h.signIn('mia',31)),olaf=await h.board(h.signIn('olaf',32)),room=`#${repo}/5`;
  const word=async(b:typeof mia)=>(await b.request('room.post',{room,text:'The release is out: merge it.'})).seq;
  await expect(h.tool(lead,'pr_release',{...at,why,word:await word(olaf).catch(()=>1)})).rejects.toThrow();
  await h.tool(lead,'pr_release',{...at,why,word:await word(mia)});
  expect(eventsOf(h.db,{type:'pr.released'}).at(-1)!.data).toMatchObject({by:'claude',by_kind:'lead',word:{login:'mia'}});
 }finally{await h.stop()}
});
