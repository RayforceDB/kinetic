import {test,expect} from 'bun:test';
import {existsSync,mkdirSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {assignment,fixtureDir,fixtureRepo,fakeAgent} from './fixtures';
import {runAgent} from './agent-run';
import {HOOK_FILE,INBOX_ENV,inbox,render} from './harness/inbox';

const message=(text:string)=>({task:'t1',attempt:1,seq:5,room:'#task/t1',from:{kind:'person',login:'maint'},kind:'message' as const,text});

async function until(f:()=>boolean){
 const end=Date.now()+4000;
 while(!f()){if(Date.now()>end)throw Error('timed out waiting for inbox');await Bun.sleep(10)}
}

test('OpenCode room_read survives markdown recovery while seen/ is missing',async()=>{
 const root=fixtureDir('kinetic-evidence-'),{gitBase}=fixtureRepo(root),bin=fakeAgent(root,'opencode');
 const d=message('seen before delivery'),states:string[]=[];
 const part={tool:'kinetic_room_read',callID:'pending',state:{status:'completed',output:JSON.stringify([d])}};
 writeFileSync(bin,`#!/bin/sh
cat >/dev/null
while [ ! -f "${root}/go" ]; do sleep 0.01; done
echo '${JSON.stringify({type:'tool_use',part})}'
exec sleep 20
`);
 let observed=false;
 const run=runAgent(assignment(),{agent:'opencode',bin,state:join(root,'state'),gitBase,work:join(root,'work'),send(method,p:any){
  if(method==='task.journal'&&p.entries.some((e:any)=>e.part?.callID==='pending'))observed=true;
  if(method==='room.delivered'&&p.seq===d.seq)states.push(p.state);
 }});
 const md=join(run.dir,'.kinetic/inbox.md'),seen=join(run.dir,'.kinetic/inbox/seen');
 try{
  await until(()=>run.progress().phase==='running');
  mkdirSync(md);rmSync(seen,{recursive:true});
  run.deliver(d);writeFileSync(join(root,'go'),'');
  await until(()=>observed);expect(states).toEqual([]);
  rmSync(md,{recursive:true});
  await until(()=>states.includes('delivered'));
  mkdirSync(seen);
  await until(()=>states.includes('read'));
  expect(readFileSync(md,'utf8')).toBe(render(d));
  expect(states).toEqual(['delivered','read']);
 }finally{run.stop('cancel');await run.end;rmSync(root,{recursive:true,force:true})}
});

test('a completed tool read survives a failed marker and rejected receipt',()=>{
 const root=fixtureDir('kinetic-evidence-'),box=inbox(root),d=message('confirmed');
 try{
  box.put(d);const seen=join(box.dir,'seen');rmSync(seen,{recursive:true});
  box.output(JSON.stringify([d]));
  const attempted:number[]=[];
  expect(box.read(seq=>{attempted.push(seq);return false})).toEqual([]);
  expect(attempted).toEqual([d.seq]);
  mkdirSync(seen);expect(box.read()).toEqual([d.seq]);expect(box.read()).toEqual([]);
 }finally{rmSync(root,{recursive:true,force:true})}
});

test('a generated cut pointer cannot supply the missing end of a message',()=>{
 const root=fixtureDir('kinetic-evidence-'),box=inbox(root),d=message('x'.repeat(8000)+'\n[cut: read');
 try{
  box.put(d);const md=render(d);
  expect(md).toContain(d.text);
  for(const output of [md,md.split('\n').map((line,i)=>`${i+1}: ${line}`).join('\n'),JSON.stringify(md).slice(1,-1)]){
   box.output(output);expect(box.read()).toEqual([]);
  }
  box.output(JSON.stringify({items:[d]}));expect(box.read()).toEqual([d.seq]);
 }finally{rmSync(root,{recursive:true,force:true})}
});

for(const persistent of [false,true])test(persistent
 ?'Claude hook read retries stay bounded when seen/ disappears and unrelated deliveries recover'
 :'Claude hook read retries while idle even if seen/ disappears after rejection',async()=>{
 const root=fixtureDir('kinetic-evidence-'),{gitBase}=fixtureRepo(root),state=join(root,'state');
 const first=new Set<number>(),states:string[]=[];
 let idle=false,calls=0,restore:ReturnType<typeof setTimeout>|undefined;
 const run=runAgent(assignment(),{agent:'claude',bin:fakeAgent(root,'claude'),state,gitBase,work:join(root,'work'),env:{FAKE_MODE:'slow'},send(method,p:any){
  if(method==='task.journal'&&p.entries.some((e:any)=>e.message?.content?.[0]?.tool_use_id==='toolu_3'))idle=true;
  if(method!=='room.delivered')return;
  // Each delivery recovers after 100ms, triggering a scan without another tool call.
  if(p.state==='delivered'&&!first.has(p.seq)){first.add(p.seq);throw Error('delivery rejected')}
  if(p.seq!==2)return;
  if(p.state==='read'&&(++calls===1||persistent)){
   if(existsSync(seen))renameSync(seen,hidden);
   clearTimeout(restore);
   restore=setTimeout(()=>renameSync(hidden,seen),persistent?190:200);
   throw Error('read rejected');
  }
  states.push(p.state);
 }});
 const dir=join(run.dir,'.kinetic/inbox'),seen=join(dir,'seen'),hidden=join(dir,'hidden');
 try{
  await until(()=>idle);
  run.deliver({...message('hook evidence'),seq:2});
  const hook=Bun.spawnSync(['sh',join(state,'hooks',HOOK_FILE),'PostToolUse'],{env:{...process.env,[INBOX_ENV]:dir},stdin:new Blob(['{}'])});
  expect(hook.stdout.toString()).toContain('message #2 ');
  await until(()=>calls>0);
  if(persistent){
   // Without retained evidence the 100ms retry sees nothing, and each later scan starts over.
   for(let seq=3;seq<=7;seq++){
    await Bun.sleep(250);
    run.deliver({...message('unrelated'),seq});
    await Bun.sleep(150);
   }
   expect(calls).toBe(4);expect(states).toEqual(['delivered']);
  }else{
   await until(()=>existsSync(seen));await Bun.sleep(700);
   expect(calls).toBe(2);expect(states).toEqual(['delivered','read']);
  }
 }finally{run.stop('cancel');clearTimeout(restore);await run.end;rmSync(root,{recursive:true,force:true})}
});
