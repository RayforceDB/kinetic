import {expect,test} from 'bun:test';
import {codes} from '../shared/bus';
import {createToken} from './tokens';
import {fakeGitHub,give,startHub,type BusClient,type StartedHub} from './testing';

// #225: a checkpoint that leaves out an untracked nested Git repository is saved, and what lacks one is never a result:
// not after a reassignment or a restart, not from a node that does not know the field, not sent again late.

const repo='octo/project',user={id:42,login:'maintainer'};
const events=(h:StartedHub,type:string):any[]=>h.db.find<{subject:string,data:string}>('event',{type},{order:'seq',cols:['subject','data']}).map(e=>({subject:e.subject,...JSON.parse(e.data)}));
const outer='diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-export const a=1;\n+export const a=2;\n';
const more=outer.replace('a=2','a=3');
const link=(path:string)=>`diff --git a/${path} b/${path}\nnew file mode 160000\nindex 0000000..1111111\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+Subproject commit ${'1'.repeat(40)}\n`;

async function world(){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n'}});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user});
 const start=(db?:StartedHub['db'])=>startHub({fake:gh,operators:['boss'],...db?{db}:{}});
 let h=await start();
 await h.hub.start();
 const lead=createToken(h.db,'morsel',Date.now(),'brain'),alice=h.pairNode({login:'alice',id:7}),bob=h.pairNode({login:'bob',id:8});
 const join=async(n:typeof alice)=>{const c=await h.connect(n);await c.request('ready',{agents:1,projects:'all'});return c};
 await give(h,repo,6,'fix');
 const w={gh,lead,alice,bob,join,get h(){return h},
  task:()=>h.hub.coord.liveTasks(repo,6)[0]!,
  async restart(){await h.stop();h=await start(h.db);await h.hub.start()},
  // Nothing the task made became a result, a revision or a write to GitHub.
  async unpublished(){
   await h.hub.publish.idle();await Bun.sleep(20);
   expect(events(h,'task.done')).toEqual([]);expect(h.db.count('draft_revision')).toBe(0);
   expect(gh.pulls).toEqual([]);expect(gh.calls.filter(c=>/^(POST|PATCH) \/repos\/octo\/project\/(git|pulls)/.test(c))).toEqual([]);
  }};
 return w;
}
type World=Awaited<ReturnType<typeof world>>;
const run=(name:string,f:(w:World)=>Promise<void>)=>test(name,async()=>{const w=await world();try{await f(w)}finally{await w.h.stop()}},30_000);
const at=(a:any)=>({task:a.task,attempt:a.attempt});
const lost=async(w:World,c:BusClient)=>{const n=events(w.h,'task.released').length;await c.close();for(let i=0;i<200&&events(w.h,'task.released').length===n;i++)await Bun.sleep(10)};

