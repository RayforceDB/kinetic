import {expect,test} from 'bun:test';
import {renameSync,symlinkSync,mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const linux=test.skipIf(process.platform!=='linux');
const old='a'.repeat(40),next='b'.repeat(40);
// Real Bun IPC, process exits, WAL and timers. Only accelerate the supervisor's
// long deadlines inside the isolated test runner.
const runner=`
import {supervise} from ${JSON.stringify(join(import.meta.dir,'supervisor.ts'))};
import {readFileSync,appendFileSync,existsSync,mkdirSync,copyFileSync,rmSync} from 'node:fs';
const timeout=setTimeout,interval=setInterval;
globalThis.setTimeout=(fn,ms)=>timeout(fn,ms===60000?550:ms===300000?900:ms===30000?150:ms===5000?200:ms);
globalThis.setInterval=(fn,ms)=>interval(fn,ms===900000?100:ms);
await supervise('.', '${old}', 'hub.db', ['auto','quarantine'].includes(process.env.MODE),async(root,id,signal,skip)=>{
 appendFileSync('events','stage '+id+'\\n');
 if(process.env.MODE==='abort'){
  await new Promise(resolve=>signal.addEventListener('abort',resolve));
  appendFileSync('events','aborted\\n');return null;
 }
 await Bun.sleep(50);
 const retention=process.env.MODE==='retention';
 if(!retention&&id!=='${old}')return null;
 const target=retention?readFileSync('target','utf8'):'${next}';
 if(skip){appendFileSync("events","skip "+skip+"\\n");return skip} // Exercise the guard even if stage returns the SHA.
 const dest=root+'/releases/'+target;
 if(existsSync(dest))throw Error('already staged');
 mkdirSync(dest+'/src/hub',{recursive:true});
 copyFileSync('fixture.ts',dest+'/src/hub/kinetic-hub.ts');
 if(existsSync('pause')){
  rmSync('pause');appendFileSync('events','published\\n');
  await new Promise(resolve=>signal.addEventListener('abort',resolve));
 }
 return target;
});`;
const fixture=`
import {Database} from 'bun:sqlite';
import {appendFileSync,existsSync,readFileSync,rmSync} from 'node:fs';
const log=s=>appendFileSync('events',s+'\\n');
const status=JSON.parse(process.env.KINETIC_MANAGED_STATUS),id=status.running;
if(Bun.argv[2]!=='serve'||Bun.argv[3]!=='--db='+process.cwd()+'/hub.db'||process.env.KINETIC_HUB_CONFIG!=='example'||!import.meta.path.includes(id))throw Error('bad launch');
if(!process.execArgv.includes('--no-install')||!process.execArgv.includes('--no-env-file'))throw Error('missing child flags');
const db=new Database(Bun.argv[3].slice(5));
db.exec('PRAGMA journal_mode=WAL;CREATE TABLE IF NOT EXISTS notes(note TEXT)');
const write=value=>db.run('INSERT INTO notes VALUES (?)',[value]);
const mode=process.env.MODE;
const candidate=id==='${next}'&&mode!=='retention';
process.once('disconnect',()=>process.exit(1));
process.once('SIGTERM',()=>{log('stop');db.close();process.exit(0)});
let stale;
process.on('message',m=>{
 if(m==='activate'){
  if(mode==='receipt'){
   if(readFileSync('activated','utf8')!==id+'\\n'||existsSync('ready'))throw Error('bad activation receipts');
   log('committed');
   const poll=setInterval(()=>{
    if(!existsSync('confirm'))return;
    clearInterval(poll);rmSync('confirm');process.send('activated');
   },10);
   return;
  }
  if(status.phase==='failed')log('failed target '+status.target);
  if(status.phase==='failed')log('failure '+status.detail);
  log('active '+id+' '+status.phase+' '+(db.query('SELECT note FROM notes').all().map(row=>row.note).join(',')||'empty'));
  if(candidate){write('accepted');log('wrote');return}
  if(mode!=='auto'&&existsSync('request')){
   rmSync('request');process.send('request');process.send('request');
  }
 }else if(m.drain==='probe'){
  const {id}=m;
  if(mode==='silent'){log('silent');return}
  if(mode==='delayed'){
   if(!stale){stale=id;return}
   process.send({id:stale,drain:'offer'});
   process.send({id:stale,drain:'busy'});
   process.send({id:stale,drain:'accepted'});
   Bun.sleepSync(250);
  }
  if(mode==='slow-busy'&&existsSync('busy')){
   rmSync('busy');Bun.sleepSync(350);log('still busy');process.send({id,drain:'busy'});return;
  }
  if(existsSync('busy')){log('busy');process.send({id,drain:'busy'});return}
  process.send({id,drain:'offer'});
 }else if(m.drain==='confirm'){
  if(m.id===stale){log('stale confirm');return}
  if(mode==='late-exit')Bun.sleepSync(750);
  if(mode!=='unconfirmed')process.send({id:m.id,drain:'accepted'});
  write('drained');
  if(mode==='shutdown-hang'){log('stuck');return}
  db.close();process.exit(75);
 }else if(m.status){
  log('phase '+m.status.phase+' '+m.status.target);
  if(m.status.phase==='failed'){
   log(m.status.detail);
   if(mode==='delayed')process.send('request');
  }
 }
});
if(candidate){
 write('migration');log('migrated');
 if(mode==='quarantine'&&!existsSync('retry'))process.exit(2);
 if(mode==='slow-migration')Bun.sleepSync(350);
 if(mode==='fail')process.exit(2);
}
if(!candidate||!['hang','interrupt'].includes(mode))process.send(candidate&&mode==='legacy'?'ready':'ready:2');`;

async function run(mode:string,body:(f:{wait:(event:string)=>Promise<void>,restart:()=>Promise<void>,
 events:()=>string[],root:string})=>Promise<void>){
 const root=mkdtempSync(join(tmpdir(),'kinetic-supervisor-'));
 const dir=join(root,'releases',old,'src/hub');
 mkdirSync(dir,{recursive:true});
 writeFileSync(join(dir,'kinetic-hub.ts'),fixture);
 symlinkSync('releases/'+old,join(root,'bootstrap'));
 writeFileSync(join(root,'fixture.ts'),fixture);
 writeFileSync(join(root,'runner.ts'),runner);
 writeFileSync(join(root,'events'),'');
 writeFileSync(join(root,'request'),'');
 if(mode==='retention')writeFileSync(join(root,'target'),next);
 if(mode==='receipt')writeFileSync(join(root,'ready'),old+'\n'); // Same-SHA crash residue.
 if(mode==='legacy-pin'){
  mkdirSync(join(root,'releases',next)); // Untracked and incomplete.
  writeFileSync(join(root,'supervisor.json'),JSON.stringify({active:old,db:join(root,'hub.db'),pending:next,rollback:false}));
  rmSync(join(root,'request'));
 }
 if(mode==='snapshot')mkdirSync(join(root,'.rollback.db'));
 if(mode==='quarantine')writeFileSync(join(root,'supervisor.json'),JSON.stringify({active:old,db:join(root,'hub.db'),pending:null,rollback:false}));
 if(mode==='window')writeFileSync(join(root,'pause'),'');
 if(mode==='busy'||mode==='slow-busy'||mode==='resume')writeFileSync(join(root,'busy'),'');
 const events=()=>readFileSync(join(root,'events'),'utf8').trim().split('\n');
 const launch=()=>Bun.spawn([process.execPath,'runner.ts'],{cwd:root,env:{MODE:mode,KINETIC_HUB_CONFIG:'example'},stderr:'inherit'});
 let child=launch();
 async function wait(event:string){
  for(let i=0;i<300&&child.exitCode===null;i++){
   if(events().includes(event))return;
   await Bun.sleep(10);
  }
  throw Error(`Missing ${event}: ${events()}`);
 }
 async function stop(){child.kill('SIGTERM');expect(await child.exited).toBe(0)}
 async function restart(){await stop();const n=events().length;child=launch();
  for(let i=0;i<300&&events().length===n;i++)await Bun.sleep(10);
 }
 try{await body({wait,restart,events,root})}
 finally{try{await stop()}finally{rmSync(root,{recursive:true,force:true})}}
}

linux('commit precedes activation; only this boot’s completion publishes ready',()=>run('receipt',async({root,wait,restart})=>{
 const ready=join(root,'ready'),activated=join(root,'activated');
 await wait('committed');
 expect(readFileSync(activated,'utf8')).toBe(old+'\n');
 expect(existsSync(ready)).toBe(false);
 writeFileSync(join(root,'confirm'),'');
 for(let i=0;i<200&&!existsSync(ready);i++)await Bun.sleep(10);
 expect(readFileSync(ready,'utf8')).toBe(old+'\n');
 writeFileSync(join(root,'events'),'');
 await restart();await wait('committed');
 expect(existsSync(ready)).toBe(false);
 expect(readFileSync(activated,'utf8')).toBe(old+'\n');
}));

for(const mode of ['busy','resume'])linux(`idle promotion after ${mode} reuses one stage, keeps pin and activated data`,()=>
 run(mode,async({wait,restart,events,root})=>{
  await wait('phase pending '+next);
  rmSync(join(root,'busy'));
  if(mode==='resume')await restart();
  await wait('wrote');
  expect(readFileSync(join(root,'activated'),'utf8')).toBe(next+'\n');
  expect(existsSync(join(root,'ready'))).toBe(false); // Older child: no completion ack.
  expect(events().filter(e=>e.startsWith('stage'))).toEqual(['stage '+old]);
  await restart();
  await wait('active '+next+' idle drained,migration,accepted,migration');
 }));
for(const mode of ['legacy','fail','hang','interrupt','snapshot'])linux(`${mode} quarantines candidate and preserves post-drain data`,()=>
 run(mode,async({wait,restart,events,root})=>{
  if(mode!=='snapshot')await wait('migrated');
  if(mode==='interrupt')await restart();
  await wait('active '+old+' failed drained');
  expect(events()).toContain('failed target '+next);
  expect(JSON.parse(readFileSync(join(root,'supervisor.json'),'utf8')).failed).toBe(next);
  expect(events()).not.toContain('wrote');
  expect(existsSync(join(root,'releases',next))).toBe(false);
 }));
linux('15 minute timer checks without request',()=>run('auto',async({wait})=>{await wait('wrote')}));
linux('restart between stage publication and pin can retry the same SHA',()=>run('window',async({wait,restart,root})=>{
 await wait('published');writeFileSync(join(root,'request'),'');await restart();await wait('wrote');
}));
linux('graceful stop aborts stage and signals active child',()=>run('abort',async({wait,restart})=>{
 await wait('stage '+old);await restart();await wait('aborted');await wait('stop');
 await wait('active '+old+' idle empty');
}));
linux('failed SHA survives ticks and restart until explicit successful retry',()=>
 run('quarantine',async({wait,restart,events,root})=>{
  const blocked='phase failed '+next;
  await wait(blocked);
  expect(events()).toContain("skip "+next);
  writeFileSync(join(root,'events'),'');
  await restart();
  await wait('failed target '+next);
  await wait(blocked);
  expect(events()).toContain("skip "+next);
  await Bun.sleep(250);
  expect(events().filter(e=>e===blocked).length).toBeGreaterThan(1);
  expect(events()).not.toContain('phase restarting '+next);
  expect(events()).not.toContain('migrated');
  writeFileSync(join(root,'retry'),'');
  writeFileSync(join(root,'request'),'');
  await restart();
  await wait('wrote');
  expect(JSON.parse(readFileSync(join(root,'supervisor.json'),'utf8')).failed).toBeNull();
 }));

linux('slow busy response outlives shutdown watchdog without interrupting work',()=>run('slow-busy',async({wait,events})=>{
 await wait('still busy');await wait('phase pending '+next);await wait('wrote');
 expect(events().filter(e=>e.startsWith('active '+old))).toHaveLength(1);
}));
linux('large migration gets the longer readiness deadline',()=>run('slow-migration',async({wait})=>{await wait('wrote')}));
for(const mode of ['shutdown-hang','unconfirmed'])linux(`drain failure: ${mode} keeps live DB and clears intent before restart`,()=>
 run(mode,async({wait,events,root,restart})=>{
  if(mode==='shutdown-hang')await wait('stuck');
  await wait('active '+old+' failed drained');
  expect(events()).toContain('failure '+(mode==='shutdown-hang'?'Idle hub shutdown timed out':'Hub drain failed')+
   '; update cancelled, restarted current release');
  expect(JSON.parse(readFileSync(join(root,'supervisor.json'),'utf8'))).toMatchObject({active:old,pending:null,rollback:false});
  expect(existsSync(join(root,'releases',next))).toBe(false);
  writeFileSync(join(root,"events"),"");await restart();await wait('active '+old+' failed drained');
  expect(events()).not.toContain('migrated');
  expect(events().filter(e=>e.startsWith('phase restarting'))).toHaveLength(0);
 }));

linux('silent drain leaves child running and durably quarantines pending across restart',()=>
 run('silent',async({wait,events,root,restart})=>{
  await wait('silent');await wait('phase failed '+next);
  await wait('Hub drain reply timed out; update cancelled');
  await Bun.sleep(200);
  expect(events().filter(e=>e.startsWith('active '))).toEqual(['active '+old+' idle empty']);
  expect(JSON.parse(readFileSync(join(root,'supervisor.json'),'utf8'))).toMatchObject({active:old,pending:null,rollback:false,failed:next});
  expect(existsSync(join(root,'releases',next))).toBe(false);
  await restart();await wait('stop');await wait('active '+old+' failed empty');
  expect(events().filter(e=>e==='silent')).toHaveLength(1);
 }));
linux('late replies cannot confirm, retry or arm shutdown watchdog for a new request',()=>
 run('delayed',async({wait,events})=>{
  await wait('phase failed '+next);await wait('wrote');
  expect(events()).not.toContain('stale confirm');
  expect(events()).not.toContain('phase pending '+next);
  expect(events().filter(e=>e.startsWith('stage '))).toHaveLength(2);
 }));
linux('late acceptance and exit after confirm timeout restart current without promotion',()=>
 run('late-exit',async({wait,events})=>{
  await wait('active '+old+' failed drained');
  expect(events()).not.toContain('migrated');
 }));

linux('committed stages rotate across restarts; preserve non-initial bootstrap, previous pin and unmanaged trees',()=>
 run('retention',async({root,wait,restart})=>{
  const release=(id:string)=>join(root,'releases',id);
  const boot=join(root,'bootstrap'),journal=()=>JSON.parse(readFileSync(join(root,'supervisor.json'),'utf8'));
  async function promote(id:string){
   writeFileSync(join(root,'target'),id);writeFileSync(join(root,'request'),'');
   writeFileSync(join(root,'events'),'');await restart();
   for(let i=0;i<300;i++){
    if(readFileSync(join(root,'events'),'utf8').includes('active '+id+' idle'))return;
    await Bun.sleep(10);
   }
   throw Error('Promotion failed: '+id);
  }
  await wait('active '+next+' idle drained');
  expect(journal().owned.map((r:{id:string})=>r.id)).toEqual([next]);
  const c='c'.repeat(40),d='d'.repeat(40),e='e'.repeat(40),history='f'.repeat(40);
  rmSync(boot);symlinkSync('releases/'+next,boot);
  mkdirSync(release(history));
  const supervisor=join(root,'supervisors',c);
  mkdirSync(supervisor,{recursive:true});writeFileSync(join(supervisor,'keep'),'safe');
  await promote(c);await promote(d);
  expect(journal()).toMatchObject({active:d,lastGood:c});
  expect(existsSync(release(next))).toBe(true);
  symlinkSync(supervisor,join(release(c),'nested'));
  // Restart with e pending and next no longer the bootstrap. Even an
  // otherwise eligible tree must remain until promotion commits.
  writeFileSync(join(root,'busy'),'');writeFileSync(join(root,'target'),e);
  writeFileSync(join(root,'request'),'');await restart();await wait('phase pending '+e);
  rmSync(boot);symlinkSync('supervisors/'+c,boot);
  writeFileSync(join(root,'events'),'');await restart();await wait('phase pending '+e);
  expect(journal()).toMatchObject({active:d,lastGood:c,pending:e});
  for(const id of [next,c,d,e])expect(existsSync(release(id))).toBe(true);
  rmSync(boot);symlinkSync('releases/'+next,boot);
  rmSync(join(root,'busy'));await wait('active '+e+' idle drained,drained,drained,drained');
  for(let i=0;i<100&&journal().owned.length>3;i++)await Bun.sleep(10);
  expect(existsSync(release(c))).toBe(false);
  expect(journal()).toMatchObject({active:e,lastGood:d});
  expect(journal().owned.map((r:{id:string})=>r.id)).toEqual([next,d,e]);
  for(const id of [old,next,d,e,history])expect(existsSync(release(id))).toBe(true);
  expect(readFileSync(join(supervisor,'keep'),'utf8')).toBe('safe');

  // A bootstrap refresh unpins next, but a link in its place isn't ours.
  rmSync(boot);symlinkSync('supervisors/'+c,boot);
  renameSync(release(next),join(root,'saved'));symlinkSync(supervisor,release(next));
  writeFileSync(join(root,'events'),'');await restart();
  await wait('active '+e+' idle drained,drained,drained,drained');
  expect(readFileSync(join(release(next),'keep'),'utf8')).toBe('safe');
 }));

linux('discarding an incomplete legacy pending pin never claims or removes its directory',()=>
 run('legacy-pin',async({root,wait})=>{
  await wait('active '+old+' failed empty');
  expect(existsSync(join(root,'releases',next))).toBe(true);
  expect(JSON.parse(readFileSync(join(root,'supervisor.json'),'utf8'))).toMatchObject({pending:null,failed:next,owned:[]});
 }));
