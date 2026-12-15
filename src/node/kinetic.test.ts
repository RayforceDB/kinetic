import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,rmSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {controls} from './live';
import pkg from '../../package.json';
import {record} from './activity';
import {enabledRoles} from '../shared/project-policy';

async function cli(home:string,...args:string[]){
 const p=Bun.spawn([process.execPath,join(import.meta.dir,'kinetic.ts'),...args],{env:{...process.env,HOME:home},stdin:'ignore',stdout:'pipe',stderr:'pipe'});
 const [out,err,code]=await Promise.all([new Response(p.stdout).text(),new Response(p.stderr).text(),p.exited]);
 return {out,err,code};
}

test('help, version, usage errors and the reset confirmation',async()=>{
 const home=mkdtempSync(join(tmpdir(),'kinetic-cli-'));
 try{
  const help=await cli(home,'help');
  expect(help.code).toBe(0);
  for(const c of ['start','setup','dashboard','run','service','logs','status','pause','resume','reset','version','help'])expect(help.out).toMatch(new RegExp(`^  ${c} +\\S`,'m'));
  expect(help.out).toContain('Walk through the guided setup again');
  expect((await cli(home,'--help')).out).toBe(help.out);
  for(const v of ['--version','version'])expect(await cli(home,v)).toEqual({out:pkg.version+'\n',err:'',code:0});
  for(const args of [['bogus'],['status','extra'],['reset','--force'],['reset','--yes','extra'],['pause','--yes'],['service'],['service','bogus'],['service','install','now'],['run','now'],['logs','x']]){
   const r=await cli(home,...args);
   expect(r.code).toBe(2);expect(r.out).toBe('');expect(r.err).toContain('Usage: kinetic');
  }
  const plan=await cli(home,'reset');
  expect(plan.code).toBe(2);expect(plan.err).toContain('kinetic reset --yes');expect(plan.out).toBe('');
 }finally{rmSync(home,{recursive:true,force:true})}
});

test('pause and resume from the CLI; reset refuses while a node holds the lock',async()=>{
 const home=mkdtempSync(join(tmpdir(),'kinetic-cli-')),dir=join(home,'.kinetic');
 try{
  mkdirSync(dir,{mode:0o700});
  {using db=new Database(join(dir,'node.db'),{create:true});const c=controls(db);c.change('claude','a');c.change('claude','+');c.change('claude','p')}
  const limit=()=>{using db=new Database(join(dir,'node.db'));return db.query("select slots from role_policy where provider='claude'").values()};
  expect(await cli(home,'pause')).toMatchObject({code:0,out:expect.stringContaining('claude: limit 0, held 0')});
  expect(limit()).toEqual([[0]]);
  expect(await cli(home,'resume')).toMatchObject({code:0,out:expect.stringContaining('claude: limit 2, held 0')});
  expect(limit()).toEqual([[2]]);
  expect(await cli(home,'reset','--yes')).toMatchObject({code:0,out:expect.stringContaining('Nothing to reset')});
  const holder=Bun.spawn([process.execPath,'-e',`
   import {acquireInstance} from ${JSON.stringify(join(import.meta.dir,'instance.ts'))};
   acquireInstance(${JSON.stringify(join(dir,'instance.lock'))});console.log('held');await Bun.sleep(60000);`],{stdout:'pipe'});
  try{
   await holder.stdout.getReader().read();
   const r=await cli(home,'reset','--yes');
   expect(r.code).toBe(1);expect(r.err).toContain('already running');
  }finally{holder.kill('SIGKILL');await holder.exited}
 }finally{rmSync(home,{recursive:true,force:true})}
});

test('unknown failures print their own message instead of a keychain hint',async()=>{
 const home=mkdtempSync(join(tmpdir(),'kinetic-cli-')),dir=join(home,'.kinetic');
 try{
  mkdirSync(dir,{mode:0o700});
  {using db=new Database(join(dir,'node.db'),{create:true});db.run('CREATE TABLE role_policy(provider TEXT PRIMARY KEY)')}
  const r=await cli(home,'status');
  expect(r.code).toBe(1);expect(r.err).toStartWith('Kinetic failed: ');expect(r.err).not.toContain('keychain');
 }finally{rmSync(home,{recursive:true,force:true})}
});