run('the omission outlives reassignment, a hub restart and complete captures of later workspaces; an older node\'s result is refused, also sent again',async w=>{
 const id=w.task().id;
 let c=await w.join(w.alice),a=await c.next('task.assign');
 expect(a.omitted).toBeUndefined();expect(a.instructions??'').not.toContain('incomplete');
 expect(await c.request('task.checkpoint',{...at(a),n:1,patch:outer,omitted:['nested/']})).toMatchObject({applied:true});
 expect(events(w.h,'task.checkpoint')[0]).toMatchObject({attempt:1,n:1,omitted:['nested/']});
 await w.restart();
 // The second attempt is told, before its instructions; its checkpoints look complete and clear nothing.
 c=await w.join(w.bob);a=await c.next('task.assign');
 expect(a).toMatchObject({attempt:2,patch:outer,omitted:['nested/']});
 expect(a.instructions).toStartWith('## The saved work is incomplete');expect(a.instructions).toContain('"nested/" (1 untracked nested Git repository)');
 await c.request('task.checkpoint',{...at(a),n:1,patch:more,omitted:['other/']});
 await c.request('task.checkpoint',{...at(a),n:2,patch:more});
 await lost(w,c);
 expect((await w.h.tool(w.lead,'task_get',{id:String(id)})).omitted).toEqual(['nested/']);
 // The third runs on a node that knows nothing of it, and finishes.
 c=await w.join(w.alice);a=await c.next('task.assign');
 expect(a).toMatchObject({attempt:3,patch:more,omitted:['nested/']});
 const done={...at(a),output:'All done.',patch:more+'\n'};
 expect(await c.request('task.done',done)).toEqual({ok:true,duplicate:false,refused:true});
 await expect(c.request('task.done',done)).rejects.toMatchObject({code:codes.stale});
 expect(w.h.hub.coord.task(id)).toMatchObject({state:'abandoned',patch:more+'\n',output:null});
 expect(events(w.h,'task.released').at(-1)).toMatchObject({attempt:3,reason:'failed',detail:expect.stringContaining('"nested/"')});
 expect(events(w.h,'task.abandoned')).toEqual([expect.objectContaining({reason:'incomplete'})]);
 expect(events(w.h,'room.message').at(-1).text).toContain('"nested/"');
 await w.unpublished();
 // Reopened, it is as incomplete as before.
 await w.h.tool(w.lead,'task_reopen',{id:String(id)});
 expect(await c.next('task.assign')).toMatchObject({attempt:4,omitted:['nested/']});
 await expect(c.request('task.done',done)).rejects.toMatchObject({code:codes.stale});
 // Given again: a new task from the base, that lacks nothing, and whose result counts.
 await w.h.tool(w.lead,'task_cancel',{id:String(id),reason:'start over'});
 await c.next('task.cancel');
 await w.h.tool(w.lead,'item_give',{repo,number:6,role:'fix',why:'Start over from the base.',instructions:'Keep the change of a.',trivial:true});
 a=await c.next('task.assign');
 expect(a).toMatchObject({attempt:1,patch:''});expect(a.task).not.toBe(String(id));expect(a.omitted).toBeUndefined();expect(a.instructions).not.toContain('incomplete');
 expect(await c.request('task.done',{...at(a),output:'Done.',patch:outer})).toEqual({ok:true,duplicate:false});
 expect(w.h.db.count('draft_revision')).toBe(1);
});

run('the same workspace captured whole again replaces its own partial checkpoint, also when that arrives late, but not once another attempt has the task',async w=>{
 const id=w.task().id,omitted=()=>w.h.hub.coord.task(id)!.omitted??null;
 let c=await w.join(w.alice);const a=await c.next('task.assign');
 await c.request('task.checkpoint',{...at(a),n:1,patch:outer,omitted:['nested/']});
 await c.request('task.checkpoint',{...at(a),n:2,patch:outer});
 expect(omitted()).toBeNull();
 // A retry of the partial one changes nothing.
 expect(await c.request('task.checkpoint',{...at(a),n:1,patch:outer,omitted:['nested/']})).toMatchObject({duplicate:true});
 expect(omitted()).toBeNull();
 await c.request('task.checkpoint',{...at(a),n:3,patch:outer,omitted:['nested/']});
 await c.request('ready',{agents:0,projects:'all'});await lost(w,c);
 expect(omitted()).not.toBeNull();
 // Lost, back, and nobody else has it yet: its queued complete checkpoint counts.
 c=await w.h.connect(w.alice);
 expect(await c.request('task.checkpoint',{...at(a),n:4,patch:outer})).toMatchObject({applied:true});
 expect(omitted()).toBeNull();
 await c.request('task.checkpoint',{...at(a),n:5,patch:outer,omitted:['nested/']});
 const b=await w.join(w.bob),second=await b.next('task.assign');
 expect(second).toMatchObject({attempt:2,omitted:['nested/']});
 expect(await c.request('task.checkpoint',{...at(a),n:6,patch:more})).toMatchObject({applied:false});
 await expect(c.request('task.done',{...at(a),output:'Late.',patch:more})).rejects.toMatchObject({code:codes.stale});
 expect(w.h.hub.coord.task(id)!.patch).toBe(outer);expect(omitted()).toContain('nested/');
 // The node that knows refuses for itself: the task ends at once, not after two more attempts.
 await b.request('task.fail',{...at(second),reason:'the result is refused: "nested/"',incomplete:true});
 expect(w.h.hub.coord.task(id)).toMatchObject({state:'abandoned',failures:1});
 await w.unpublished();
});

