import {test,expect} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fakeGitHub,give,startHub,type StartedHub} from './testing';
import {createToken} from './tokens';
import {isPaused} from './registry';
import {rows,type Picker} from '../node/picker';
import {openDatabase} from './database';
import {like} from './rdb';

// Projects on and off (HUB.md, Projects on and off): the App is installed on many repositories, the
// operators choose the ones Kinetic works on, switching without touching GitHub.

const user={id:42,login:'maintainer'};
const tasks=(h:StartedHub)=>h.db.find<{id:number,repo:string,number:number,role:string,state:string}>('task',{},{order:'id',cols:['id','repo','number','role','state']});
const events=(h:StartedHub,type:string)=>h.db.find<{subject:string,data:string}>('event',{type},{order:'seq',cols:['seq','subject','data']}).map(e=>({subject:e.subject,...JSON.parse(e.data)}));
async function until(fn:()=>boolean){for(let i=0;i<200&&!fn();i++)await Bun.sleep(10);return fn()}

// Two repositories of one installation: octo/on and octo/off, each with a pull request and an issue (their old
// kinetic labels ask for nothing since 1.5.0: work is given on the hub, giveAll).
function world(){
 const gh=fakeGitHub();
 for(const [id,name] of [[100,'octo/on'],[200,'octo/off']] as const){
  gh.addRepo(9,{id,full_name:name});
  gh.items.get(name)!.push(
   {number:5,title:'Speed up parsing',labels:['kinetic'],user,pr:{head:(id===100?'b':'c').repeat(40),headRef:'speed'}},
   {number:6,title:'Crash on empty input',labels:['kinetic:fix'],user},
  );
 }
 return gh;
}
async function giveAll(h:StartedHub){for(const repo of ['octo/off','octo/on'])for(const [n,role] of [[5,'review'],[6,'fix']] as const)await give(h,repo,n,role)}
const install=(h:StartedHub)=>h.webhook('installation',{action:'created',installation:{id:9},repositories:[{id:100,full_name:'octo/on',private:false},{id:200,full_name:'octo/off',private:false}]});

test('upgrading keeps every project active, and new repositories start as the hub\'s default says',async()=>{
 // A hub as 1.2 left it: its projects have no switch yet, and stay on.
 const gh=world();
 const h=await startHub({fake:gh});
 try{
  await h.hub.start();
  expect(h.hub.projects.list().map(p=>[p.repo,p.active])).toEqual([['octo/off',true],['octo/on',true]]);
  // Their kinetic labels open nothing, and the hub makes no labels.
  expect(tasks(h)).toEqual([]);
  expect(gh.calls.filter(c=>c.startsWith('POST')&&c.includes('/labels'))).toEqual([]);
 }finally{await h.stop()}
 // KINETIC_HUB_PROJECTS_DEFAULT=paused: what the App newly reaches waits for an operator, labels and all.
 const gh2=world();
 const p=await startHub({fake:gh2,projects:{default:'paused'}});
 try{
  await p.hub.start();
  expect(p.hub.projects.list().map(x=>[x.repo,x.active])).toEqual([['octo/off',false],['octo/on',false]]);
  expect(tasks(p)).toEqual([]);
  expect(gh2.calls.filter(c=>c.startsWith('POST')&&c.includes('/labels'))).toEqual([]);
  // GitHub saying the repositories again changes nothing the operators chose.
  await install(p);
  expect(p.hub.projects.list().every(x=>!x.active)).toBe(true);
 }finally{await p.stop()}
});

