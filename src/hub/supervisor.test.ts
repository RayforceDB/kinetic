import {expect,test} from 'bun:test';
import {mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const linux=test.skipIf(process.platform!=='linux');
const old='a'.repeat(40),next='b'.repeat(40);
// Real Bun IPC, process exits, WAL and timers. Only accelerate the supervisor's
// long deadlines inside the isolated test runner.
const runner=`
import {supervise} from ${JSON.stringify(join(import.meta.dir,'supervisor.ts'))};
import {appendFileSync,existsSync,mkdirSync,copyFileSync,rmSync} from 'node:fs';
const timeout=setTimeout,interval=setInterval;
globalThis.setTimeout=(fn,ms)=>timeout(fn,ms===30000?900:ms===5000?200:ms);
globalThis.setInterval=(fn,ms)=>interval(fn,ms===900000?100:ms);
await supervise('.', '${old}', 'hub.db', ['auto','quarantine'].includes(process.env.MODE),async(root,id,signal,skip)=>{
 appendFileSync('events','stage '+id+'\\n');
 if(process.env.MODE==='abort'){
  await new Promise(resolve=>signal.addEventListener('abort',resolve));
  appendFileSync('events','aborted\\n');return null;
 }
 await Bun.sleep(50);
 if(id!=='${old}')return null;
 if(skip){appendFileSync("events","skip "+skip+"\\n");return skip} // Exercise the guard even if stage returns the SHA.
 const dest=root+'/releases/${next}';
 if(existsSync(dest))throw Error('already staged');
 mkdirSync(dest+'/src/hub',{recursive:true});
 copyFileSync('fixture.ts',dest+'/src/hub/kinetic-hub.ts');
 if(existsSync('pause')){
  rmSync('pause');appendFileSync('events','published\\n');
  await new Promise(resolve=>signal.addEventListener('abort',resolve));
 }
 return '${next}';
});`;
const fixture=`
import {Database} from 'bun:sqlite';
import {appendFileSync,existsSync,rmSync} from 'node:fs';
const log=s=>appendFileSync('events',s+'\\n');
const status=JSON.parse(process.env.KINETIC_MANAGED_STATUS),id=status.running;
if(Bun.argv[2]!=='serve'||Bun.argv[3]!=='--db='+process.cwd()+'/hub.db'||process.env.KINETIC_HUB_CONFIG!=='example'||!import.meta.path.includes(id))throw Error('bad launch');
const db=new Database(Bun.argv[3].slice(5));
db.exec('PRAGMA journal_mode=WAL;CREATE TABLE IF NOT EXISTS notes(note TEXT)');
const write=value=>db.run('INSERT INTO notes VALUES (?)',[value]);
const mode=process.env.MODE;
const candidate=id==='${next}';
process.once('disconnect',()=>process.exit(1));
process.once('SIGTERM',()=>{log('stop');db.close();process.exit(0)});
process.on('message',m=>{
 if(m==='activate'){
  if(status.phase==='failed')log('failed target '+status.target);
  log('active '+id+' '+status.phase+' '+(db.query('SELECT note FROM notes').all().map(row=>row.note).join(',')||'empty'));
  if(candidate){write('accepted');log('wrote');return}
  if(mode!=='auto'&&existsSync('request')){
   rmSync('request');process.send('request');process.send('request');
  }
 }else if(m==='drain'){
  if(existsSync('busy')){log('busy');process.send('busy');return}
  write('drained');db.close();process.exit(75);
 }else if(m.status)log('phase '+m.status.phase+' '+m.status.target);
});
if(candidate){
 write('migration');log('migrated');
 if(mode==='quarantine'&&!existsSync('retry'))process.exit(2);
 if(mode==='fail')process.exit(2);
}
if(!candidate||!['hang','interrupt'].includes(mode))process.send('ready');`;

async function run(mode:string,body:(f:{wait:(event:string)=>Promise<void>,restart:()=>Promise<void>,
 events:()=>string[],root:string})=>Promise<void>){
 const root=mkdtempSync(join(tmpdir(),'kinetic-supervisor-'));
 const dir=join(root,'releases',old,'src/hub');
 mkdirSync(dir,{recursive:true});
 writeFileSync(join(dir,'kinetic-hub.ts'),fixture);
 writeFileSync(join(root,'fixture.ts'),fixture);
 writeFileSync(join(root,'runner.ts'),runner);
 writeFileSync(join(root,'events'),'');
 writeFileSync(join(root,'request'),'');
 if(mode==='snapshot')mkdirSync(join(root,'.rollback.db'));
 if(mode==='quarantine')writeFileSync(join(root,'supervisor.json'),JSON.stringify({active:old,db:join(root,'hub.db'),pending:null,rollback:false}));
 if(mode==='window')writeFileSync(join(root,'pause'),'');
 if(mode==='busy'||mode==='resume')writeFileSync(join(root,'busy'),'');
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

for(const mode of ['busy','resume'])linux(`idle promotion after ${mode} reuses one stage, keeps pin and activated data`,()=>
 run(mode,async({wait,restart,events,root})=>{
  await wait('phase pending '+next);
  rmSync(join(root,'busy'));
  if(mode==='resume')await restart();
  await wait('wrote');
  expect(events().filter(e=>e.startsWith('stage'))).toEqual(['stage '+old]);
  await restart();
  await wait('active '+next+' idle drained,migration,accepted,migration');
 }));
for(const mode of ['fail','hang','interrupt','snapshot'])linux(`${mode} quarantines candidate and preserves post-drain data`,()=>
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
