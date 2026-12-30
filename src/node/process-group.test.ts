import {afterAll,beforeAll,expect,setDefaultTimeout,spyOn,test} from 'bun:test';
import {chmodSync,existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {assignment,fakeClaude,fixtureDir,fixtureRepo} from './fixtures';
import {runAgent,type RunOptions,type Stop} from './agent-run';
import {GROUP,linux,processGroup,type Kernel} from './process-group';

// #355: what an attempt's CLI leaves in its own process group ends with the attempt; nothing else does. Offline.
// Every helper is a sleep that ends by itself, so no test has to signal one, and is known by its pid with its start
// time, never by the pid alone.
setDefaultTimeout(30_000);
const linuxTest=test.skipIf(process.platform!=='linux'||!['x64','arm64'].includes(process.arch));
const LIFE=25;
let root:string,gitBase:string,claude:string,n=0;
beforeAll(()=>{root=fixtureDir('kinetic-group-test-');({gitBase}=fixtureRepo(root));claude=fakeClaude(root)});
afterAll(()=>rmSync(root,{recursive:true,force:true}));

type Id={pid:number,start:string};
// The fields of /proc/PID/stat after the command's name: state, parent, group, session, … and the start time (field 22).
const statOf=(pid:number)=>{try{const s=readFileSync(`/proc/${pid}/stat`,'latin1');return s.slice(s.lastIndexOf(')')+2).split(' ')}catch{return null}};
const alive=(p:Id)=>{const s=statOf(p.pid);return s!==null&&s[19]===p.start&&s[0]!=='Z'};
const groupOf=(p:Id)=>Number(statOf(p.pid)![2]);
async function until(f:()=>boolean){const end=Date.now()+10_000;while(!f()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(10)}}
async function idIn(file:string):Promise<Id>{
 await until(()=>existsSync(file)&&readFileSync(file,'utf8').endsWith('\n'));
 const [pid,start]=readFileSync(file,'utf8').trim().split(' ');return {pid:Number(pid),start:start!};
}
// A shell writes its own pid and start time to a file: read from here, it could have ended by then.
const SELF='echo $$ $(cut -d" " -f22 /proc/$$/stat)';
type Helper={pipes?:boolean,ignoreTerm?:boolean,own?:boolean,clean?:boolean};
// The shell line that leaves a helper behind, once it runs: pipes, it holds the output open; own, in its own session;
// clean, without the attempt's environment.
const leave=(file:string,h:Helper)=>`${h.clean?'env -u KINETIC_INBOX ':''}${h.own?'setsid ':''}sh -c '${h.ignoreTerm?'trap "" TERM; ':''}${SELF} > "$0"; exec sleep ${LIFE}' ${file}${h.pipes?'':' </dev/null >/dev/null 2>&1'} &
until [ -s ${file} ]; do sleep 0.01; done
`;
/** The fake CLI, which leaves a helper behind: the attempt, what it sent, its helper and its scratch. */
function attempt(mode:string,h:Helper={},o:Partial<RunOptions>={}){
 const dir=mkdtempSync(join(root,'t-')),file=join(dir,'helper'),leader=join(dir,'cli'),bin=join(dir,'claude'),sent:{method:string,params:any}[]=[];
 writeFileSync(bin,`#!/bin/sh\n${SELF} > ${leader}\necho early >> README.md\n${leave(file,h)}exec ${claude} "$@"\n`);chmodSync(bin,0o755);
 let sealed=0;
 const run=runAgent(assignment({task:`g${++n}`}),{work:join(root,'work'),state:join(root,'state'),bin,gitBase,env:{FAKE_MODE:mode},
  send:(method,params)=>{sent.push({method,params})},
  submitDone:async params=>{sent.push({method:'task.done',params});return true},
  beginScratch:()=>({temp:dir,complete:async()=>{sealed++}}),...o});
 const of=(m:string)=>sent.filter(s=>s.method===m).map(s=>s.params);
 return {run,of,helper:()=>idIn(file),cli:()=>idIn(leader),sealed:()=>sealed,
  ends:()=>sent.map(s=>s.method).filter(m=>['task.done','task.fail','task.yield'].includes(m)),
  notes:()=>of('task.journal').flatMap(j=>j.entries).filter((e:any)=>e.type==='kinetic.note'&&/process group/.test(e.text)),
  // The CLI has made its edits and waits to be stopped.
  working:()=>until(()=>run.progress().lastTool==='mcp__kinetic__room.post')};
}
const EDIT='+edited by fake claude';

for(const pipes of [false,true])for(const [mode,outcome,end] of [['edit','done','task.done'],['fail','failed','task.fail'],['quota','yielded','task.yield']] as const)
 linuxTest(`a helper left in the CLI's group with ${pipes?'the output open':'its output redirected'} is gone when the run ends: ${mode}`,async()=>{
  const t=attempt(mode,{pipes}),helper=await t.helper(); // the CLI goes on only once it runs
  expect((await t.run.end).outcome).toBe(outcome);
  expect(alive(helper)).toBe(false);
  expect(t.ends()).toEqual([end]);
  expect(t.notes()).toEqual([]);
  // Its edits are in the result, else in the last checkpoint.
  expect((mode==='edit'?t.of('task.done')[0]:t.of('task.checkpoint').at(-1)).patch).toContain(mode==='edit'?EDIT:'+early\n');
  expect(t.sealed()).toBe(mode==='edit'?1:0);
 });

linuxTest('a CLI that fails after its edits: they are in the last checkpoint, with what a helper wrote when it was told to end',async()=>{
 const dir=mkdtempSync(join(root,'t-')),bin=join(dir,'claude'),ready=join(dir,'ready');
 writeFileSync(bin,`#!/bin/sh
cat > /dev/null
echo edit >> README.md
sh -c 'trap "echo late > late.txt; exit" TERM; ${SELF} > ${ready}; for i in $(seq 250); do sleep 0.1; done' </dev/null >/dev/null 2>&1 &
until [ -s ${ready} ]; do sleep 0.01; done
exit 3
`);chmodSync(bin,0o755);
 const t=attempt('edit',{},{bin}),helper=await idIn(ready);
 expect((await t.run.end).outcome).toBe('failed');
 expect(alive(helper)).toBe(false);
 expect(t.ends()).toEqual(['task.fail']);
 const patch=t.of('task.checkpoint').at(-1).patch;
 expect(patch).toContain('+edit\n');expect(patch).toContain('+late\n');
});

for(const [what,stop] of [['a normal exit',null],['a cancel','cancel'],['a stop','stopped']] as [string,Stop|null][])
 linuxTest(`a helper that ignores SIGTERM is gone when the run ends after ${what}`,async()=>{
  const t=attempt(stop?'slow':'edit',{ignoreTerm:true}),helper=await t.helper(),cli=await t.cli();
  if(stop){await t.working();t.run.stop(stop)}
  await until(()=>!alive(cli));
  const from=performance.now();
  await t.run.end;
  // At most 2 s after SIGTERM and 1 s after SIGKILL (its output is redirected: nothing to drain); the rest is git's.
  expect(performance.now()-from).toBeLessThan(4500);
  expect(alive(helper)).toBe(false);
  expect(t.ends()).toEqual(stop==='cancel'?[]:stop?['task.yield']:['task.done']);
  if(stop!=='cancel')expect(t.of(stop?'task.checkpoint':'task.done').at(-1).patch).toContain(EDIT);
  expect(t.sealed()).toBe(stop?0:1);
 });

linuxTest('of four attempts at once, the three that end leave no helper; the fourth and an unrelated process are untouched',async()=>{
 const file=join(root,'unrelated');
 const other=Bun.spawn(['sh','-c',leave(file,{})+'wait'],{detached:true,stdin:'ignore',stdout:'ignore',stderr:'ignore'}),unrelated=await idIn(file);
 const [done,cancelled,stopped,running]=[attempt('edit'),attempt('slow',{ignoreTerm:true}),attempt('slow'),attempt('slow')] as const;
 const all=[done,cancelled,stopped,running],helpers=await Promise.all(all.map(t=>t.helper())),cli=await running.cli();
 await Promise.all([cancelled,stopped,running].map(t=>t.working()));
 cancelled.run.stop('cancel');stopped.run.stop('stopped');
 expect((await Promise.all([done,cancelled,stopped].map(t=>t.run.end))).map(e=>e.outcome)).toEqual(['done','cancelled','yielded']);
 expect(helpers.map(alive)).toEqual([false,false,false,true]);
 expect(alive(cli)).toBe(true);expect(running.run.progress().phase).toBe('running');
 expect(alive(unrelated)).toBe(true);expect(other.exitCode).toBeNull();
 running.run.stop('cancel');await running.run.end;
 expect(alive(helpers[3]!)).toBe(false);expect(alive(unrelated)).toBe(true);
});

for(const pipes of [false,true])linuxTest(`a helper in its own session is left alone and changes nothing${pipes?', also with the output open':''}`,async()=>{
 const t=attempt('edit',{own:true,pipes}),helper=await t.helper();
 expect((await t.run.end).outcome).toBe('done');
 expect(alive(helper)).toBe(true);expect(groupOf(helper)).toBe(helper.pid);
 expect(t.ends()).toEqual(['task.done']);expect(t.of('task.done')[0].patch).toContain(EDIT);
 expect(t.sealed()).toBe(1);expect(t.notes()).toEqual([]);
});

// The kernel's calls, seen, and changed to those of another kernel or answer.
type Sent={sig:number,flags:number};
function watched(change:(sig:number,flags:number)=>string|undefined=()=>undefined){
 const real=linux()!,sent:Sent[]=[];
 let probe:0|string|undefined;
 const kernel:Kernel={open:real.open,send(fd,sig,flags){
  const r=change(sig,flags)??real.send(fd,sig,flags);
  if(!sig&&flags===GROUP)probe??=r;
  if(sig&&r===0)sent.push({sig,flags});return r;
 }};
 return {kernel,sent,probe:()=>probe};
}
// Allow liveness probes but deny signals to groups and individual members alike.
const denied=(members=false)=>watched((sig,flags)=>members&&flags?'EINVAL':sig?'EPERM':undefined).kernel;
const before69=(_:number,flags:number)=>flags?'EINVAL':undefined;
// What is sent by number (process.kill), but for the probe with signal 0, which sends nothing.
function byNumber(){
 const calls:unknown[][]=[],real=process.kill.bind(process);
 const spy=spyOn(process,'kill').mockImplementation((pid,sig)=>{if(sig!==0)calls.push([pid,sig,statOf(-pid)?.[0]]);return real(pid,sig as NodeJS.Signals)});
 return {calls,[Symbol.dispose]:()=>{spy.mockRestore()}};
}
linuxTest('only a live leader permits a signal by number; a stopped clone leaves neither a helper nor a delayed signal',async()=>{
 using numbers=byNumber();
 function checkNumbers(w:ReturnType<typeof watched>,leader:number|null){
  expect([0,'EINVAL']).toContain(w.probe()!);
  // Before group pidfds, stop sends TERM by number while Bun still holds the leader.
  const expected=leader!==null&&w.probe()==='EINVAL'?[[-leader,'SIGTERM',expect.stringMatching(/^[^Z]$/)]]:[];
  expect(numbers.calls.splice(0)).toEqual(expected);
 }
 for(const stop of [null,'cancel'] as const){
  const w=watched(),t=attempt(stop?'slow':'edit',{ignoreTerm:true},{pidfd:w.kernel}),cli=await t.cli(),helper=await t.helper();
  if(stop){await t.working();t.run.stop(stop)}
  await t.run.end;
  expect(alive(helper)).toBe(false);checkNumbers(w,stop?cli.pid:null);
 }
 const dir=mkdtempSync(join(root,'t-')),file=join(dir,'helper'),git=join(dir,'git');
 writeFileSync(git,`#!/bin/sh\n${leave(file,{ignoreTerm:true})}exec sleep ${LIFE}\n`);chmodSync(git,0o755);
 const w=watched(),t=attempt('edit',{},{pidfd:w.kernel,env:{PATH:`${dir}:${process.env.PATH}`}}),helper=await idIn(file),leader=groupOf(helper);
 t.run.stop('cancel');
 expect((await t.run.end).outcome).toBe('cancelled');
 expect(alive(helper)).toBe(false);
 checkNumbers(w,leader);
 const count=w.sent.length;expect(count).toBeGreaterThan(0);
 await Bun.sleep(5200);
 expect(w.sent.length).toBe(count);expect(numbers.calls).toEqual([]);
});

const child=(script:string,mark:string)=>Bun.spawn(['sh','-c',script],{detached:true,env:{...process.env,KINETIC_INBOX:mark},stdin:'ignore',stdout:'ignore',stderr:'ignore'});
for(const [what,change] of [['by its pidfd',undefined],['before Linux 6.9',before69]] as const)
 linuxTest(`a handle whose group is gone signals nothing: ${what}`,async()=>{
  using numbers=byNumber();
  const w=watched(change),proc=child('exit 0','/x/gone'),g=processGroup(proc,'KINETIC_INBOX=/x/gone',w.kernel);
  await proc.exited;
  g.stop();g.signal('SIGKILL');
  expect(await g.settle()).toBe(true);expect(g.gone()).toBe(true);
  g.close();g.signal('SIGKILL');
  expect(w.sent).toEqual([]);expect(numbers.calls).toEqual([]);
 });

linuxTest('the group stays the same one after its leader ended and was reaped; a closed handle signals nothing',async()=>{
 const file=join(root,'orphan'),proc=child(leave(file,{}),'/x/orphan'),w=watched(),g=processGroup(proc,'KINETIC_INBOX=/x/orphan',w.kernel);
 const helper=await idIn(file);await proc.exited;
 expect(statOf(proc.pid)).toBeNull();expect(groupOf(helper)).toBe(proc.pid);expect(g.gone()).toBe(false);
 const closed=processGroup(child('exit 0','/x/closed'),'KINETIC_INBOX=/x/closed',w.kernel);closed.stop();closed.close();
 using numbers=byNumber();
 const count=w.sent.length;closed.signal('SIGKILL');expect(w.sent.length).toBe(count);
 expect(await g.settle()).toBe(true);expect(alive(helper)).toBe(false);
 expect([0,'EINVAL']).toContain(w.probe()!);
 const sent=w.sent.slice(count);expect(sent.length).toBeGreaterThan(0);
 expect(sent.every(s=>s.flags===(w.probe()===0?GROUP:0))).toBe(true);
 expect(numbers.calls).toEqual([]);
 g.close();
});

// Before Linux 6.9 a pidfd reaches one process: each member is proven by its group, its session and the attempt's environment.
linuxTest('before Linux 6.9 the attempt\'s proven members are stopped; another attempt\'s and a member without its environment are not',async()=>{
 using numbers=byNumber();
 const [mine,stubborn,clean,stranger,other]=['mine','stubborn','clean','stranger','other'].map(f=>join(root,`old-${f}`)) as [string,string,string,string,string];
 const mark='KINETIC_INBOX=/x/one';
 // In the group: two of the attempt's, one without the value, one with another attempt's. And another attempt's own group.
 const proc=child(leave(mine,{})+leave(stubborn,{ignoreTerm:true})+leave(clean,{clean:true})+'export KINETIC_INBOX=/x/one-more\n'+leave(stranger,{}),'/x/one');
 const w=watched(before69),g=processGroup(proc,mark,w.kernel);
 const second=child(leave(other,{}),'/x/two');
 const ids=await Promise.all([mine,stubborn,clean,stranger,other].map(idIn));
 await Promise.all([proc.exited,second.exited]);
 expect(ids.slice(0,4).map(groupOf)).toEqual(Array(4).fill(proc.pid));
 const from=performance.now();
 expect(await g.settle()).toBe(false);
 expect(performance.now()-from).toBeLessThan(3500);
 expect(ids.map(alive)).toEqual([false,false,true,true,true]);
 expect(w.sent.length).toBeGreaterThan(0);expect(w.sent.every(s=>s.flags===0)).toBe(true);expect(numbers.calls).toEqual([]);
 g.close();
});

linuxTest('before Linux 6.9 a run ends its helper too, and seals',async()=>{
 const t=attempt('edit',{ignoreTerm:true},{pidfd:watched(before69).kernel}),helper=await t.helper();
 expect((await t.run.end).outcome).toBe('done');
 expect(alive(helper)).toBe(false);expect(t.sealed()).toBe(1);expect(t.notes()).toEqual([]);
});

// Cleanup that cannot be proven: the result goes out as ever, the scratch stays unsealed, and the journal says so.
for(const [what,helper,pidfd] of [
 ['a member that may not be signalled (EPERM)',{},()=>denied()],
 ['individual pidfds denied before Linux 6.9 (EPERM)',{},()=>denied(true)],
 ['a kernel without pidfds',{},()=>null],
 ['an unproven member before Linux 6.9',{clean:true},()=>watched(before69).kernel],
] as [string,Helper,()=>Kernel|null][])linuxTest(`the result is sent and nothing is sealed when the group cannot be shown to be gone: ${what}`,async()=>{
 using numbers=byNumber();
 const t=attempt('edit',helper,{pidfd:pidfd()}),left=await t.helper();
 expect((await t.run.end).outcome).toBe('done');
 expect(alive(left)).toBe(true);
 expect(t.ends()).toEqual(['task.done']);expect(t.of('task.done')[0].patch).toContain(EDIT);
 expect(t.sealed()).toBe(0);expect(t.notes().length).toBe(1);expect(t.notes()[0].text).toContain('confirmed gone and the hub accepts the result');expect(numbers.calls).toEqual([]);
});

linuxTest('without pidfds a stop still ends a running CLI and its group, and a run that leaves nothing seals',async()=>{
 const t=attempt('slow',{},{pidfd:null}),helper=await t.helper();
 await t.working();t.run.stop('stopped');
 expect((await t.run.end).outcome).toBe('yielded');expect(alive(helper)).toBe(false);
 const clean=attempt('edit',{own:true},{pidfd:null});
 expect((await clean.run.end).outcome).toBe('done');expect(clean.sealed()).toBe(1);
});

// Release the helper only after settle failed. Hold git until it has actually disappeared,
// so the pre-submission check sees a gone group without relying on relative sleep times.
for(const ack of [false,true])linuxTest(`a helper exits after the warning but before submission: ACK=${ack}`,async()=>{
 const dir=mkdtempSync(join(root,'late-')),bin=join(dir,'claude'),git=join(dir,'git'),file=join(dir,'helper'),release=join(dir,'release');
 writeFileSync(bin,`#!/bin/sh
sh -c '${SELF} > "$0"; for i in $(seq 500); do [ -f "$1" ] && exit 0; sleep 0.02; done' "${file}" "${release}" </dev/null >/dev/null 2>&1 &
until [ -s "${file}" ]; do sleep 0.01; done
exec "${claude}" "$@"
`);chmodSync(bin,0o755);
 writeFileSync(git,`#!/bin/sh
if [ -s "${file}" ]; then
 read pid start < "${file}"
 for i in $(seq 500); do
  [ "$(cut -d' ' -f22 /proc/$pid/stat 2>/dev/null)" = "$start" ] || break
  sleep 0.02
 done
fi
PATH="$ORIGINAL_PATH" exec git "$@"
`);chmodSync(git,0o755);
 const submitted:any[]=[];
 const t=attempt('edit',{},{bin,pidfd:null,env:{PATH:`${dir}:${process.env.PATH}`,ORIGINAL_PATH:process.env.PATH!,FAKE_MODE:'edit'},submitDone:async params=>{submitted.push(params);return ack}});
 const helper=await idIn(file);
 await until(()=>t.notes().length>0);
 expect(alive(helper)).toBe(true);expect(t.sealed()).toBe(0);
 expect(t.notes()[0].text).toContain('confirmed gone and the hub accepts the result');
 writeFileSync(release,'');
 expect((await t.run.end).outcome).toBe('done');expect(alive(helper)).toBe(false);
 expect(t.ends()).toEqual([]);expect(submitted.length).toBe(1);expect(submitted[0].patch).toContain(EDIT);
 expect(t.sealed()).toBe(ack?1:0);
});

test('by number, as on macOS: a helper is ended after its leader was reaped, one in its own group is not, and an empty group gets nothing',async()=>{
 const proc=Bun.spawn(['sh','-c',`sleep ${LIFE} </dev/null >/dev/null 2>&1 & exit 0`],{detached:true,stdio:['ignore','ignore','ignore']});
 const other=Bun.spawn(['sleep',String(LIFE)],{detached:true,stdio:['ignore','ignore','ignore']});
 const g=processGroup(proc,'X=1',null,true);
 try{
  await proc.exited;
  expect(g.gone()).toBe(false);
  expect(await g.settle()).toBe(true);
  expect(other.exitCode===null&&other.signalCode===null).toBe(true);
  const kill=spyOn(process,'kill');
  try{g.signal('SIGKILL');expect(kill).not.toHaveBeenCalled()}finally{kill.mockRestore()}
 }finally{g.close();other.kill()}
});