test('a paused project takes in nothing; its live tasks finish; queued ones wait; on again it takes work again',async()=>{
 const gh=world();
 const h=await startHub({fake:gh,operators:['boss']});
 try{
  await h.hub.start();
  await giveAll(h);
  expect(tasks(h).map(t=>[t.repo,t.number,t.state])).toEqual([['octo/off',5,'open'],['octo/off',6,'open'],['octo/on',5,'open'],['octo/on',6,'open']]);
  // One agent takes the first task of octo/off before it is paused; the others stay queued.
  const n=h.pairNode({login:'alice',id:7}),node=await h.connect(n);
  await node.request('ready',{agents:1,projects:['octo/off']});
  const running=await node.next('task.assign');
  expect(running).toMatchObject({repo:'octo/off',number:5});
  const op=createToken(h.db,'anna');
  expect(await h.tool(op,'project_set',{repo:'octo/off',active:false})).toEqual({repo:'octo/off',active:false,changed:true});
  expect(events(h,'project.paused')).toEqual([{subject:'octo/off',by:{token:'anna',scope:'operator'}}]);
  expect(await h.tool(op,'project_set',{repo:'OCTO/OFF',active:false})).toEqual({repo:'octo/off',active:false,changed:false});
  // Webhooks are recorded as item events, and open nothing: labels, rules, a new item.
  gh.items.get('octo/off')!.push({number:7,title:'Another',labels:['kinetic:fix'],user});
  const before=events(h,'item.opened').length;
  const r=await (await h.webhook('issues',gh.payload('opened','octo/off',7))).json() as {result:string};
  expect(r.result).toContain('paused');
  expect(events(h,'item.opened').length).toBe(before+1);
  await h.tool(op,'rule_define',{name:'every-issue',on:'issue.labeled:bug',roles:[{role:'fix'}]});
  gh.items.get('octo/off')!.find(i=>i.number===7)!.labels.push('bug');
  await h.webhook('issues',gh.payload('labeled','octo/off',7,{label:{name:'bug'}}));
  expect(tasks(h).filter(t=>t.number===7)).toEqual([]);
  // item_give is refused with the reason, before GitHub is touched; project_items says paused.
  const calls=gh.calls.length;
  await expect(h.tool(op,'item_give',{repo:'octo/off',number:7,role:'fix'})).rejects.toThrow('octo/off is paused');
  expect(gh.calls.length).toBe(calls);
  const listed=await h.tool(op,'project_items',{repo:'octo/off'});
  expect(listed).toMatchObject({repo:'octo/off',paused:true,items:[]});
  expect(listed.note).toContain('paused');
  expect((await h.tool(op,'project_items',{repo:'octo/on'})).paused).toBe(false);
  // A closed item still ends its live work there.
  gh.items.get('octo/off')!.find(i=>i.number===6)!.state='closed';
  await h.webhook('issues',gh.payload('closed','octo/off',6));
  expect(tasks(h).find(t=>t.repo==='octo/off'&&t.number===6)!.state).toBe('cancelled');
  // The live task finishes; the node, free again, gets nothing from octo/off.
  await node.request('task.done',{task:running.task,attempt:1,output:'Looks good.\n\nVERDICT: approve',patch:''});
  expect(h.hub.coord.task(Number(running.task))!.state).toBe('done');
  gh.items.get('octo/off')!.push({number:8,title:'Queued while paused',labels:['kinetic:fix'],user});
  // Queued as a task is when its node lets go of it while the project is paused, at the commit issues start from.
  const head=h.hub.coord.task(2)!.ref;
  const queued=h.db.insert('task',{repo:'octo/off',kind:'issue',number:8,ref:head,base:'main',target:'main',role:'fix',title:'Queued',state:'open',created_at:1}).id;
  await Bun.sleep(50);
  expect(node.seen('task.assign')).toEqual([]);
  expect(h.hub.coord.pump()).toEqual([]);
  // A node choosing every project is not offered it either; capacity says paused and counts nothing queued there.
  const all=await h.connect(h.pairNode({login:'bob',id:8}));
  await all.request('ready',{agents:4,projects:'all'});
  const got=[await all.next('task.assign'),await all.next('task.assign')].map(a=>`${a.repo}#${a.number}`).sort();
  expect(got).toEqual(['octo/on#5','octo/on#6']);
  await Bun.sleep(30);
  expect(all.seen('task.assign')).toEqual([]);
  const cap=await h.tool(op,'capacity');
  expect(cap.paused).toEqual(['octo/off']);
  expect(cap.queue.open).toBe(0);
  expect(cap.projects.map((p:any)=>p.repo)).toEqual(['octo/on']);
  // A new role makes no label anywhere.
  await h.tool(op,'role_define',{name:'perf',prompt:'Measure it.'});
  await Bun.sleep(30);
  expect(gh.calls.filter(c=>c.startsWith('POST')&&c.includes('/labels'))).toEqual([]);
  // On again from the board: the queue moves, and work is given there again (its labels still open nothing).
  const boss=await h.board(h.signIn('boss',70));
  expect(await boss.request('project.set',{repo:'octo/off',active:true})).toEqual({repo:'octo/off',active:true,changed:true});
  expect(events(h,'project.resumed')).toEqual([{subject:'octo/off',by:{login:'boss'}}]);
  expect(tasks(h).some(t=>t.repo==='octo/off'&&t.number===7)).toBe(false);
  await h.tool(op,'item_give',{repo:'octo/off',number:7,role:'fix'});
  expect(tasks(h).some(t=>t.repo==='octo/off'&&t.number===7&&t.role==='fix')).toBe(true);
  // The task queued while it was paused is handed out now, to a free agent that may take it.
  expect(await until(()=>h.hub.coord.task(Number(queued))!.state==='assigned')).toBe(true);
  expect(tasks(h).filter(t=>t.repo==='octo/off'&&t.number===8)).toHaveLength(1);
 }finally{await h.stop()}
});

