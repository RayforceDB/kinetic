import {test,expect} from 'bun:test';
import {existsSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {startHub} from '../hub/testing';
import {startNode} from './node';
import {Rdb} from './rdb';
import {writeSettings} from './settings';
import {fixtureRepo,fakeClaude} from './fixtures';

// A message cut in the agent's inbox (#294), on the real hub and node: the running agent takes the pointer from what its
// hook showed it and calls room_read with its own token (fake-claude.ts, room-read).
for(const [where,room] of [["the item's room",'#octo/demo/3'],['a public room, by mention','#lobby'],
 ['a public room named like the inbox','#ops/.kinetic/inbox']] as const)
 test(`the pointer of a cut message returns it alone and whole, after 205 earlier messages and before later ones: ${where}`,async()=>{
  const h=await startHub(),root=mkdtempSync(join(tmpdir(),'kinetic-pointer-'));
  const {gitBase}=fixtureRepo(root),n=h.pairNode({login:'contributor',id:77});
  const [state,log,go]=['state','log','go'].map(d=>{const p=join(root,d);mkdirSync(p);return p}) as [string,string,string];
  const db=new Rdb({dir:join(state,'node.rdb')});
  db.insert('device',{id:1,account:'a',publicKey:n.publicKey,approved:1,login:'contributor',hub:h.url});
  writeSettings(db,{enabled:true,agents:1});
  const node=startNode({db,origin:h.url,publicKey:n.publicKey,key:n.privateKey,bins:{claude:fakeClaude(root)},state:root,work:join(root,'work'),gitBase,
   env:{FAKE_MODE:'room-read',FAKE_LOG:log,FAKE_GO:go,FAKE_HUB:h.url},tools:async()=>({})});
  const until=async(f:()=>boolean)=>{const end=Date.now()+15000;while(!f()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(25)}};
  const events=(type:string):any[]=>h.db.find<{subject:string,data:string}>('event',{type},{order:'seq',cols:['subject','data']}).map(e=>({subject:e.subject,...JSON.parse(e.data)}));
  const states=(seq:number)=>events('room.delivered').filter(e=>e.seq===seq).map(e=>e.state);
  const logged=(prefix:string)=>readdirSync(log).filter(f=>f.startsWith(prefix)).map(f=>readFileSync(join(log,f),'utf8'));
  try{
   await until(()=>node.bus.online());
   const id=String(h.hub.coord.open({repo:'octo/demo',kind:'issue',number:3,ref:'main',role:'fix',title:'Fix the readme',authorId:1}).id);
   await until(()=>node.snapshot().running.some(r=>r.task===id&&r.phase==='running')&&logged('call-').length===1);
   const own=JSON.parse(logged('call-')[0]!).mcp.mcpServers.kinetic.headers.Authorization.replace('Bearer ','') as string;
   const lead=h.token('morsel'),open=room!=='#octo/demo/3',to=open?`@agent:${id} `:'';
   if(open&&room!=='#lobby')await h.tool(lead,'room_create',{room,public:true});
   const post=async(room:string,text:string)=>(await h.tool(lead,'room_post',{room,text})).seq as number;
   // Written to the store at once: posts are limited per minute. The agent sees each, by its room or by mention.
   h.hub.store.write(emit=>{for(let i=0;i<205;i++)emit('room.message',room,{from:{kind:'person',login:'maint'},kind:'message',text:`earlier ${i}`,mentions:[`agent:${id}`]},open)});
   // An emoji lies across unit 8,000.
   const text=(to+'x'.repeat(7999-to.length)+'😀 and what comes after the cut. ').padEnd(12000,'y')+'THE END';
   const cut=await post(room,text);
   // The first page of the room, all that its name alone gives, does not reach it.
   const page=await h.tool(own,'room_read',{room}) as {seq:number}[];
   expect(page.length).toBe(200);
   expect(page.every(m=>m.seq<cut)).toBe(true);
   await until(()=>existsSync(join(log,'inbox.md')));
   // Later arrivals, in this room and in another, wait in the inbox as the agent makes the call.
   const later=[await post(room,`${to}later, here`),await post('#lobby',`@agent:${id} later, in the lobby`)];
   await until(()=>later.every(seq=>states(seq).length===1));
   writeFileSync(join(go,'call'),'');writeFileSync(join(go,'result'),'');
   await until(()=>events('task.journal').some(e=>JSON.stringify(e).includes('"tool_use_id":"toolu_r"')));
   for(const seq of later)expect(states(seq)).toEqual(['delivered']);
   writeFileSync(join(go,'hook'),'');
   await until(()=>events('task.done').some(e=>e.subject===id));

   const pointer=`room_read {room: "${room}", since: ${cut-1}, limit: 1}`,first=readFileSync(join(log,'shown-1.txt'),'utf8');
   expect(first).toContain(`[Kinetic room message #${cut} in ${room} `);
   expect(first).toContain(pointer);
   expect(first).not.toContain('THE END');
   expect(first.isWellFormed()).toBe(true);
   expect(readFileSync(join(log,'inbox.md'),'utf8')).toBe(first);
   const answer=JSON.parse(readFileSync(join(log,'answer.json'),'utf8'));
   expect(answer.input).toEqual({room,since:cut-1,limit:1});
   expect(answer.error).toBe(false);
   expect(JSON.parse(answer.result).map((m:any)=>[m.seq,m.room,m.text])).toEqual([[cut,room,text]]);
   // Each message was shown by the hook once, and only then read.
   const shown=logged('shown-').join('');
   for(const seq of [cut,...later])expect(shown.split(`[Kinetic room message #${seq} `).length-1).toBe(1);
   await until(()=>[cut,...later].every(seq=>states(seq).length===2));
   for(const seq of [cut,...later])expect(states(seq)).toEqual(['delivered','read']);
  }finally{await node.stop(3000);db.close();await h.stop();rmSync(root,{recursive:true,force:true})}
 },30000);
