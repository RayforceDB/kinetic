import {test,expect} from 'bun:test';
import {checkFromHub} from '../shared/bus';
import {renderContext} from '../shared/context';
import {contextArg,resolveContext} from './context';
import {fakeGitHub,startHub} from './testing';

// The notes task_instruct and item_give push to a working agent (#293): one longer than a node takes, heading included,
// is refused whole before anything changes; what is pushed goes out after the commit. The same with a real node:
// src/node/hub-integration.test.ts.

const repo='octo/project',limit=16*1024;
const bytes=(s:string)=>Buffer.byteLength(s);
// Exactly n bytes of ch, filled up with x.
const fill=(n:number,ch='x')=>ch.repeat(Math.floor(n/bytes(ch)))+'x'.repeat(n%bytes(ch));

async function world(){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 gh.items.get(repo)!.push({number:3,title:'Parser hangs',labels:[],user:{id:42,login:'maintainer'}},
  {number:4,title:'A streaming API',labels:[],user:{id:42,login:'maintainer'},pr:{head:'d'.repeat(40),headRef:'stream'}});
 const h=await startHub({fake:gh});
 await h.hub.start();
 const op=h.token('chief'),pair=h.pairNode({login:'worker',id:501});
 const join=async()=>{const c=await h.connect(pair);await c.request('ready',{agents:1,projects:'all',context:true,drafts:true});return c};
 const node=await join();
 const id=Number((await h.tool(op,'item_give',{repo,number:3,role:'fix'})).task);
 expect((await node.next('task.assign')).attempt).toBe(1);
 const row=(n=id)=>h.db.get<Record<string,any>>('task',{id:n})!;
 // All that a refused call must leave as it was: the task and the event log.
 const state=(n=id)=>JSON.stringify([row(n),h.db.num('(max (at $event \'seq))')]);
 const instruct=(a:Record<string,unknown>)=>h.tool(op,'task_instruct',{task:String(id),...a});
 const give=(a:Record<string,unknown>)=>h.tool(op,'item_give',{repo,number:3,role:'fix',...a});
 // The next note the node gets, which its validator takes.
 const note=async()=>{const m=await node.next('room.message');expect(checkFromHub['room.message'](m)).not.toBeNull();return m};
 const refusal=(p:Promise<unknown>)=>p.then(()=>{throw Error('not refused')},(e:Error)=>e.message);
 // Eight references whose note to a working agent is exactly n bytes.
 const posts:number[]=[];
 for(let i=0;i<8;i++)posts.push(h.hub.rooms.post({kind:'lead',name:'chief',key:'t:chief'},'#lobby','SECRET-EXCERPT '+'e'.repeat(1500)).seq);
 const contextOf=async(n:number,scope?:'partial'|'fix')=>{
  const refs=posts.map(message=>({message,note:'n'}));
  const size=bytes(`Related work for this task:\n\n${renderContext(await resolveContext(h.db,null,contextArg(refs)),scope)}`);
  let more=n-size;
  for(const r of refs){const add=Math.min(499,more);r.note+='n'.repeat(add);more-=add}
  expect(more).toBe(0);
  return refs;
 };
 return {gh,h,op,node,join,id,row,state,instruct,give,note,refusal,contextOf};
}

for(const ch of ['x','é','€','😀','e\u0301'])
 test(`instructions at the limit of a working agent's note, one byte under and over it, in ${bytes(ch)}-byte text (${JSON.stringify(ch)})`,async()=>{
  const {h,node,id,row,state,instruct,give,note,refusal}=await world();
  try{
   const over=async(call:Promise<unknown>,size:number,way:string)=>{
    const said=await refusal(call);
    expect(said).toBe(`Nothing was changed: an agent is working on task ${id}, and the note to it would be ${size} bytes with its heading, ${size-limit} over the ${limit} a node takes. ${way}`);
   };
   const way='Shorten the text, or give its first part and append the rest (split it at a blank line).';
   // First instructions, replaced or appended: 29 bytes of heading.
   let was=state();
   await over(instruct({instructions:fill(16_356,ch)}),limit+1,way);
   await over(instruct({instructions:fill(16_356,ch),append:true}),limit+1,way);
   await over(give({instructions:fill(16_356,ch)}),limit+1,way);
   expect(state()).toBe(was);
   expect(await instruct({instructions:fill(16_355,ch)})).toMatchObject({length:16_355,delivered:true});
   expect(bytes((await note()).text)).toBe(limit);
   expect(row().instructions).toBe(fill(16_355,ch));
   // A replacement: 61.
   was=state();
   await over(instruct({instructions:fill(16_324,ch)}),limit+1,way);
   await over(give({instructions:fill(limit,ch)}),16_445,way);
   expect(state()).toBe(was);
   expect((await give({instructions:fill(16_323,ch)})).instructions).toEqual({task:String(id),delivered:true});
   expect(bytes((await note()).text)).toBe(limit);
   expect(row().instructions).toBe(fill(16_323,ch));
   // An addition: 42.
   await instruct({instructions:'Short.'});await note();
   was=state();
   await over(instruct({instructions:fill(16_343,ch),append:true}),limit+1,way);
   expect(state()).toBe(was);
   expect(await instruct({instructions:fill(16_342,ch),append:true})).toMatchObject({length:16_350,delivered:true});
   expect(bytes((await note()).text)).toBe(limit);
   // The way out: the first part, then the rest, is the whole text.
   const whole=fill(9000,ch)+'\n\n'+fill(limit-9002,ch);
   await over(instruct({instructions:whole}),16_445,way);
   const [a,b]=whole.split('\n\n') as [string,string];
   await instruct({instructions:a});await instruct({instructions:b,append:true});
   await note();await note();
   expect(row().instructions).toBe(whole);
   // Withdrawn: always told.
   expect(await instruct({instructions:''})).toMatchObject({length:0,delivered:true});
   expect((await note()).text).toStartWith('The instructions for this task were withdrawn');
   expect(row().instructions).toBeNull();
   await Bun.sleep(30);
   expect(node.seen('room.message')).toEqual([]);
  }finally{await h.stop()}
 });