test('only operators switch projects; the lead proposes and an operator decides',async()=>{
 const gh=world();
 const h=await startHub({fake:gh,operators:['boss']});
 try{
  await h.hub.start();
  await giveAll(h);
  // A signed-in person who is not an operator, and nobody signed in, are refused.
  const stranger=await h.board(h.signIn('someone',71));
  await expect(stranger.request('project.set',{repo:'octo/on',active:false})).rejects.toMatchObject({message:expect.stringContaining('operators')});
  await expect((await h.board()).request('project.set',{repo:'octo/on',active:false})).rejects.toMatchObject({message:expect.stringContaining('Sign in')});
  const op=createToken(h.db,'anna');
  await expect(h.tool(op,'project_set',{repo:'octo/nope',active:false})).rejects.toThrow('not a project');
  // The lead's project_set asks the operators; nothing changes until one approves.
  const lead=createToken(h.db,'morsel',Date.now(),'lead');
  const p=await h.tool(lead,'project_set',{repo:'octo/off',active:false,why:'Nobody maintains it this month.'});
  expect(p).toMatchObject({proposed:true,room:'#operators'});
  expect(isPaused(h.db,'octo/off')).toBe(false);
  expect(await h.tool(lead,'project_set',{repo:'octo/off',active:false,why:'Nobody maintains it this month.'})).toEqual({...p,already:true});
  // Proposing what already is: nothing to ask.
  expect(await h.tool(lead,'project_set',{repo:'octo/on',active:true})).toEqual({repo:'octo/on',active:true,changed:false});
  const boss=await h.board(h.signIn('boss',70));
  const needs=(await boss.request('needs.list')).needs;
  expect(needs).toEqual([expect.objectContaining({kind:'question',room:'#operators',request:p.request,options:[{label:'approve'},{label:'deny'}],to:'operators'})]);
  expect(needs[0].text).toContain('octo/off');
  expect(needs[0].text).toContain('Nobody maintains it this month.');
  // The lead's own answer decides nothing; an operator's approve switches it.
  await h.tool(lead,'room_post',{room:'#operators',text:'approve',kind:'answer',reply_to:p.request});
  await Bun.sleep(20);
  expect(isPaused(h.db,'octo/off')).toBe(false);
  await boss.request('room.post',{room:'#operators',kind:'answer',reply_to:p.request,text:'approve'});
  expect(await until(()=>isPaused(h.db,'octo/off'))).toBe(true);
  expect(events(h,'project.paused')).toEqual([{subject:'octo/off',by:{login:'boss'}}]);
  expect(events(h,'project.proposal.decided')).toEqual([expect.objectContaining({subject:String(p.request),repo:'octo/off',active:false,outcome:'off'})]);
  // A lead token on the bus proposes as well; a denial leaves it as it is.
  const bus=await h.connect(lead);
  const q=await bus.request('project.set',{repo:'octo/off',active:true});
  expect(q).toMatchObject({proposed:true});
  await h.tool(op,'room_post',{room:'#operators',text:'deny',kind:'answer',reply_to:q.request});
  await Bun.sleep(20);
  expect(isPaused(h.db,'octo/off')).toBe(true);
  expect(events(h,'project.proposal.decided').at(-1)).toMatchObject({subject:String(q.request),outcome:'denied'});
  // projects_list, for the lead and operators; the board's snapshot and the public API say paused too.
  expect((await h.tool(lead,'projects_list')).projects).toEqual([{repo:'octo/off',active:false,watch_ci:false,autofill:true,work:'auto',open:2,live:2},{repo:'octo/on',active:true,watch_ci:false,autofill:true,work:'auto',open:2,live:2}]);
  expect((await boss.request('snapshot')).board.projects).toEqual([{repo:'octo/off',paused:true},{repo:'octo/on',paused:false}]);
  const api=await (await fetch(h.url+'/api/v1/projects')).json() as {items:{repo:string,paused:boolean}[]};
  expect(api.items.map(i=>[i.repo,i.paused])).toEqual([['octo/off',true],['octo/on',false]]);
 }finally{await h.stop()}
});

