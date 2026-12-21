import {afterAll,expect,test} from 'bun:test';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {dirname,isAbsolute,join} from 'node:path';
import {runAgent,type RunOptions} from './agent-run';
import {assignment,fixtureRepo} from './fixtures';
import {AGENT_NAMES} from './harness';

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