run('a result of the same workspace after its partial checkpoint is whole; only an inherited omission makes incomplete end a task',async w=>{
 const id=w.task().id,c=await w.join(w.alice);
 let a=await c.next('task.assign');
 await c.request('task.fail',{...at(a),reason:'crashed',incomplete:true});
 expect(w.h.hub.coord.task(id)!.state).not.toBe('abandoned');
 a=await c.next('task.assign');
 await c.request('task.checkpoint',{...at(a),n:1,patch:outer,omitted:['nested/']});
 await c.request('task.done',{...at(a),output:'Cleaned up, done.',patch:outer});
 expect(w.h.hub.coord.task(id)).toMatchObject({state:'done',patch:outer});expect(w.h.hub.coord.task(id)!.omitted??null).toBeNull();
 expect(w.h.db.count('draft_revision')).toBe(1);
});

run('an older node\'s gitlink of a nested repository is cut from what the hub keeps, and counts as left out',async w=>{
 const id=w.task().id,c=await w.join(w.alice);
 let a=await c.next('task.assign');
 await c.request('task.checkpoint',{...at(a),n:1,patch:link('nested')+outer});
 expect(w.h.hub.coord.task(id)!.patch).toBe(outer);
 expect(events(w.h,'task.checkpoint')[0].omitted).toEqual(['nested/']);
 expect(await c.request('task.done',{...at(a),output:'Done.',patch:more+link('nested')})).toEqual({ok:true,duplicate:false,refused:true});
 // Refused for its own workspace: the next attempt gets the edits and is told.
 a=await c.next('task.assign');
 expect(a).toMatchObject({attempt:2,patch:more,omitted:['nested/']});
 await w.unpublished();
});

run('a gitlink an older hub kept is found when the task is given out, and before a revision is published',async w=>{
 const id=w.task().id;
 w.h.db.update('task',{id},{patch:outer+link('nested')});
 await w.restart();
 const c=await w.join(w.alice),a=await c.next('task.assign');
 expect(a).toMatchObject({patch:outer,omitted:['nested/']});
 expect(w.h.hub.coord.task(id)!.patch).toBe(outer);
 await w.h.tool(w.lead,'task_cancel',{id:String(id),reason:'start over'});
 await w.h.tool(w.lead,'item_give',{repo,number:6,role:'fix',why:'Start over.',trivial:true});
 await c.next('task.cancel');
 const b=await c.next('task.assign');
 await c.request('task.done',{...at(b),output:'Done.',patch:outer});
 w.h.db.update('draft_revision',{n:1},{patch:outer+link('nested')});w.h.db.update('task',{id:Number(b.task)},{patch:outer+link('nested')});
 await w.h.tool(w.lead,'draft_publish',{repo,number:6,why:'Reviewed.'}).catch(()=>{});
 await w.h.hub.publish.idle();
 expect(w.gh.pulls).toEqual([]);expect(w.gh.calls.filter(x=>x.startsWith('POST /repos/octo/project/git'))).toEqual([]);
 expect(w.h.hub.coord.task(Number(b.task))!.publish_error).toContain('"nested/"');
});

run('a submodule\'s gitlink is work like any other',async w=>{
 const id=w.task().id,c=await w.join(w.alice),a=await c.next('task.assign');
 const moved=`diff --git a/lib b/lib\nindex 1111111..2222222 160000\n--- a/lib\n+++ b/lib\n@@ -1 +1 @@\n-Subproject commit ${'1'.repeat(40)}\n+Subproject commit ${'2'.repeat(40)}\n`;
 const added='diff --git a/.gitmodules b/.gitmodules\nnew file mode 100644\n--- /dev/null\n+++ b/.gitmodules\n@@ -0,0 +1,2 @@\n+[submodule "sub"]\n+\tpath = sub\n'+link('sub');
 await c.request('task.checkpoint',{...at(a),n:1,patch:added+moved});
 expect(w.h.hub.coord.task(id)).toMatchObject({patch:added+moved});expect(w.h.hub.coord.task(id)!.omitted??null).toBeNull();
 expect(await c.request('task.done',{...at(a),output:'Done.',patch:added+moved})).toEqual({ok:true,duplicate:false});
});