test('limits: show, set and clear active hours and a daily cap; bad values change nothing',async()=>{
 const home=mkdtempSync(join(tmpdir(),'kinetic-cli-'));
 try{
  expect(await cli(home,'limits')).toEqual({code:0,err:'',out:'Active hours: any time\nDaily cap: none · 0 tasks started today\n'});
  const hours=await cli(home,'limits','hours','22:00-07:00');
  expect(hours.code).toBe(0);expect(hours.out).toMatch(/^Active hours: 22:00-07:00 local · (inside now|outside now, taking no new work)$/m);
  expect((await cli(home,'limits','daily','12')).out).toContain('Daily cap: 0/12 tasks started today');
  for(const args of [['hours','7-8'],['hours','10:00-10:00'],['daily','-3'],['daily','lots']]){
   const r=await cli(home,'limits',...args);
   expect(r.code).toBe(2);expect(r.out).toBe('');expect(r.err).not.toContain('Usage');
  }
  for(const args of [['daily'],['hours','off','extra'],['weekly','3']]){
   const r=await cli(home,'limits',...args);
   expect(r.code).toBe(2);expect(r.err).toContain('Usage: kinetic');
  }
  const status=await cli(home,'status');
  expect(status.out).toContain('Active hours: 22:00-07:00 local');
  expect(status.out).toContain('Daily cap: 0/12 tasks started today');
  expect((await cli(home,'limits','daily','off')).out).toContain('Daily cap: none');
  expect((await cli(home,'limits','hours','off')).out).toContain('Active hours: any time');
  expect((await cli(home,'help')).out).toMatch(/^  limits +Show or set limits/m);
 }finally{rmSync(home,{recursive:true,force:true})}
});

const pairHome=(dir:string)=>{
 mkdirSync(dir,{mode:0o700,recursive:true});
 using db=new Database(join(dir,'node.db'),{create:true});
 db.run('CREATE TABLE device(id INTEGER PRIMARY KEY CHECK(id=1),account TEXT NOT NULL,publicKey TEXT NOT NULL,approved INTEGER NOT NULL,login TEXT,hub TEXT)');
 db.run("INSERT INTO device VALUES(1,'acct','key',1,'octo',NULL)");
};

test('without a terminal, kinetic says what setup is left and exits; run and service need a paired computer',async()=>{
 const home=mkdtempSync(join(tmpdir(),'kinetic-cli-'));
 try{
  const first=await cli(home);
  expect(first.code).toBe(1);expect(first.out).toBe('');
  expect(first.err).toContain('Kinetic is not set up yet. Run kinetic in a terminal to finish setup:\n  · sign in with GitHub\n  · opt in to reviews\n  · choose limits');
  expect(await cli(home,'run')).toEqual({code:78,out:'',err:'This computer is not signed in. Run kinetic in a terminal to set it up.\n'});
  expect(await cli(home,'service','install')).toMatchObject({code:1,err:'This computer is not signed in yet. Run kinetic to set it up first.\n'});
  expect(await cli(home,'service','uninstall')).toMatchObject({code:0,out:'The background service is not installed.\n'});
  expect((await cli(home,'logs')).err).toContain('The background service is not installed');
  expect((await cli(home,'status')).out).toMatch(/^Background service: (not installed · kinetic service install|not available on this system)$/m);
 }finally{rmSync(home,{recursive:true,force:true})}
});

test('kinetic run waits while another process holds the lock and stops cleanly on SIGTERM',async()=>{
 const home=mkdtempSync(join(tmpdir(),'kinetic-cli-')),dir=join(home,'.kinetic');
 try{
  pairHome(dir);
  const holder=Bun.spawn([process.execPath,'-e',`
   import {acquireInstance} from ${JSON.stringify(join(import.meta.dir,'instance.ts'))};
   acquireInstance(${JSON.stringify(join(dir,'instance.lock'))});console.log('held');await Bun.sleep(60000);`],{stdout:'pipe'});
  try{
   await holder.stdout.getReader().read();
   const run=Bun.spawn([process.execPath,join(import.meta.dir,'kinetic.ts'),'run'],{env:{...process.env,HOME:home},stdin:'ignore',stdout:'pipe',stderr:'pipe'});
   const out=new Response(run.stdout).text();
   await Bun.sleep(1500);run.kill('SIGTERM');
   expect(await run.exited).toBe(0);
   expect(await out).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d Kinetic is open in a terminal · waiting for it to close\n$/);
  }finally{holder.kill('SIGKILL');await holder.exited}
 }finally{rmSync(home,{recursive:true,force:true})}
});

