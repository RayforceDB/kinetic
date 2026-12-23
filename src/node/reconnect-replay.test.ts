import {test,expect} from 'bun:test';
import {generateKeyPairSync} from 'node:crypto';
import {startHub,type PairedNode,type StartedHub} from '../hub/testing';
import {notify,PROTOCOL,reply,type TaskAssign} from '../shared/bus';
import {buildPrompt} from './agent-run';
import {busClient} from './bus-client';
import {outbox} from './outbox';
import {busUrl} from './pair';
import {Rdb} from './rdb';

// Issue #224: after a reconnect the node said ready before it sent what its outbox held, so the hub
// handed a lost task straight back to it without the journal and checkpoint the lost attempt left.
// The real hub, the node's real bus client and outbox; the agent is left out. Synthetic data only.
const patch=(line:string)=>`diff --git a/notes/a.txt b/notes/a.txt\nnew file mode 100644\n--- /dev/null\n+++ b/notes/a.txt\n@@ -0,0 +1 @@\n+${line}\n`;
const until=async(f:()=>boolean,ms=10000)=>{const end=Date.now()+ms;while(!f()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(10)}};

function node(h:StartedHub,pair:PairedNode){
 const db=new Rdb(),box=outbox(db),got:TaskAssign[]=[],sent:string[]=[];
 // Every frame the node sends, in order, by method.
 class Socket extends WebSocket{override send(d:string){sent.push(JSON.parse(d).method??'reply');super.send(d)}}
 let c:ReturnType<typeof busClient>|null=null;
 return {box,got,sent,
  start(){
   c=busClient({url:busUrl(h.url),publicKey:pair.publicKey,key:pair.privateKey,outbox:box,WebSocket:Socket as unknown as typeof WebSocket,
    ready:()=>({agents:1,projects:'all'}),assign:a=>{got.push(a);return {ok:true}},cancel:()=>{}});
   c.start();return c;
  },
  stop(){c?.stop();c=null},
  close(){c?.stop();db.close()},
 };
}

async function setup(){
 const h=await startHub();
 const events=(type:string,subject?:string)=>h.db.find<{seq:number,subject:string,data:string}>('event',{type},{order:'seq',cols:['seq','subject','data']})
  .filter(e=>subject===undefined||e.subject===subject).map(e=>({seq:e.seq,...JSON.parse(e.data)}));
 const open=(number:number)=>String(h.hub.coord.open({repo:'octo/demo',kind:'issue',number,ref:'main',role:'fix',title:`Synthetic ${number}`,authorId:1}).id);
 const outcome=(id:string,n:number)=>(h.db.get('attempt',{task:Number(id),n}) as {outcome:string|null}|null)?.outcome;
 return {h,events,open,outcome};
}