test('context for a working agent is pushed whole or refused, by both tools, also when only the scope changes',async()=>{
 const {h,node,row,state,instruct,give,note,refusal,contextOf}=await world();
 try{
  const over=(said:string,n:number)=>{
   expect(said).toEndWith(`the note to it would be ${n} bytes with its heading, ${n-limit} over the ${limit} a node takes. Give context with fewer entries or shorter notes.`);
   expect(said).not.toContain('SECRET-EXCERPT');
  };
  const was=state();
  over(await refusal(instruct({context:await contextOf(limit+1)})),limit+1);
  over(await refusal(give({context:await contextOf(limit+1)})),limit+1);
  expect(state()).toBe(was);
  const r=await instruct({context:await contextOf(limit)});
  expect(r.delivered).toBe(true);
  const m=await note();
  expect(m.seq).toBe(r.message);
  expect(bytes(m.text)).toBe(limit);
  expect(m.text).toBe(`Related work for this task:\n\n${renderContext(JSON.parse(row().context))}`);
  // The scope alone tells the agent its related work with it: the same limit.
  const full=state();
  expect(await refusal(give({scope:'fix'}))).toEndWith('Give context with fewer entries or shorter notes.');
  expect(state()).toBe(full);
  await give({scope:'fix',context:await contextOf(limit,'fix')});
  expect(bytes((await note()).text)).toBe(limit);
  await instruct({context:[]});
  expect((await note()).text).toBe('Related work for this task:\n\nScope: fix. This task is meant to resolve the issue completely.');
  await Bun.sleep(30);
  expect(node.seen('room.message')).toEqual([]);
 }finally{await h.stop()}
});

test('a refused mixed update changes no field, records no event and sends nothing, whichever part is too long',async()=>{
 const {h,node,row,state,instruct,give,note,refusal,contextOf}=await world();
 try{
  const small=await contextOf(13_000),big=await contextOf(limit+1);
  // What the task had: each part must stay.
  await give({why:'First.',priority:3,requires:['cc'],instructions:'Keep these.',context:small.slice(0,1),scope:'fix'});
  await note();await note();
  const was=state();
  const secret='SECRET-TEXT ',long=secret+fill(16_324-secret.length);
  for(const said of [
   // The context last, after requires and instructions that fit.
   await refusal(instruct({requires:['rust'],instructions:secret,context:big})),
   await refusal(instruct({requires:['rust'],instructions:secret,append:true,context:big})),
   await refusal(instruct({requires:['rust'],instructions:'',context:big})),
   await refusal(instruct({requires:['rust'],instructions:long,context:small})),
   await refusal(give({why:secret,priority:9,requires:['rust'],instructions:secret,context:big,scope:'partial'})),
   await refusal(give({why:secret,priority:9,requires:['rust'],instructions:long,context:small,scope:'partial'})),
   // Over what a task keeps: as before, but now with nothing applied.
   await refusal(instruct({requires:['rust'],instructions:secret+fill(16_370),append:true}))]){
   expect(said).toMatch(/16384/);
   expect(said).not.toContain('SECRET');
   expect(state()).toBe(was);
  }
  // The same call again, short enough, does all of it: one note for the instructions, one for the context.
  const r=await instruct({requires:['rust'],instructions:'Do that.',context:small});
  expect(r).toMatchObject({requires:['rust'],length:8,delivered:true});
  const [first,second]=[await note(),await note()];
  expect(first).toMatchObject({seq:r.message,text:'The instructions for this task were replaced. They are now:\n\nDo that.'});
  expect(second.text).toStartWith('Related work for this task:');
  expect(row()).toMatchObject({instructions:'Do that.',requires:'["rust"]',priority:3,why:'First.'});
  await Bun.sleep(30);
  expect(node.seen('room.message')).toEqual([]);
 }finally{await h.stop()}
});

