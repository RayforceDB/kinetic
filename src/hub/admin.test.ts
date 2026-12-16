import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {admin} from './admin';
import {migrate} from './schema';
import {startHub} from './testing';
import {tokenName} from './tokens';

const entry=join(import.meta.dir,'kinetic-hub.ts');
const clean=Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('KINETIC_HUB_')));
const run=(args:string[])=>{
 const r=Bun.spawnSync([process.execPath,entry,...args],{env:clean,stdin:'ignore',stdout:'pipe',stderr:'pipe'});
 return {code:r.exitCode,out:r.stdout.toString(),err:r.stderr.toString()};
};

test('roles, tokens and mutes from the command line',()=>{
 const dir=mkdtempSync(join(tmpdir(),'kinetic-admin-'));
 try{
  const db=`--db=${join(dir,'hub.db')}`;
  // A fresh database is created with the default roles.
  expect(run(['role','list',db]).out).toMatch(/^fix\tv1\t.*\nreview\tv1\t/);
  writeFileSync(join(dir,'triage.md'),'Label the issue and link duplicates.\n');
  expect(run(['role','set','triage','--prompt-file',join(dir,'triage.md'),db])).toMatchObject({code:0,err:'Role triage is now version 1.\n'});
  expect(run(['role','set','triage',`--prompt-file=${join(dir,'triage.md')}`,db]).err).toBe('Role triage is now version 2.\n');
  expect(run(['role','show','triage',db]).out).toBe('Label the issue and link duplicates.\n\n');
  expect(run(['role','set','Bad',`--prompt-file=${join(dir,'triage.md')}`,db])).toMatchObject({code:1,err:expect.stringContaining('Role names')});
  expect(run(['role','set','x',db]).code).toBe(2);
  expect(run(['role','rm','triage',db]).code).toBe(0);
  expect(run(['role','rm','triage',db]).code).toBe(1);
  // A project's role: refused for a repository that is not a project, kept apart from the hub-wide one.
  expect(run(['role','set','triage',`--prompt-file=${join(dir,'triage.md')}`,'--project=octo/project',db])).toMatchObject({code:1,err:expect.stringContaining('not a project')});
  const p=new Database(join(dir,'hub.db'));p.run("INSERT INTO projects (repo_id,full_name,installation_id,active,synced_at) VALUES (1,'octo/project',2,1,3)");p.close();
  expect(run(['role','set','triage',`--prompt-file=${join(dir,'triage.md')}`,'--project=octo/project',db]).err).toBe('Role triage of octo/project is now version 1.\n');
  expect(run(['role','list',db]).out).toContain('triage@octo/project\tv1\t');
  expect(run(['role','show','triage',db]).code).toBe(1);
  expect(run(['role','rm','triage','--project=octo/project',db]).code).toBe(0);
  const created=run(['token','create','brain',db]);
  expect(created.code).toBe(0);
  const token=created.out.trim();
  expect(token).toMatch(/^kht_/);
  expect(run(['token','create','brain',db])).toMatchObject({code:1,err:expect.stringContaining('exists')});
  expect(run(['token','list',db]).out).toMatch(/^brain\toperator\tcreated /);
  expect(run(['token','create','morsel','--lead',db]).code).toBe(0);
  expect(run(['token','create','old','--brain',db]).code).toBe(0);
  expect(run(['token','list',db]).out).toMatch(/\nmorsel\tlead\tcreated /);
  expect(run(['token','list',db]).out).toMatch(/\nold\tlead\tcreated /);
  const d=new Database(join(dir,'hub.db'));
  expect(tokenName(d,token)).toBe('brain');
  // Only a hash is stored.
  expect(JSON.stringify(d.query('SELECT * FROM token').all())).not.toContain(token);
  expect(run(['token','revoke','brain',db]).code).toBe(0);
  expect(tokenName(d,token)).toBeNull();
  expect(run(['mute','@spammer',db]).code).toBe(0);
  expect(run(['mute',db]).out).toMatch(/^spammer\tsince /);
  expect(run(['unmute','spammer',db]).code).toBe(0);
  expect(run(['waiting',db])).toMatchObject({code:0,err:'Nothing is waiting on you.\n'});
  d.close();
  expect(run(['role','list']).code).toBe(2);
 }finally{rmSync(dir,{recursive:true,force:true})}
});

test('approve goes through the running hub, so the waiting agent hears it at once',async()=>{
 const h=await startHub();
 try{
  const id=h.hub.coord.open({repo:'octo/project',kind:'issue',number:1,ref:'a'.repeat(40),role:'fix',title:'t',authorId:42}).id;
  const c=await h.connect(h.pairNode());
  await c.request('ready',{agents:1,projects:'all'});
  const {mcp}=await c.next('task.assign');
  const asking=h.tool(mcp.token,'approval_request',{text:'Drop Node 16?',wait_seconds:5});
  await Bun.sleep(30);
  const out:string[]=[],err:string[]=[];
  const io={out:(l:string)=>out.push(l),err:(l:string)=>err.push(l)};
  expect(await admin(h.db,'waiting',[],new Map(),io)).toBe(0);
  const seq=out[0]!.split('\t')[0]!;
  expect(out[0]).toContain('octo/project#1 task '+id);
  const reach=async(tool:string,args:Record<string,unknown>,token:string)=>{
   const r=await h.mcp(token,'tools/call',{name:tool,arguments:args});
   return {ok:!r.result.isError,text:r.result.content[0].text};
  };
  expect(await admin(h.db,'approve',[seq,'Yes,','drop','it.'],new Map(),io,reach)).toBe(0);
  expect(await asking).toMatchObject({decision:'approve',text:'Yes, drop it.',from:{kind:'brain'}});
  expect(err.at(-1)).toContain('the agent has the decision');
  // The one-off token is gone again.
  expect(h.db.query('SELECT COUNT(*) AS n FROM token').get()).toEqual({n:0});
  expect(await admin(h.db,'deny',[seq],new Map(),io,reach)).toBe(1);   // already decided
 }finally{await h.stop()}
});

