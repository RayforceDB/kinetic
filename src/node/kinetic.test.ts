import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,rmSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {controls} from './live';
import pkg from '../../package.json';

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
  for(const c of ['start','setup','status','pause','resume','reset','version','help'])expect(help.out).toMatch(new RegExp(`^  ${c} +\\S`,'m'));
  expect(help.out).toContain('Alias of start');
  expect((await cli(home,'--help')).out).toBe(help.out);
  for(const v of ['--version','version'])expect(await cli(home,v)).toEqual({out:pkg.version+'\n',err:'',code:0});
  for(const args of [['bogus'],['status','extra'],['reset','--force'],['reset','--yes','extra'],['pause','--yes']]){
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
