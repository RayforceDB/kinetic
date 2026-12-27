import {test,expect,spyOn} from 'bun:test';
import fs,{existsSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {assignment,fixtureDir,fixtureRepo,fakeAgent} from './fixtures';
import {runAgent} from './agent-run';
import {HOOK_FILE,INBOX_ENV,render} from './harness/inbox';

const message=(seq:number)=>({task:'t1',attempt:1,seq,room:'#task/t1',from:{kind:'person',login:'maint'},kind:'message' as const,text:`private 漢😀 ${seq}`});
async function until(f:()=>boolean){
 const end=Date.now()+4000;
 while(!f()){if(Date.now()>end)throw Error('timed out waiting for inbox');await Bun.sleep(10)}
}
function start(agent:'claude'|'opencode'='claude',mode='slow',beforeSend?:(method:string,params:any)=>void){
 const root=fixtureDir('kinetic-retry-'),state=join(root,'state'),{gitBase}=fixtureRepo(root);
 const bin=fakeAgent(root,agent),events:{method:string,params:any}[]=[];
 // OpenCode returns room_read while the markdown write is still blocked.
 if(agent==='opencode'){
  const part={tool:'kinetic_room_read',callID:'pending',state:{status:'completed',output:JSON.stringify([message(5)])}};
  writeFileSync(bin,`#!/bin/sh
cat >/dev/null
while [ ! -f "${root}/go" ]; do sleep 0.01; done
echo '${JSON.stringify({type:'tool_use',part})}'
exec sleep 20
`);
 }
 let ended=false;
 const run=runAgent(assignment(),{agent,bin,state,gitBase,work:join(root,'work'),env:{FAKE_MODE:mode},send:(method,params)=>{beforeSend?.(method,params);events.push({method,params})}});
 void run.end.then(()=>{ended=true});
 const dir=join(run.dir,'.kinetic/inbox'),md=join(run.dir,'.kinetic/inbox.md');
 const states=(seq:number)=>events.filter(e=>e.method==='room.delivered'&&e.params.seq===seq).map(e=>e.params.state);
 const journal=()=>events.filter(e=>e.method==='task.journal').flatMap(e=>e.params.entries);
 const hook=()=>Bun.spawnSync(['sh',join(state,'hooks',HOOK_FILE),'PostToolUse'],{env:{...process.env,[INBOX_ENV]:dir},stdin:new Blob(['{}'])}).stdout.toString();
 return {root,run,dir,md,states,journal,hook,running:()=>until(()=>run.progress().phase==='running'),
  async [Symbol.asyncDispose](){if(!ended)run.stop('cancel');await run.end;rmSync(root,{recursive:true,force:true})}};
}
// Throw *after* appending, including cuts in the middle of a multibyte character.
function fault(h:ReturnType<typeof start>,fail:(seq:number)=>boolean){
 const append=fs.appendFileSync;
 const spy=spyOn(fs,'appendFileSync').mockImplementation((file,data,options)=>{
  if(file===h.md&&fail(Number(/message #(\d+)/.exec(String(data))![1]))){
   const bytes=Buffer.from(String(data));
   append(file,String(data).includes('message #1 ')?bytes:bytes.subarray(0,bytes.indexOf('漢')+1));
   throw Error(String(data));
  }
  append(file,data,options);
 });
 return {[Symbol.dispose](){spy.mockRestore()}};
}

test('early append fault does not abort launch or the batch; retries without a second push',async()=>{
 await using h=start();let once=true;
 using injection=fault(h,s=>{if(s!==2||!once)return false;once=false;return true});
 for(const seq of [1,1,2,3])h.run.deliver(message(seq));
 await h.running();await until(()=>h.states(2).length>0);
 expect(once).toBe(false);
 expect(readFileSync(h.md,'utf8')).toBe([1,3,2].map(n=>render(message(n))).join(''));
 for(const n of [1,2,3])expect(h.states(n)).toEqual(['delivered']);
});

test('live tmp and publish failures recover separately, without duplicate receipts',async()=>{
 await using h=start();await h.running();
 for(const [seq,folder] of [[1,'tmp'],[2,'new']] as const){
  const obstruction=join(h.dir,folder,`00000000000000${seq}.txt`);
  mkdirSync(obstruction);h.run.deliver(message(seq));h.run.deliver(message(seq));
  expect(h.states(seq)).toEqual([]);rmSync(obstruction,{recursive:true});
 }
 h.run.deliver({...message(3),attempt:2});
 await until(()=>h.states(1).length>0&&h.states(2).length>0);
 for(const n of [1,2]){h.run.deliver(message(n));expect(h.states(n)).toEqual(['delivered'])}
 expect(h.states(3)).toEqual([]);
 expect(readFileSync(h.md,'utf8')).toBe(render(message(1))+render(message(2)));
});

test('a claimed hook stays claimed; read follows delivery, never exhaustion',async()=>{
 await using h=start();await h.running();let blocked=true,attempts=0;
 using injection=fault(h,s=>{if(s===2){attempts++;return true}return s===1&&blocked});
 h.run.deliver(message(1));h.run.deliver(message(2));
 const shown=h.hook();expect(shown).toContain('message #1 ');expect(shown).toContain('message #2 ');
 h.run.deliver(message(1));h.run.deliver(message(3));blocked=false;
 expect(h.states(1)).toEqual([]);
 const notes=()=>h.journal().filter(e=>e.type==='kinetic.note'&&e.text.includes('message #2'));
 await until(()=>notes().length>0);
 expect(h.states(1)).toEqual(['delivered','read']);expect(h.states(2)).toEqual([]);
 expect(h.states(3)).toEqual(['delivered']);
 expect(notes()).toHaveLength(1);expect(notes()[0].text).toContain('exhausted');expect(notes()[0].text).not.toContain('private');
 expect(notes()[0].text).toContain('may already have seen');
 h.run.deliver(message(2));expect(attempts).toBe(4);
 const later=h.hook();expect(later).toContain('message #3 ');expect(later).not.toContain('message #1 ');expect(later).not.toContain('message #2 ');
 expect(readFileSync(h.md,'utf8')).toBe(render(message(3))+render(message(1)));
});

test('pending OpenCode tool evidence survives repair; stop cancels outstanding retries',async()=>{
 await using h=start('opencode');await h.running();let blocked=true,calls=0;
 using injection=fault(h,()=>{calls++;return blocked});
 h.run.deliver(message(5));writeFileSync(join(h.root,'go'),'');
 await until(()=>h.journal().some(e=>e.part?.callID==='pending'));
 expect(h.states(5)).toEqual([]);blocked=false;
 await until(()=>h.states(5).includes('read'));expect(h.states(5)).toEqual(['delivered','read']);
 blocked=true;h.run.deliver(message(6));const before=calls;
 h.run.stop('cancel');await h.run.end;h.run.deliver(message(6));await Bun.sleep(200);
 expect(calls).toBe(before);expect(h.states(6)).toEqual([]);expect(existsSync(h.run.dir)).toBe(false);
});

test('a failed restoration fences later appends until a complete rewrite succeeds',async()=>{
 await using h=start();await h.running();let once=true;
 using injection=fault(h,s=>{if(s!==2||!once)return false;once=false;return true});
 h.run.deliver(message(1));
 const stage=join(h.dir,'tmp/inbox.md');mkdirSync(stage);
 h.run.deliver(message(2));h.run.deliver(message(3));
 expect(h.states(3)).toEqual([]);rmSync(stage,{recursive:true});
 await until(()=>h.states(2).length>0&&h.states(3).length>0);
 expect(readFileSync(h.md,'utf8')).toBe([1,2,3].map(n=>render(message(n))).join(''));
});

test('normal end retires pending writes and ignores late pushes',async()=>{
 await using h=start('claude','edit');let calls=0;
 using injection=fault(h,()=>{calls++;return true});
 h.run.deliver(message(2));expect((await h.run.end).outcome).toBe('done');
 const end=calls;expect(end).toBeGreaterThan(1);
 expect(h.journal().filter(e=>e.type==='kinetic.note'&&e.text.includes('message #2'))).toHaveLength(1);
 h.run.deliver(message(2));await Bun.sleep(450);
 expect(calls).toBe(end);expect(h.states(2)).toEqual([]);
});

test('exhaustion can restore a torn append even when all earlier repairs failed',async()=>{
 await using h=start();await h.running();h.run.deliver(message(1));
 using injection=fault(h,s=>s===2);
 const rename=fs.renameSync;let repairs=0;
 const spy=spyOn(fs,'renameSync').mockImplementation((from,to)=>{
  if(to===h.md&&++repairs<=4)throw Error('restore failed');
  rename(from,to);
 });
 try{
  h.run.deliver(message(2));
  await until(()=>h.journal().some(e=>e.type==='kinetic.note'&&e.text.includes('exhausted')));
  expect(readFileSync(h.md,'utf8')).toBe(render(message(1)));
  expect(h.states(2)).toEqual([]);
 }finally{spy.mockRestore()}
});

for(const state of ['delivered','read'])test(`a rejected ${state} retries in order, without rewriting or losing hook evidence`,async()=>{
 let rejected=false;
 await using h=start('claude','slow',(method,p)=>{
  if(method==='room.delivered'&&p.seq===2&&p.state===state&&!rejected){
   rejected=true;throw Error('outbox unavailable');
  }
 });
 await h.running();let blocked=true;
 using injection=fault(h,()=>blocked);
 h.run.deliver(message(2));h.run.deliver(message(3));
 expect(h.hook()).toContain('message #2 ');blocked=false;
 // Recovery of #3 scans seen/ again, even if #2's delivered hasn't been queued yet.
 await until(()=>h.states(3).includes('read'));
 expect(rejected).toBe(true);
 await until(()=>h.states(2).includes('read'));
 expect(h.states(2)).toEqual(['delivered','read']);
 expect(h.states(3)).toEqual(['delivered','read']);
 expect(h.hook()).toBe('');
 expect(readFileSync(h.md,'utf8')).toBe(render(message(2))+render(message(3)));
});

test('retry timers contain outbox failures on exhaustion',async()=>{
 let thrown=0;
 await using h=start('claude','slow',(method,p)=>{
  if((method==='room.delivered'&&p.seq===2&&p.state==='delivered')||
     (method==='task.journal'&&p.entries.some((e:any)=>e.text?.includes('message #3 incomplete')))){
   thrown++;throw Error('outbox unavailable');
  }
 });
 await h.running();
 using injection=fault(h,s=>s===3);
 h.run.deliver(message(2));h.run.deliver(message(3));
 expect(h.hook()).toContain('message #2 ');
 await until(()=>thrown===5);
 h.run.deliver(message(4));expect(h.states(4)).toEqual(['delivered']);
 expect(h.states(2)).toEqual([]);expect(h.states(3)).toEqual([]);
});

for(const fired of [false,true])for(const failure of ['delivered','note','read'])
test(`shutdown isolates a failed ${failure} send and flushes the rest ${fired?'after':'before'} the scheduled retry`,async()=>{
 let blocked=true,thrown=0,calls=0,sends=0;
 const timers:{handle:ReturnType<typeof setTimeout>,fire:()=>void}[]=[];
 using cleanup={[Symbol.dispose](){for(const t of timers)clearTimeout(t.handle)}};
 await using h=start('claude','edit',(method,p)=>{
  sends++;
  if(method==='task.journal'&&p.entries.some((e:any)=>e.type==='result')){
   // Only intercept the synchronous delivery stack. Real handles let closeInbox
   // cancel pending retries, regardless of how long CLI teardown takes.
   const schedule=globalThis.setTimeout;
   const spy=spyOn(globalThis,'setTimeout').mockImplementation(((fire:()=>void)=>{
    const handle=schedule(fire,2_147_483_647);
    timers.push({handle,fire});return handle;
   }) as typeof setTimeout);
   try{
    h.run.deliver(message(2));h.run.deliver(message(3));h.hook();blocked=false;
    if(fired)for(const t of timers.slice()){clearTimeout(t.handle);t.fire()}
   }finally{spy.mockRestore()}
  }
  if((method==='room.delivered'&&p.seq===2&&p.state===failure)||
     (failure==='note'&&method==='task.journal'&&p.entries.some((e:any)=>e.text?.includes('message #2 incomplete: run ended')))){
   thrown++;throw Error('outbox unavailable');
  }
 });
 using injection=fault(h,s=>{calls++;return blocked||(s===2&&failure==='note')});
 expect((await h.run.end).outcome).toBe('done');
 expect(timers).toHaveLength(fired?3:2);
 const end={calls,sends};
 for(const t of timers){expect(t.handle.hasRef()).toBe(false);t.fire()}
 expect({calls,sends}).toEqual(end);
 expect(thrown).toBe(fired&&failure!=='note'?2:1);
 expect(h.states(2)).toEqual(failure==='read'?['delivered']:[]);
 expect(h.states(3)).toEqual(['delivered','read']);
});

test('a rejected read retries while the CLI is idle, without a second delivery or tool call',async()=>{
 let calls=0;
 await using h=start('claude','slow',(method,p)=>{
  if(method==='room.delivered'&&p.state==='read'&&++calls===1)throw Error('outbox unavailable');
 });
 await until(()=>h.journal().some(e=>e.message?.content?.[0]?.tool_use_id==='toolu_3'));
 let blocked=true;
 using injection=fault(h,()=>blocked);
 h.run.deliver(message(2));expect(h.hook()).toContain('message #2 ');blocked=false;
 await until(()=>h.states(2).includes('read'));
 expect(calls).toBe(2);expect(h.states(2)).toEqual(['delivered','read']);
 expect(readFileSync(h.md,'utf8')).toBe(render(message(2)));
});

test('unrelated recoveries cannot accelerate or restart a rejected read',async()=>{
 let calls=0;
 await using h=start('claude','slow',(method,p)=>{
  if(method==='room.delivered'&&p.seq===2&&p.state==='read'){calls++;throw Error('outbox unavailable')}
 });
 await h.running();
 const first=new Set<number>();
 using injection=fault(h,s=>{if(first.has(s))return false;first.add(s);return true});
 for(let seq=2;seq<=10;seq++)h.run.deliver(message(seq));
 expect(h.hook()).toContain('message #10 ');
 await until(()=>h.states(10).includes('read'));
 expect(calls).toBe(1);
 await until(()=>calls>=4);
 h.run.deliver(message(11));expect(h.hook()).toContain('message #11 ');
 await until(()=>h.states(11).includes('read'));
 expect(calls).toBe(4);expect(h.states(2)).toEqual(['delivered']);
 for(let seq=3;seq<=11;seq++)expect(h.states(seq)).toEqual(['delivered','read']);
});

test('normal exit takes a pending read retry immediately and retires its timer',async()=>{
 let calls=0;
 await using h=start('claude','inbox',(method,p)=>{
  if(method==='room.delivered'&&p.state==='read'&&++calls===1)throw Error('outbox unavailable');
 });
 h.run.deliver(message(2));
 expect((await h.run.end).outcome).toBe('done');
 expect(h.states(2)).toEqual(['delivered','read']);
 await Bun.sleep(150);expect(calls).toBe(2);
});

test('cancel discards a pending read retry without a final send for the stopped attempt',async()=>{
 let calls=0;
 await using h=start('claude','slow',(method,p)=>{
  if(method==='room.delivered'&&p.state==='read'){calls++;throw Error('outbox unavailable')}
 });
 await h.running();let blocked=true;
 using injection=fault(h,()=>blocked);
 h.run.deliver(message(2));expect(h.hook()).toContain('message #2 ');blocked=false;
 await until(()=>calls>0);
 h.run.stop('cancel');await h.run.end;await Bun.sleep(150);
 expect(calls).toBe(1);expect(h.states(2)).toEqual(['delivered']);
});
