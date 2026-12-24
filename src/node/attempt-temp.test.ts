import {afterAll,expect,test} from 'bun:test';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {basename,dirname,isAbsolute,join} from 'node:path';
import {runAgent,type RunOptions} from './agent-run';
import {assignment,fixtureRepo} from './fixtures';
import {AGENT_NAMES} from './harness';
import {Rdb} from './rdb';
import {taskScratch} from './scratch';

const root=mkdtempSync('/tmp/kin-attempt-');
afterAll(()=>rmSync(root,{recursive:true,force:true}));
const {gitBase}=fixtureRepo(root),bin=join(root,'fake'),work=join(root,'work');
// Even the negative control (inherited temp) writes only inside the fixture.
const shared=mkdtempSync(join(root,'shared-'));
writeFileSync(bin,`#!/bin/sh
set -eu
cat >/dev/null
if [ "$VALUE" = checkpoint ]; then "$BUN" "$PROBE"; fi
printf '%s' "$VALUE" > "$TMPDIR/replay"
printf '%s\\n' "$TMPDIR" "$TMP" "$TEMP" > "$LOG"
i=0
while [ -n "$GATE" ] && [ ! -f "$GATE" ]; do
 i=$((i+1)); [ "$i" -lt 500 ] || exit 1
 sleep 0.02
done
[ "$(cat "$TMPDIR/replay")" = "$VALUE" ]
echo '{"type":"result","subtype":"success","result":"ok","is_error":false}'
`,{mode:0o700});
function start(value:string,gate='',options:Partial<RunOptions>={}){
 const log=join(root,'log-'+value);
 const run=runAgent(assignment(),{gitBase,bin,work,state:root,send:()=>{},...options,
  env:{BUN:process.execPath,PROBE:join(root,'checkpoint.ts'),LOG:log,VALUE:value,GATE:gate,TMPDIR:shared,TMP:shared,TEMP:shared,...options.env}});
 function temp(){
  const paths=readFileSync(log,'utf8').trimEnd().split('\n'),path=paths[0];
  expect(paths).toEqual([path,path,path]);expect(isAbsolute(path)).toBe(true);
  return path;
 }
 return {run,log,temp};
}

test('one attempt finishes and cleans up while its sibling still needs its replay',async()=>{
 const gate=join(root,'release'),a=start('first',gate);
 try{
  for(let i=0;i<500&&!existsSync(a.log);i++)await Bun.sleep(10);
  expect(existsSync(a.log)).toBe(true);
  const b=start('second','',{beginScratch:()=>undefined});
  expect((await b.run.end).outcome).toBe('done');
  expect(readFileSync(join(a.temp(),'replay'),'utf8')).toBe('first');
  expect(b.temp()).not.toBe(a.temp());expect(existsSync(b.temp())).toBe(false);
  expect(existsSync(join(shared,'replay'))).toBe(false);
 }finally{writeFileSync(gate,'');await a.run.end}
 expect((await a.run.end).outcome).toBe('done');expect(existsSync(a.temp())).toBe(false);
},15000);

for(const agent of AGENT_NAMES)test(`${agent}: keep retains private temp without starting managed cleanup`,async()=>{
 let began=false;
 const a=start(agent,'',{agent,keep:true,beginScratch:()=>{began=true;return undefined}});
 await a.run.end; // This probe emits only Claude's result format.
 expect(began).toBe(false);expect(existsSync(a.run.dir)).toBe(true);
 expect(a.temp()).not.toBe(shared);
 expect(statSync(a.temp()).mode&0o777).toBe(0o700);
 expect(readFileSync(join(a.temp(),'replay'),'utf8')).toBe(agent);
});

test('a quoted workspace still lets the agent checkpoint and reopen Rayforce under its inherited temp parent',async()=>{
 writeFileSync(join(root,'checkpoint.ts'),`import {Rdb} from ${JSON.stringify(join(import.meta.dir,'rdb.ts'))};
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const dir=join(tmpdir(),'node.rdb');
const db=new Rdb({dir});
db.insert('activity',{at:123,kind:'started',text:'saved'});
db.checkpoint();
db.close();
const reopened=new Rdb({dir});
if(reopened.count('activity')!==1)throw Error('missing activity after reopen');
reopened.close();`);
 const a=start('checkpoint','',{work:join(root,'work"quote')});
 expect(await a.run.end).toMatchObject({outcome:'done',reason:''});
 expect(dirname(a.temp())).toBe(shared);
 expect(existsSync(a.temp())).toBe(false);
});

test('incompatible preferences are skipped in favor of a usable short parent',async()=>{
 mkdirSync(join(root,'bad"path'));mkdirSync(join(root,'x'.repeat(65)));
 const a=start('alternate','',{env:{TMPDIR:join(root,'bad"path'),TMP:join(root,'x'.repeat(65)),TEMP:shared}});
 expect((await a.run.end).outcome).toBe('done');
 expect(dirname(a.temp())).toBe(shared);
 const b=start('fallback','',{env:{TMPDIR:'relative',TMP:join(root,'missing'),TEMP:undefined}});
 expect((await b.run.end).outcome).toBe('done');
 expect(dirname(b.temp())).toBe('/tmp');
 expect(existsSync(b.temp())).toBe(false);
});

for(const [name,compatible] of [['has space',false],['has%percent',false],['has:~tilde',false],['Az09._-+,:@~é',true]] as const)test(`Rayforce temp parent compatibility: ${name}`,async()=>{
 const parent=join(root,name);
 mkdirSync(parent);
 const a=start('chars-'+name,'',{env:{TMPDIR:parent,TMP:shared}});
 expect((await a.run.end).outcome).toBe('done');
 expect(dirname(a.temp())).toBe(compatible?parent:shared);
});