test('with no agent working the full 16 KiB are kept, for the next attempt too; a lost node is not one that was sent the note',async()=>{
 const {h,node,join,id,row,instruct,give,contextOf}=await world();
 try{
  // The connection goes: nobody works on it, and the answer says so.
  await node.close();
  while(row().state!=='open')await Bun.sleep(5);
  const text=fill(limit,'é'),context=await contextOf(limit+300);
  expect(await instruct({instructions:text,context})).toEqual({task:String(id),length:limit,delivered:false,context:expect.any(Array),notes:expect.any(Array)});
  expect((await give({instructions:text})).instructions).toEqual({task:String(id),delivered:false});
  // It comes back, and every attempt gets both exactly.
  const again=await join();
  for(const attempt of [2,3]){
   const a=await again.next('task.assign');
   expect([a.attempt,a.instructions===text,a.context.length]).toEqual([attempt,true,8]);
   expect(a.context).toEqual(JSON.parse(row().context));
   if(attempt===2)await again.request('task.yield',{task:String(id),attempt,reason:'paused'});
  }
  expect(again.seen('room.message')).toEqual([]);
 }finally{await h.stop()}
});

test('delivered says the note was sent to the node: false when it could not be, though an attempt runs',async()=>{
 const {h,op,id,row,instruct}=await world();
 try{
  // An attempt the hub still counts as running on a node it has no connection to.
  h.db.update('attempt',{task:id,outcome:null},{node:'gone'});
  expect(await instruct({instructions:'Only the lexer.'})).toMatchObject({delivered:false,message:expect.any(Number)});
  expect((await h.tool(op,'item_give',{repo,number:3,role:'fix',instructions:'Only the parser.'})).instructions).toEqual({task:String(id),delivered:false});
  expect(row().instructions).toBe('Only the parser.');
 }finally{await h.stop()}
});

test('a give that supersedes the running task opens the new one with what it gives, and sends the old agent no note',async()=>{
 const {gh,h,node,id,row,give,contextOf}=await world();
 try{
  // The default branch moved on: the same give opens a new task there.
  gh.push(repo,'main',{'src/parser.ts':'export {};\n'});
  const r=await give({instructions:'At the new head.',context:(await contextOf(13_000)).slice(0,2),scope:'fix'});
  expect(Number(r.task)).not.toBe(id);
  expect(row().state).toBe('superseded');
  expect(r.instructions).toEqual({task:r.task,delivered:false});
  await node.request('task.yield',{task:String(id),attempt:1,reason:'paused'}).catch(()=>{});
  const a=await node.next('task.assign');
  expect(a).toMatchObject({task:r.task,instructions:'At the new head.',scope:'fix'});
  expect(a.context.length).toBe(2);
  expect(node.seen('room.message')).toEqual([]);
 }finally{await h.stop()}
});

test('what the hub adds itself is not refused for a note it does not push; a give its own part does not fit is refused whole',async()=>{
 const {h,op,node,id,row,state,refusal,contextOf}=await world();
 try{
  const hub={token:'hub',scope:'hub'};
  h.hub.coord.instruct(id,fill(limit),{by:hub});
  expect(row().instructions).toBe(fill(limit));
  const context=await resolveContext(h.db,null,contextArg(await contextOf(limit+100)));
  h.hub.coord.setContext(id,context,undefined,hub);
  expect(JSON.parse(row().context)).toEqual(context);
  // A review at work on a pull request that carries a retired role's findings: they are added after what is given.
  h.hub.coord.cancel(id,'next');
  const old=h.db.insert('task',{repo,kind:'pr',number:4,ref:'d'.repeat(40),base:'main',role:'design-review',title:'A streaming API',state:'done',output:'The key is wrong.\nVERDICT: changes',verdict:'changes',created_at:1,ended_at:2}).id;
  const review=Number((await h.tool(op,'item_give',{repo,number:4,role:'review'})).task);
  while(row(review).state!=='assigned')await Bun.sleep(5);
  expect(row(review).instructions).toContain(`DISPOSITION: ${old} addressed`);
  const was=state(review);
  expect(await refusal(h.tool(op,'item_give',{repo,number:4,role:'review',priority:7,instructions:fill(16_300)}))).toContain('at most 16384 bytes');
  expect(state(review)).toBe(was);
  await Bun.sleep(30);
  expect(node.seen('room.message')).toEqual([]);
 }finally{await h.stop()}
});