test('kinetic-hub project list, on and off',()=>{
 const dir=mkdtempSync(join(tmpdir(),'kinetic-projects-'));
 try{
  const path=join(dir,'hub.db');
  const entry=join(import.meta.dir,'kinetic-hub.ts');
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('KINETIC_HUB_')));
  const run=(...args:string[])=>{const r=Bun.spawnSync([process.execPath,entry,...args,`--db=${path}`],{env,stdin:'ignore',stdout:'pipe',stderr:'pipe'});return {code:r.exitCode,out:r.stdout.toString(),err:r.stderr.toString()}};
  expect(run('project','list')).toMatchObject({code:0,err:expect.stringContaining('No projects yet')});
  const db=openDatabase(path);
  for(const [repo_id,full_name,active] of [[1,'octo/a',1],[2,'octo/b',1],[3,'octo/gone',0]] as const)db.insert('projects',{repo_id,full_name,installation_id:2,active,synced_at:3});
  db.insert('task',{repo:'octo/b',kind:'issue',number:1,ref:'main',role:'fix',title:'t',state:'open',created_at:1});
  db.close();
  expect(run('project','list')).toMatchObject({code:0,out:'octo/a\ton\nocto/b\ton\t1 live, 1 queued\n'});
  expect(run('project','off','octo/b')).toMatchObject({code:0,err:expect.stringContaining('octo/b is paused')});
  expect(run('project','off','octo/b')).toMatchObject({code:0,err:'octo/b is already paused.\n'});
  expect(run('project','list').out).toBe('octo/a\ton\nocto/b\tpaused\t1 live, 1 queued\n');
  expect(run('project','on','OCTO/B')).toMatchObject({code:0,err:expect.stringContaining('octo/b is on')});
  expect(run('project','off','octo/gone')).toMatchObject({code:1,err:expect.stringContaining('not a project')});
  expect(run('project','off','not a repo').code).toBe(2);
  expect(run('project','pause','octo/a').code).toBe(2);
  const check=openDatabase(path);
  expect(check.find('event',{type:like('project.%')},{order:'seq',cols:['seq','type','subject']}).map(({type,subject})=>({type,subject}))).toEqual([{type:'project.paused',subject:'octo/b'},{type:'project.resumed',subject:'octo/b'}]);
  check.close();
 }finally{rmSync(dir,{recursive:true,force:true})}
});

test('a node\'s project picker offers active projects, and shows a chosen one that is paused',()=>{
 const p:Picker={all:false,chosen:['octo/off'],items:[{repo:'octo/on'},{repo:'octo/off',paused:true},{repo:'octo/idle',paused:true}],filter:'',focus:0,status:'ready'};
 expect(rows(p).map(r=>r.kind==='repo'?`${r.repo}${r.item?.paused?' (paused)':''}`:r.kind)).toEqual(['all','octo/off (paused)','octo/on']);
});