test('a same-node reconnect sends the queued journal and checkpoint before ready: the next attempt starts with them',async()=>{
 const {h,events,open,outcome}=await setup(),pair=h.pairNode({login:'contributor',id:77}),a=node(h,pair);
 try{
  a.start();
  const id=open(3);
  await until(()=>a.got.length===1);
  a.box.put('task.journal',{task:id,attempt:1,n:1,entries:[{type:'assistant',text:'synthetic step one'}]});
  a.box.put('task.checkpoint',{task:id,attempt:1,n:1,patch:patch('one')});
  await until(()=>!a.box.size());
  // The transport goes; the hub ends the attempt. What the agent did meanwhile waits in the outbox.
  a.stop();
  await until(()=>outcome(id,1)==='lost');
  a.box.put('task.journal',{task:id,attempt:1,n:2,entries:[{type:'user',text:'synthetic final check: 3 pass, 0 fail'}]});
  a.box.put('task.checkpoint',{task:id,attempt:1,n:2,patch:patch('two')});
  a.sent.length=0;
  a.start();
  await until(()=>a.got.length===2&&!a.box.size());
  const next=a.got[1]!;
  expect(next.attempt).toBe(2);
  // The hub stored both before it assigned the next attempt, to this node.
  const assigned=events('task.assigned',id).find(e=>e.attempt===2)!;
  expect(assigned.node).toBe(pair.pin);
  const journal=events('task.journal',id).find(e=>e.n===2)!,checkpoint=events('task.checkpoint',id).find(e=>e.n===2)!;
  expect(journal.seq).toBeLessThan(assigned.seq);expect(checkpoint.seq).toBeLessThan(assigned.seq);
  // The assignment carries them, and so does the task's stored patch.
  expect(next.journal.map(e=>e.text)).toEqual(['synthetic step one','synthetic final check: 3 pass, 0 fail']);
  expect(next.patch).toBe(patch('two'));
  expect((h.db.get('task',{id:Number(id)}) as {patch:string}).patch).toBe(patch('two'));
  const prompt=buildPrompt(next);
  expect(prompt).toContain('## Continuation — attempt 2');
  expect(prompt).toContain('2 delivered events');
  expect(prompt).toContain('Task patch applied');
  // On the wire: both rows, then ready.
  expect(a.sent.slice(0,4)).toEqual(['auth','task.journal','task.checkpoint','ready']);

  // The same rows again (a lost answer): duplicates, nothing added.
  const count=()=>events('task.journal',id).length+events('task.checkpoint',id).length;
  const before=count();
  expect(h.hub.coord.journal(pair.pin,{task:id,attempt:1,n:2,entries:[{type:'user',text:'synthetic final check: 3 pass, 0 fail'}]})).toEqual({duplicate:true});
  expect(h.hub.coord.checkpoint(pair.pin,{task:id,attempt:1,n:2,patch:patch('two')})).toEqual({duplicate:true});
  a.box.put('task.journal',{task:id,attempt:1,n:2,entries:[{type:'user',text:'synthetic final check: 3 pass, 0 fail'}]});
  a.box.put('task.checkpoint',{task:id,attempt:1,n:2,patch:patch('two')});
  await until(()=>!a.box.size());
  expect(count()).toBe(before);

  // Evidence of the old attempt that comes after the new one was assigned is kept in the history,
  // but it is not in that assignment, and its checkpoint does not replace the new attempt's patch.
  a.box.put('task.journal',{task:id,attempt:1,n:3,entries:[{type:'assistant',text:'synthetic late entry'}]});
  a.box.put('task.checkpoint',{task:id,attempt:1,n:3,patch:patch('late')});
  await until(()=>!a.box.size());
  expect(events('task.journal',id).some(e=>e.n===3)).toBe(true);
  expect(next.journal.some(e=>e.text==='synthetic late entry')).toBe(false);
  expect((h.db.get('task',{id:Number(id)}) as {patch:string}).patch).toBe(patch('two'));

  // A result of the old attempt once the new one runs is refused as stale and dropped; the new attempt goes on.
  a.box.put('task.done',{task:id,attempt:1,output:'synthetic old result',patch:patch('old')});
  await until(()=>!a.box.size());
  expect(outcome(id,1)).toBe('lost');expect(outcome(id,2)).toBe(null);
  expect((h.db.get('task',{id:Number(id)}) as {state:string}).state).toBe('assigned');
 }finally{a.close();await h.stop()}
},30000);

test('a queued partial checkpoint (#225) is an omission of the next attempt, whose queued result is refused; a queued complete one clears its own attempt\'s',async()=>{
 const {h,events,open,outcome}=await setup(),pair=h.pairNode({login:'contributor',id:77}),a=node(h,pair);
 const offline=async(id:string,n:number,put:()=>void)=>{a.stop();await until(()=>outcome(id,n)==='lost');put();a.start()};
 const saved=(id:string)=>h.db.get('task',{id:Number(id)}) as {state:string,patch:string,omitted:string|null};
 try{
  a.start();
  const id=open(3);
  await until(()=>a.got.length===1);
  a.box.put('task.checkpoint',{task:id,attempt:1,n:1,patch:patch('one'),omitted:['nested/']});
  await until(()=>!a.box.size());
  // Cleaned up while offline: the whole capture is stored before the next attempt is assigned, which lacks nothing.
  await offline(id,1,()=>a.box.put('task.checkpoint',{task:id,attempt:1,n:2,patch:patch('two')}));
  await until(()=>a.got.length===2&&!a.box.size());
  expect(a.got[1]).toMatchObject({attempt:2,patch:patch('two')});expect(a.got[1]!.omitted).toBeUndefined();
  // A partial capture made while offline: the next attempt has its edits, and is told in its prompt.
  await offline(id,2,()=>a.box.put('task.checkpoint',{task:id,attempt:2,n:1,patch:patch('three'),omitted:['nested/']}));
  await until(()=>a.got.length===3&&!a.box.size());
  expect(a.got[2]).toMatchObject({attempt:3,patch:patch('three'),omitted:['nested/']});
  expect(buildPrompt(a.got[2]!)).toContain('"nested/" (1 untracked nested Git repository)');
  // The result it queued offline is refused, the task ends once, and sending the result again changes nothing.
  const done={task:id,attempt:3,output:'synthetic result',patch:patch('done')};
  await offline(id,3,()=>{a.box.put('task.checkpoint',{task:id,attempt:3,n:1,patch:patch('done')});a.box.put('task.done',done)});
  await until(()=>!a.box.size()&&saved(id).state==='abandoned');
  a.box.put('task.done',done);await until(()=>!a.box.size());await Bun.sleep(50);
  expect(saved(id)).toMatchObject({state:'abandoned',patch:patch('done'),omitted:expect.stringContaining('nested/')});
  expect(events('task.done')).toEqual([]);expect(events('task.abandoned',id)).toHaveLength(1);
  expect(a.got.length).toBe(3);expect(h.db.count('draft_revision')).toBe(0);
 }finally{a.close();await h.stop()}
},30000);