test('first run in a terminal: guided steps, skips, then the dashboard; the next run resumes',async()=>{
 const home=mkdtempSync(join(tmpdir(),'kinetic-cli-'));
 const SGR=/\x1b\[[0-9;?]*[a-zA-Z]/g;
 async function session(keys:string[]){
  // No claude on PATH: step 1 explains how to install it.
  const inner=`stty rows 30 cols 100; HOME='${home}' PATH=/nonexistent '${process.execPath}' '${join(import.meta.dir,'kinetic.ts')}'; echo "exit $?"`;
  const term=Bun.spawn(['script','-qec',inner,'/dev/null'],{stdin:'pipe',stdout:'pipe',stderr:'ignore'});
  const screen=new Response(term.stdout).text();
  try{
   for(const k of keys){await Bun.sleep(700);term.stdin.write(k);term.stdin.flush()}
   await Bun.sleep(700);term.stdin.end();await term.exited;
   return (await screen).replace(SGR,'').replaceAll('\r','');
  }finally{term.kill('SIGKILL')}
 }
 try{
  let text=await session(['s\n','s\n','\n','\n','q']);
  for(const l of ['1/5 · Claude Code','  Install it: https://docs.claude.com/en/docs/claude-code/setup','  Skipped · reviews need a signed-in Claude Code',
   '2/5 · Sign in with GitHub','  Skipped · you can sign in next time','  Skipped · this needs Claude Code (step 1)','  ✓ Keeping them.',
   'Not finished yet: sign in with GitHub, opt in to reviews','Press Enter to open the dashboard (Q quits it).','exit 0'])expect(text).toContain(l);
  // Second run: limits were answered, so they are confirmed, not asked; Ctrl-D stops with a hint.
  text=await session(['s\n','s\n','\x04']);
  expect(text).toContain('  ✓ 1 review at a time, any time of day, no daily cap.');
  expect(text).toContain('Stopped. Run kinetic again to pick up where you left off.');
  expect(text).toContain('exit 1');
 }finally{rmSync(home,{recursive:true,force:true})}
});

test('while another process holds the lock, kinetic opens a read-only view and changes nothing',async()=>{
 const home=mkdtempSync(join(tmpdir(),'kinetic-cli-')),dir=join(home,'.kinetic');
 try{
  pairHome(dir);
  {using db=new Database(join(dir,'node.db'));record(db,'connection','Online')}
  const holder=Bun.spawn([process.execPath,'-e',`
   import {acquireInstance} from ${JSON.stringify(join(import.meta.dir,'instance.ts'))};
   acquireInstance(${JSON.stringify(join(dir,'instance.lock'))});console.log('held');await Bun.sleep(60000);`],{stdout:'pipe'});
  try{
   await holder.stdout.getReader().read();
   const inner=`stty rows 30 cols 110; HOME='${home}' '${process.execPath}' '${join(import.meta.dir,'kinetic.ts')}'; echo "exit $?"`;
   const term=Bun.spawn(['script','-qec',inner,'/dev/null'],{stdin:'pipe',stdout:'pipe',stderr:'ignore'});
   const screen=new Response(term.stdout).text();
   // Down to the Reviews row, then O, A, P: none of them act.
   for(const k of ['\x1b[B','\x1b[B','o','a','p','q']){await Bun.sleep(400);term.stdin.write(k);term.stdin.flush()}
   await Bun.sleep(700);term.stdin.end();await term.exited;
   const text=(await screen).replace(/\x1b\[[0-9;?]*[a-zA-Z]/g,'');
   expect(text).toContain('Read-only · Kinetic is running in another terminal');
   expect(text).toContain('Online');
   expect(text).toContain('exit 0');
   using db=new Database(join(dir,'node.db'),{readonly:true});
   expect(enabledRoles(db)).toEqual([]);
   expect(db.query("SELECT count(*) n FROM sqlite_master WHERE name='local_access'").get()).toEqual({n:1});
   expect(db.query('SELECT count(*) n FROM local_access').get()).toEqual({n:0});
  }finally{holder.kill('SIGKILL');await holder.exited}
 }finally{rmSync(home,{recursive:true,force:true})}
});
