import {expect,test} from 'bun:test';
import {fakeGitHub,startHub} from './testing';
import {createToken} from './tokens';
import {earlierRounds} from './earlier';
import {graph} from './graph';
import {give} from './testing';

const repo='octo/project',room='#octo/project/6';
const patch=(n:number)=>`diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-x\n+y${n}\n`;

test('the writer of the next round gets the journals, notes and reports of the writers before it; a review gets none',async()=>{
 const gh=fakeGitHub();gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'x\n'}});
 gh.items.get(repo)!.push({number:6,title:'Crash',labels:[],user:{id:42,login:'maintainer'}});
 const h=await startHub({fake:gh,autofill:false});
 try{
  await h.hub.start();
  const lead=createToken(h.db,'lead',Date.now(),'lead');
  // Each round is another contributor's node.
  const node=async(login:string,id:number)=>{const c=await h.connect(h.pairNode({login,id}));await c.request('ready',{agents:1,projects:'all',drafts:true});return c};
  const write=async(login:string,id:number,n:number)=>{
   await give(h,repo,6,'fix');
   const c=await node(login,id),a=await c.next('task.assign'),at={task:a.task,attempt:a.attempt};
   await c.request('task.journal',{...at,n:1,agent:'claude',entries:[
    {type:'assistant',agent:'claude',message:{content:[{type:'text',text:`Round ${n}: a lock deadlocks, so a queue.`}]}},
    {type:'user',agent:'claude',message:{content:[{type:'tool_result',content:'o'.repeat(50_000)}]}}]});
   await h.tool(a.mcp.token,'task_note',{text:`Round ${n}: tried a lock, it deadlocks in close().`});
   await c.request('task.done',{...at,output:`Round ${n} done.\nSCOPE: fix`,patch:patch(n)});
   await c.close();
   return a;
  };
  const first=await write('alice',7,1);
  expect(first.earlier).toBeUndefined();
  await give(h,repo,6,'review');
  const r=await node('rita',8),review=await r.next('task.assign');
  expect(review.draft.revision).toBe(1);
  expect(review.earlier).toBeUndefined();
  expect(JSON.stringify(review)).not.toContain('deadlocks');
  await r.request('task.done',{task:review.task,attempt:review.attempt,output:'close() leaks.\nVERDICT: changes',patch:''});
  await r.close();
  const second=await write('bob',9,2);
  expect(second.earlier).toMatchObject([{task:first.task,revision:1,agent:'claude',left_out:0,report:'Round 1 done.\nSCOPE: fix',notes:['Round 1: tried a lock, it deadlocks in close().']}]);
  const [said,printed]=second.earlier[0].journal;
  expect(said.message.content[0].text).toBe('Round 1: a lock deadlocks, so a queue.');
  expect(printed.message.content[0].content).toContain('characters left out');
  expect(JSON.stringify(second.earlier).length).toBeLessThan(4000);
  const third=await write('carol',10,3);
  expect(third.earlier.map((e:any)=>[e.task,e.revision])).toEqual([[first.task,1],[second.task,2]]);
  // On the record: what each round was given.
  expect(h.hub.store.since(0).filter(e=>e.type==='task.earlier').map(e=>[e.subject,(e.data as any).rounds.map((x:any)=>[x.revision,x.events,x.notes,x.left_out])]))
   .toEqual([[second.task,[[1,2,1,0]]],[third.task,[[1,2,1,0],[2,2,1,0]]]]);
  // The graph says it: what continues what, what a review read.
  const kg=graph(h.hub.store),edges=(await h.tool(lead,'graph',{ref:`task:${second.task}`,depth:1})).edges.map((e:any)=>`${e.from} ${e.kind} ${e.to}`);
  const d=kg.roundsBefore(Number(third.task))[0]!.draft;
  expect(edges).toEqual(expect.arrayContaining([`task:${second.task} continues revision:${d}/1`,`task:${second.task} produces revision:${d}/2`]));
  const rev=await h.tool(lead,'graph',{ref:`revision:${d}/1`,depth:1});
  expect(rev.open).toBe(false);
  expect(rev.edges.map((e:any)=>`${e.from} ${e.kind} ${e.to}`).sort()).toEqual([`revision:${d}/1 part-of item:${repo}#6`,`task:${first.task} produces revision:${d}/1`,`task:${review.task} reviews revision:${d}/1`,`task:${second.task} continues revision:${d}/1`].sort());
  expect((await h.tool(lead,'graph',{ref:`revision:${d}/3`,depth:1})).open).toBe(true);
  expect(kg.roundsBefore(Number(review.task))).toEqual([]);
  await expect(h.tool(lead,'link',{from:`task:${third.task}`,to:`revision:${d}/1`,kind:'continues',why:'x'})).rejects.toThrow();
  // Little room: the latest round's journal is the last to go, reports stay.
  const rounds=kg.roundsBefore(Number(third.task)),whole=earlierRounds(h.db,rounds,1e6),size=(v:unknown)=>Buffer.byteLength(JSON.stringify(v));
  expect(whole.map(e=>e.journal.length)).toEqual([2,2]);
  const seen=new Set<string>();
  for(let room=0;room<=size(whole)+400;room+=20){
   const got=earlierRounds(h.db,rounds,room);
   expect(size(got)).toBeLessThanOrEqual(Math.max(room,2));
   if(got.length===2)seen.add(got.map(e=>`${e.journal.length}-${e.left_out}`).join(' '));
  }
  expect([...seen]).toEqual(['0-2 0-2','0-2 1-1','0-2 2-0','1-1 2-0','2-0 2-0']);
 }finally{await h.stop()}
});