test('without a running hub, a decision is written to the log',async()=>{
 const db=new Database(':memory:');migrate(db);
 const h=await startHub({db});
 const id=h.hub.coord.open({repo:'octo/project',kind:'issue',number:1,ref:'a'.repeat(40),role:'fix',title:'t',authorId:42}).id;
 const c=await h.connect(h.pairNode());
 await c.request('ready',{agents:1,projects:'all'});
 const {mcp}=await c.next('task.assign');
 void h.tool(mcp.token,'approval_request',{text:'ok?',wait_seconds:1}).catch(()=>{});
 await Bun.sleep(30);
 const seq=(await h.tool(h.token(),'waiting_list'))[0].request;
 await h.stop();
 const err:string[]=[];
 expect(await admin(db,'deny',[String(seq)],new Map(),{out:()=>{},err:l=>err.push(l)},async()=>null)).toBe(0);
 expect(err[0]).toContain('not reachable');
 const reply=db.query<{data:string},[]>("SELECT data FROM event WHERE type='room.message' ORDER BY seq DESC LIMIT 1").get()!;
 expect(JSON.parse(reply.data)).toMatchObject({kind:'approval.reply',decision:'deny',reply_to:seq});
 // Its agent went with the hub; the next one finds request and decision in the thread.
 expect(db.query('SELECT state FROM task WHERE id=?').get(id)).toEqual({state:'open'});
});

test('role, token and mute changes go through the running hub, so their events stream live',async()=>{
 const h=await startHub();
 const dir=mkdtempSync(join(tmpdir(),'kinetic-admin-'));
 try{
  const op=await h.connect(h.token('watcher'));
  await op.request('subscribe',{topics:['all']});
  const reach=async(tool:string,args:Record<string,unknown>,token:string)=>{
   const r=await h.mcp(token,'tools/call',{name:tool,arguments:args});
   return {ok:!r.result.isError,text:r.result.content[0].text};
  };
  const out:string[]=[],err:string[]=[];
  const io={out:(l:string)=>out.push(l),err:(l:string)=>err.push(l)};
  writeFileSync(join(dir,'p.md'),'Triage.');
  expect(await admin(h.db,'role',['set','triage'],new Map([['prompt-file',join(dir,'p.md')]]),io,reach)).toBe(0);
  const live=async(type:string)=>{for(;;){const e=await op.next('event');if(e.type===type)return e}};
  expect((await live('role.defined')).subject).toBe('triage');
  expect(await admin(h.db,'mute',['spammer'],new Map(),io,reach)).toBe(0);
  expect((await live('mute.added')).subject).toBe('spammer');
  expect(await admin(h.db,'token',['create','brain'],new Map(),io,reach)).toBe(0);
  expect(tokenName(h.db,out.at(-1)!)).toBe('brain');
  expect((await live('token.created')).subject).toBe('brain');
  expect(await admin(h.db,'token',['revoke','nobody'],new Map(),io,reach)).toBe(1);
  expect(err.at(-1)).toBe('No token nobody');
  expect(await admin(h.db,'role',['rm','triage'],new Map(),io,reach)).toBe(0);
  expect((await live('role.removed')).subject).toBe('triage');
  // Only the operator's tokens remain: the one-off ones are gone.
  expect(h.db.query('SELECT name FROM token ORDER BY name').all()).toEqual([{name:'brain'},{name:'watcher'}]);
 }finally{await h.stop();rmSync(dir,{recursive:true,force:true})}
});

test('pipeline rules from the command line',()=>{
 const dir=mkdtempSync(join(tmpdir(),'kinetic-rules-'));
 try{
  const db=`--db=${join(dir,'hub.db')}`;
  writeFileSync(join(dir,'rule.json'),JSON.stringify({on:'pull_request.kinetic',roles:[{role:'review',requires:['cc','make']}],when:{bots:true}}));
  expect(run(['rule','set','pr-checks','--file',join(dir,'rule.json'),db])).toMatchObject({code:0,err:'Rule pr-checks is now version 1.\n'});
  expect(run(['rule','list',db]).out).toBe('pr-checks\tv1\ton pull_request.kinetic\treview\topened 0\n');
  expect(JSON.parse(run(['rule','show','pr-checks',db]).out)).toEqual({on:['pull_request.kinetic'],roles:[{role:'review',requires:['cc','make']}],when:{bots:true}});
  writeFileSync(join(dir,'bad.json'),JSON.stringify({on:'push',roles:[{role:'review'}]}));
  expect(run(['rule','set','pr-checks',`--file=${join(dir,'bad.json')}`,db])).toMatchObject({code:1,err:expect.stringContaining('on is a trigger')});
  expect(run(['rule','set','x',db]).code).toBe(2);
  expect(run(['rule','show','nope',db]).code).toBe(1);
  expect(run(['rule','rm','pr-checks',db])).toMatchObject({code:0,err:'Removed rule pr-checks. Tasks it opened go on.\n'});
  expect(run(['rule','rm','pr-checks',db]).code).toBe(1);
 }finally{rmSync(dir,{recursive:true,force:true})}
});
