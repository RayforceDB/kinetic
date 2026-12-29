import {afterAll,expect,test} from 'bun:test';
import {existsSync,mkdtempSync,readdirSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {assignment,fakeClaude,fixtureRepo} from './fixtures';
import {runAgent,type RunOptions} from './agent-run';

// The writer's CHECK commands, run by its node on a clean checkout. The fake agent adds a line to README.md and notes/new-file.txt.
const root=mkdtempSync(join(tmpdir(),'kinetic-check-'));
afterAll(()=>rmSync(root,{recursive:true,force:true}));
const {gitBase}=fixtureRepo(root),bin=fakeClaude(root);
const role={name:'fix',prompt:'You fix issues.',kind:'writes' as const};
function start(say:string,over={},o:Partial<RunOptions>={}){
 const work=mkdtempSync(join(root,'work-')),log=mkdtempSync(join(root,'log-')),sent:{method:string,params:any}[]=[];
 const run=runAgent(assignment({role,...over}),{work,bin,state:join(root,'state'),gitBase,env:{FAKE_MODE:'edit',FAKE_LOG:log,FAKE_SAY:say},send:(method,params)=>{sent.push({method,params})},...o});
 const of=(m:string)=>sent.filter(s=>s.method===m).map(s=>s.params);
 return {run,of,work,entries:()=>of('task.journal').flatMap(j=>j.entries) as any[],prompt:()=>JSON.parse(readFileSync(join(log,readdirSync(log)[0]!),'utf8')).prompt as string};
}

test('a check that passes with the change and fails without it goes with the result; the workspace\'s leftovers do not count',async()=>{
 const h=start('\nCHECK: grep -q edited README.md && test ! -e .kinetic && test -z "$(git log --format=%s | grep -v init)"');
 expect((await h.run.end).outcome).toBe('done');
 expect(h.of('task.done')[0].checks).toEqual([{command:expect.stringContaining('grep -q edited'),with:'pass',without:'fail'}]);
 expect(h.prompt()).toContain('`CHECK: <command>`');
 expect(readdirSync(h.work)).toEqual([]);
});

test('a change that fails its own check is given back with its work and the output, once; then the result says so',async()=>{
 const say='\nCHECK: echo broken here; exit 3',h=start(say),end=await h.run.end;
 expect(end.outcome).toBe('failed');
 expect(end.reason).toContain('broken here');
 expect(h.of('task.done')).toEqual([]);
 expect(h.of('task.checkpoint').at(-1).patch).toContain('edited by fake claude');
 const entry=h.entries().find(e=>e.type==='kinetic.check');
 expect(entry).toMatchObject({with:'fail',output:'broken here\n'});
 const again=start(say,{attempt:2,journal:[entry],patch:h.of('task.checkpoint').at(-1).patch});
 expect((await again.run.end).outcome).toBe('done');
 expect(again.of('task.done')[0].checks).toEqual([{command:'echo broken here; exit 3',with:'fail',output:'broken here\n'}]);
 expect(again.prompt()).toContain('failed its own CHECK command');
});

test('a check that never ends is stopped with what it started, and says so without giving the change back',async()=>{
 const mark=join(root,'late'),h=start(`\nCHECK: (sleep 2; touch ${mark}) & sleep 60`,{},{checkMs:300});
 expect((await h.run.end).outcome).toBe('done');
 expect(h.of('task.done')[0].checks[0].with).toBe('timeout');
 await Bun.sleep(2100);
 expect(existsSync(mark)).toBe(false);
});

test('a stop during a check hands the work back; no CHECK line, and a role that only reads, run nothing',async()=>{
 const h=start('\nCHECK: touch '+join(root,'began')+'; sleep 60');
 while(!existsSync(join(root,'began')))await Bun.sleep(20);
 h.run.stop('paused');
 expect((await h.run.end).outcome).toBe('yielded');
 expect(readdirSync(h.work)).toEqual([]);
 const none=start('');await none.run.end;
 expect(none.of('task.done')[0].checks).toBeUndefined();
 const reads=start('\nCHECK: false',{role:{...role,kind:'reads'}});await reads.run.end;
 expect(reads.of('task.done')[0].checks).toBeUndefined();
});