test('a result queued before the reconnect is taken while nobody else has the task, and the task is not handed out again',async()=>{
 const {h,events,open,outcome}=await setup(),pair=h.pairNode({login:'contributor',id:77}),a=node(h,pair);
 try{
  a.start();
  const id=open(3);
  await until(()=>a.got.length===1);
  a.stop();
  await until(()=>outcome(id,1)==='lost');
  a.box.put('task.done',{task:id,attempt:1,output:'synthetic result',patch:patch('done')});
  a.start();
  await until(()=>!a.box.size()&&events('node.ready').length>=2);
  await Bun.sleep(50);
  expect(outcome(id,1)).toBe('done');
  expect(a.got.length).toBe(1);
  expect(events('task.assigned',id).length).toBe(1);
 }finally{a.close();await h.stop()}
},30000);

test('ready does not wait for answers: a row the hub refuses for now stays queued, and work is still offered here and to other nodes',async()=>{
 const {h,open,outcome}=await setup(),pa=h.pairNode({login:'contributor',id:77}),pb=h.pairNode({login:'other',id:78});
 const a=node(h,pa),b=node(h,pb);
 const real=h.hub.coord.journal.bind(h.hub.coord);
 let refused=0;
 try{
  a.start();
  const x=open(3);
  await until(()=>a.got.length===1);
  a.stop();
  await until(()=>outcome(x,1)==='lost');
  // Every journal now fails inside the hub (an internal error, which the node retries later).
  h.hub.coord.journal=()=>{refused++;throw Error('synthetic transient failure')};
  a.box.put('task.journal',{task:x,attempt:1,n:1,entries:[{type:'assistant',text:'synthetic'}]});
  a.start();
  await until(()=>a.got.length===2);
  expect(a.got[1]).toMatchObject({task:x,attempt:2});
  expect(refused).toBe(1);
  expect(a.box.size()).toBe(1);
  // Another node is given its work as before.
  b.start();
  const y=open(4);
  await until(()=>b.got.length===1);
  expect(b.got[0]).toMatchObject({task:y,attempt:1});
  expect(a.got.length).toBe(2);
 }finally{h.hub.coord.journal=real;a.close();b.close();await h.stop()}
},30000);

test('a listener that refreshes when the node comes online cannot say ready before the queued rows',()=>{
 const db=new Rdb(),box=outbox(db),sent:{method?:string}[]=[];
 let socket!:{onmessage:(e:{data:string})=>void};
 class Socket{constructor(){socket=this as never}onmessage!:(e:{data:string})=>void;onclose!:()=>void;send(d:string){sent.push(JSON.parse(d))}close(){}}
 const key=generateKeyPairSync('ed25519').privateKey;
 const c=busClient({url:'ws://test.invalid',WebSocket:Socket as unknown as typeof WebSocket,key,publicKey:'test',outbox:box,
  ready:()=>({agents:1,projects:'all'}),assign:()=>({ok:true}),cancel:()=>{},
  onState:s=>{if(s.kind==='online'){expect(sent.map(m=>m.method)).toEqual(['auth','task.journal','task.checkpoint','ready']);c.refresh()}}});
 try{
  box.put('task.journal',{task:'7',attempt:1,n:1,entries:[]});
  box.put('task.checkpoint',{task:'7',attempt:1,n:1,patch:''});
  c.start();
  socket.onmessage({data:JSON.stringify(notify('hello',{protocol:PROTOCOL,nonce:'n',now:1}))});
  socket.onmessage({data:JSON.stringify(reply('r1',{ok:true}))});
  expect(c.online()).toBe(true);
  // One ready, after the rows; the listener's refresh had nothing new to say.
  expect(sent.map(m=>m.method)).toEqual(['auth','task.journal','task.checkpoint','ready']);
 }finally{c.stop();db.close()}
});