// Accident prevention only: dotglob, find and explicit dot patterns still reach siblings.
for(const kind of ['fallback','managed'] as const)test.skipIf(kind==='managed'&&process.platform!=='linux')(`ordinary wildcards beside live ${kind} attempts match neither, while each reaches its own worktree`,async()=>{
 const state=mkdtempSync(join(root,'state-')),managed=kind==='managed',parent=join(state,managed?'task-temp-v1':'parent');
 mkdirSync(parent,{mode:0o700});
 const agent=join(state,'agent'),gate=join(state,'release'),previous=process.env.KINETIC_ALLOW_CLEANUP;
 writeFileSync(agent,`#!/bin/sh
set -eu
cat >/dev/null
d=$(mktemp -d "$TMPDIR/tmp.XXXXXX")
mkdir "$d/w"
echo "$VALUE" > "$d/w/owner"
printf '%s\\n' "$TMPDIR" "$TMP" "$TEMP" > "$LOG.part"
mv "$LOG.part" "$LOG"
i=0
while [ ! -f "$GATE" ]; do
 i=$((i+1)); [ "$i" -lt 500 ] || exit 1
 sleep 0.02
done
[ "$(cat "$TMPDIR"/tmp.*/w/owner)" = "$VALUE" ]
cd "$TMPDIR"
[ "$(cat */w/owner)" = "$VALUE" ]
echo '{"type":"result","subtype":"success","result":"ok","is_error":false}'
`,{mode:0o700});
 // What sh expands a pattern to in the parent; a pattern without a match stays literal.
 const matches=(pattern:string)=>Bun.spawnSync(['sh','-c',`for p in ${pattern}; do [ ! -e "$p" ] || echo "$p"; done`],{cwd:parent}).stdout.toString().split('\n').filter(Boolean);
 let db:Rdb|undefined;const runs:ReturnType<typeof start>[]=[];
 try{
  process.env.KINETIC_ALLOW_CLEANUP='1';
  const scratch=managed?taskScratch(db=new Rdb(),state):undefined;
  for(const name of ['one','two'])runs.push(start(`${kind}-${name}`,gate,{bin:agent,submitDone:async()=>true,beginScratch:scratch?.begin,env:{TMPDIR:parent,TMP:parent,TEMP:parent}}));
  for(let i=0;i<500&&!runs.every(r=>existsSync(r.log));i++)await Bun.sleep(10);
  expect(new Set(runs.map(r=>r.temp())).size).toBe(2);
  for(const r of runs)expect(dirname(r.temp())).toBe(parent);
  // A visible worktree in the same place shows that the patterns do select one.
  mkdirSync(join(parent,'seen','tmp.x','w'),{recursive:true});writeFileSync(join(parent,'seen','tmp.x','w','owner'),'');
  expect(['*','*/*','*/tmp.*/w','*/*/w/owner'].map(matches)).toEqual([['seen'],['seen/tmp.x'],['seen/tmp.x/w'],['seen/tmp.x/w/owner']]);
  writeFileSync(gate,'');
  for(const r of runs)expect(await r.run.end).toMatchObject({outcome:'done',reason:''});
  if(scratch)expect(await scratch.cleanup.preview()).toMatchObject({count:2,more:false});
  for(const r of runs)expect(existsSync(r.temp())).toBe(managed);
 }finally{
  writeFileSync(gate,'');await Promise.all(runs.map(r=>r.run.end));db?.close();
  if(previous===undefined)delete process.env.KINETIC_ALLOW_CLEANUP;else process.env.KINETIC_ALLOW_CLEANUP=previous;
 }
},15000);

test('a 53-byte temp parent is used, also by a Rayforce checkpoint, and a 54-byte one is skipped',async()=>{
 const probe=join(root,'boundary.ts');
 writeFileSync(probe,`import {Rdb} from ${JSON.stringify(join(import.meta.dir,'rdb.ts'))};
const dir=process.env.TMPDIR+'/node.rdb',db=new Rdb({dir});
db.insert('activity',{at:123,kind:'started',text:'saved'});
db.checkpoint();db.close();
const reopened=new Rdb({dir});
if(reopened.count('activity')!==1)throw Error('missing activity after reopen');
reopened.close();`);
 const env={BUN:process.execPath,PROBE:probe,LOG:join(root,'log-checkpoint')};
 for(const bytes of [53,54]){
  const parent=join(root,'p'.repeat(bytes-Buffer.byteLength(root)-1));
  expect(Buffer.byteLength(parent)).toBe(bytes);mkdirSync(parent);
  const a=start('checkpoint','',{env:{...env,TMPDIR:parent}});
  expect(await a.run.end).toMatchObject({outcome:'done',reason:''});
  expect(dirname(a.temp())).toBe(bytes===53?parent:shared);
  if(bytes===53)expect(Buffer.byteLength(a.temp())).toBe(64);
  expect(basename(a.temp())).toMatch(/^\.kin\w{6}$/);expect(existsSync(a.temp())).toBe(false);
 }
});

test('the last resort in /tmp is hidden too',async()=>{
 const a=start('last','',{env:{TMPDIR:'relative',TMP:undefined,TEMP:undefined}});
 expect((await a.run.end).outcome).toBe('done');
 expect(dirname(a.temp())).toBe('/tmp');expect(basename(a.temp())).toMatch(/^\.kin\w{6}$/);
 expect(existsSync(a.temp())).toBe(false);
});
