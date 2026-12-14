import {expect,test,afterEach} from 'bun:test';
import {mkdtempSync,rmSync,existsSync,readFileSync,writeFileSync,chmodSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

// Drives the real dashboard in a pseudo-terminal (util-linux `script`) against a fake `claude`
// shell script in a temporary directory. No real provider CLI, account or network is touched;
// every process started here is disposable and checked to be gone afterwards.
const here=import.meta.dir;
const dirs:string[]=[];
afterEach(()=>{for(const d of dirs.splice(0))rmSync(d,{recursive:true,force:true})});

const alive=(pid:number)=>{try{process.kill(pid,0);return true}catch{return false}};
async function until(check:()=>boolean,ms=5000){
 const end=Date.now()+ms;
 while(!check()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(25)}
}

function setup(statusHangs:boolean){
 const dir=mkdtempSync(join(tmpdir(),'kinetic-dash-'));dirs.push(dir);
 // `auth status` either reports signed-out or hangs ignoring SIGTERM. `auth login` breaks the
 // terminal mode, then ignores SIGTERM and SIGINT, so only the SIGKILL escalation can stop it.
 writeFileSync(join(dir,'claude'),`#!/bin/sh
cd "${dir}"
if [ "$1 $2" = "auth status" ]; then
 ${statusHangs?`trap '' TERM; echo $$ > status.pid; while :; do sleep 0.05; done`:'exit 1'}
fi
if [ "$1 $2" = "auth login" ]; then
 trap '' TERM INT; stty -echo -icanon; echo $$ > login.pid; while :; do sleep 0.05; done
fi
exit 2
`);
 chmodSync(join(dir,'claude'),0o755);
 writeFileSync(join(dir,'harness.ts'),`
import {Database} from 'bun:sqlite';
import {dashboard} from ${JSON.stringify(join(here,'dashboard'))};
import {createProviders,processSpawn} from ${JSON.stringify(join(here,'providers'))};
const dir=${JSON.stringify(dir)};
await Bun.write(dir+'/harness.pid',String(process.pid));
const p=createProviders({which:b=>b==='claude'?dir+'/claude':null,timeout:60000,spawn:processSpawn(300)});
const ui={status:p.status,login:p.login,say(){},open(){},wait:async()=>{},post:async()=>{throw Error('offline')},vault:{get:async()=>null,set:async()=>{}}};
await dashboard(new Database(':memory:'),ui as never);
await Bun.write(dir+'/returned','');
`);
 // stty snapshots around the harness show whether the terminal mode was restored.
 const inner=`trap ":" INT; stty rows 24 cols 96; stty -g > before; '${process.execPath}' harness.ts; echo $? > code; stty -g > after`;
 const term=Bun.spawn(['script','-qec',inner,'/dev/null'],{cwd:dir,stdin:'pipe',stdout:'pipe',stderr:'ignore'});
 const screen=new Response(term.stdout).text();
 const file=(n:string)=>join(dir,n);
 const pid=(n:string)=>Number(readFileSync(file(n),'utf8'));
 const keys=async(...ks:string[])=>{for(const k of ks){term.stdin.write(k);term.stdin.flush();await Bun.sleep(150)}};
 async function finish(){
  await until(()=>existsSync(file('after')));
  term.stdin.end();await term.exited;
  return {screen:await screen,code:readFileSync(file('code'),'utf8').trim(),
   before:readFileSync(file('before'),'utf8'),after:readFileSync(file('after'),'utf8')};
 }
 return {term,file,pid,keys,finish};
}

test('SIGINT while idle restores the terminal and returns normally',async()=>{
 const t=setup(false);
 try{
  await until(()=>existsSync(t.file('harness.pid')));await Bun.sleep(400);
  process.kill(t.pid('harness.pid'),'SIGINT');
  const r=await t.finish();
  expect(existsSync(t.file('returned'))).toBe(true);
  expect(r.code).toBe('0');
  expect(r.after).toBe(r.before);
  expect(r.screen).toContain('\x1b[?1049h');
  expect(r.screen.lastIndexOf('\x1b[?1049l')).toBeGreaterThan(r.screen.lastIndexOf('\x1b[?1049h'));
 }finally{t.term.kill('SIGKILL')}
},15000);

test('SIGINT during a status check stops the CLI before returning',async()=>{
 const t=setup(true);
 try{
  await until(()=>existsSync(t.file('harness.pid')));await Bun.sleep(400);
  await t.keys('a');
  await until(()=>existsSync(t.file('status.pid')));
  const child=t.pid('status.pid');expect(alive(child)).toBe(true);
  process.kill(t.pid('harness.pid'),'SIGINT');
  const r=await t.finish();
  expect(alive(child)).toBe(false);
  expect(existsSync(t.file('returned'))).toBe(true);
  expect(r.code).toBe('0');
  expect(r.after).toBe(r.before);
 }finally{t.term.kill('SIGKILL')}
},15000);

test('Ctrl-C during interactive login kills the login CLI and restores the terminal',async()=>{
 const t=setup(false);
 try{
  await until(()=>existsSync(t.file('harness.pid')));await Bun.sleep(400);
  await t.keys('a');await Bun.sleep(300);await t.keys('a');
  await until(()=>existsSync(t.file('login.pid')));await Bun.sleep(200);
  const child=t.pid('login.pid');expect(alive(child)).toBe(true);
  // The dashboard is out of raw mode here, so the line discipline turns ^C into SIGINT for the
  // whole foreground group. The fake CLI ignores it, which forces the SIGTERM→SIGKILL path.
  await t.keys('\x03');
  const r=await t.finish();
  expect(alive(child)).toBe(false);
  expect(existsSync(t.file('returned'))).toBe(true);
  expect(r.code).toBe('0');
  // The CLI ran `stty -echo -icanon`; the dashboard must have undone it.
  expect(r.after).toBe(r.before);
  // Left the alternate screen once, before login, and did not toggle it again on exit.
  const tail=r.screen.slice(r.screen.lastIndexOf('\x1b[?1049l')+1);
  expect(tail).not.toContain('\x1b[?1049');
  expect(tail).toContain('\x1b[?25h');
 }finally{t.term.kill('SIGKILL')}
},15000);
