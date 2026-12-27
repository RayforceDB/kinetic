import {test,expect} from 'bun:test';
import {blobId} from './patch';
import {filePatch} from './merge3';
import {compareRevisions,comparisonText,maxCompared,maxListed,maxRecordBytes,maxTextBytes,noteText,type Comparison,type Tree} from './revision-compare';

// What changed since the approved revision (#364): the approved revision replayed onto the current one's base and compared
// path by path, by blob id and mode, with explicit unknowns. Trees here are in memory, as the hub would read them.

type Files=Record<string,string|{content:string,mode:string}>;
const B0='a'.repeat(40),B1='b'.repeat(40),B2='c'.repeat(40);
const norm=(f:Files[string]|undefined)=>f===undefined?null:typeof f==='string'?{content:f,mode:'100644'}:f;
const tree=(files:Files):Tree=>({
 read:async p=>norm(files[p]),
 entry:async p=>{const f=norm(files[p]);return f?{blob:blobId(Buffer.from(f.content)),mode:f.mode}:null},
});
// A patch from one set of files to another, as git writes it.
const patchOf=(from:Files,to:Files)=>[...new Set([...Object.keys(from),...Object.keys(to)])].sort().map(p=>filePatch(p,norm(from[p]),norm(to[p]))).join('');
const run=(o:{approved:{base:string,patch:string,compacted?:boolean},current:{base:string,patch:string},bases:Record<string,Files>,descends?:boolean|'throw'})=>compareRevisions({
 approved:{revision:2,tasks:[11],compacted:false,...o.approved},current:{revision:3,...o.current},
 trees:async sha=>{if(!o.bases[sha])throw Error(`GitHub answered 404 for ${sha.slice(0,12)}`);return tree(o.bases[sha]!)},
 descends:async()=>{if(o.descends==='throw')throw Error('GitHub answered 502');return o.descends??true},
});
const byPath=(c:Comparison)=>c.state==='compared'?Object.fromEntries(c.paths.map(p=>[p.path,p])):{};
const log='# Changelog\n\n## Unreleased\n\n- Older note.\n\n## 1.0.0\n\n- First.\n';
const base0:Files={'CHANGELOG.md':log,'src/a.ts':'export const a=1;\n','src/b.ts':'export const b=1;\n','src/c.ts':'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n','run.sh':'echo hi\n'};
// The approved revision: a code change, a note, a change to c and a new file.
const approvedFiles:Files={...base0,'CHANGELOG.md':log.replace('- Older note.','- Draft note.\n- Older note.'),'src/a.ts':'export const a=2;\n','src/b.ts':'export const b=2;\n',
 'src/c.ts':'one\ntwo\nthree\nfour\nfive\nsix\nseven\nEIGHT\n','src/new.ts':'export const fresh=true; // SECRET-APPROVED-LINE\n'};
const approvedPatch=patchOf(base0,approvedFiles);
// The base moved: another note where the draft's goes, b already changed as the draft changes it, c changed elsewhere.
const base1:Files={...base0,'CHANGELOG.md':log.replace('- Older note.','- Upstream note.\n- Older note.'),'src/b.ts':'export const b=2;\n','src/c.ts':'ONE\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n'};
// The refresh, resolved as a writer would: both notes, the rest as the replay has it.
const refreshed:Files={...base1,'CHANGELOG.md':log.replace('- Older note.','- Draft note.\n- Upstream note.\n- Older note.'),'src/a.ts':'export const a=2;\n',
 'src/c.ts':'ONE\ntwo\nthree\nfour\nfive\nsix\nseven\nEIGHT\n','src/new.ts':approvedFiles['src/new.ts']!};

test('same-base replay: every path replayed, nothing moved, the same base said',async()=>{
 const c=await run({approved:{base:B0,patch:approvedPatch},current:{base:B0,patch:patchOf(base0,approvedFiles)},bases:{[B0]:base0}});
 expect(c).toMatchObject({state:'compared',same_base:true,approved:{revision:2,base:B0,tasks:[11]},current:{revision:3,base:B0},omitted:0,
  counts:{replayed:5,absorbed:0,'conflict-resolved':0,'writer-edit':0,base_moved:0}});
 expect(comparisonText(c)).toContain('(the same base)');
});

test('a refresh whose only change past the approved revision is a resolved CHANGELOG.md conflict: that path conflict-resolved, every other replayed or absorbed',async()=>{
 const c=await run({approved:{base:B0,patch:approvedPatch},current:{base:B1,patch:patchOf(base1,refreshed)},bases:{[B0]:base0,[B1]:base1}});
 expect(c.state).toBe('compared');
 const p=byPath(c);
 expect(p['CHANGELOG.md']).toMatchObject({status:'conflict-resolved',conflict:'content',base_moved:true,changes:['content']});
 expect(p['src/a.ts']).toMatchObject({status:'replayed',base_moved:false});
 expect(p['src/new.ts']).toMatchObject({status:'replayed',base_moved:false,current:{blob:blobId(Buffer.from(approvedFiles['src/new.ts'] as string)),mode:'100644'}});
 // Upstream absorption: the new base already had b's change; c's merged cleanly beside an upstream change.
 expect(p['src/b.ts']).toMatchObject({status:'absorbed',base_moved:true});
 expect(p['src/c.ts']).toMatchObject({status:'replayed',base_moved:true});
 expect(c).toMatchObject({counts:{'conflict-resolved':1,'writer-edit':0,absorbed:1,replayed:3,base_moved:3},same_base:false});
 const text=comparisonText(c);
 // The approved revision, both bases and the current revision, named.
 for(const s of ['Revision 2 of this draft was approved (review task 11)',`on base ${B0}`,'You review revision 3',`on base ${B1}`])expect(text).toContain(s);
 expect(text).toContain('- conflict-resolved, base_moved: CHANGELOG.md (replay ');
 expect(text).toContain('- replayed: src/a.ts (');
 expect(text).toContain('- absorbed, base_moved: src/b.ts (');
 // Never that equal blobs prove anything, nor that the approval holds; no line of the approved patch.
 expect(text).toContain('do not prove that nothing changed upstream');
 expect(text).toContain('the approval of revision 2 does not carry over to revision 3');
 const rest=text.replace('they do not prove that nothing changed upstream','').replace('the approval of revision 2 does not carry over to revision 3','');
 expect(rest).not.toMatch(/\bproves?\b|\bcarr(y|ies) over\b|\bstill holds\b|\bdigest/i);
 for(const s of [text,JSON.stringify(c)]){expect(s).not.toContain('SECRET-APPROVED-LINE');expect(s).not.toContain('Draft note');expect(s).not.toContain('@@')}
});

test('only the changelog moved upstream: CHANGELOG.md conflict-resolved, every other path replayed',async()=>{
 const only:Files={...base0,'CHANGELOG.md':base1['CHANGELOG.md']!};
 const c=await run({approved:{base:B0,patch:approvedPatch},current:{base:B1,patch:patchOf(only,{...approvedFiles,'CHANGELOG.md':refreshed['CHANGELOG.md']!})},bases:{[B0]:base0,[B1]:only}});
 expect(c).toMatchObject({state:'compared',counts:{'conflict-resolved':1,replayed:4,absorbed:0,'writer-edit':0,base_moved:1},omitted:0});
 expect(byPath(c)['CHANGELOG.md']).toMatchObject({status:'conflict-resolved',base_moved:true});
});

test('a writer edit where the replay is clean is writer-edit, with modes and deletions compared per path',async()=>{
 const edited:Files={...refreshed,'src/a.ts':'export const a=3;\n','run.sh':{content:'echo hi\n',mode:'100755'}};
 delete edited['src/new.ts'];
 edited['src/extra.ts']='export const extra=1;\n';
 const c=await run({approved:{base:B0,patch:approvedPatch},current:{base:B1,patch:patchOf(base1,edited)},bases:{[B0]:base0,[B1]:base1}});
 const p=byPath(c);
 expect(p['src/a.ts']).toMatchObject({status:'writer-edit',base_moved:false,changes:['content']});
 expect(p['run.sh']).toMatchObject({status:'writer-edit',changes:['mode'],replay:{mode:'100644'},current:{mode:'100755'}});
 expect(p['run.sh']!.replay!.blob).toBe(p['run.sh']!.current!.blob);
 expect(p['src/new.ts']).toMatchObject({status:'writer-edit',changes:['deleted'],current:null});
 expect(p['src/extra.ts']).toMatchObject({status:'writer-edit',changes:['added'],replay:null});
 expect(p['CHANGELOG.md']!.status).toBe('conflict-resolved');
 const text=comparisonText(c);
 expect(text).toContain('- writer-edit: run.sh (replay ');
 expect(text).toMatch(/- writer-edit: src\/new\.ts \(replay [0-9a-f]{12} 100644; now none; deleted\)/);
 // Same base too: an edit is told apart from the replay.
 const same=await run({approved:{base:B0,patch:approvedPatch},current:{base:B0,patch:patchOf(base0,{...approvedFiles,'src/a.ts':'export const a=9;\n'})},bases:{[B0]:base0}});
 expect(byPath(same)['src/a.ts']).toMatchObject({status:'writer-edit',base_moved:false});
});

test('a compacted prior patch, an unreadable base, a new base off the old one\'s history: indeterminate, the reason named',async()=>{
 const current={base:B1,patch:patchOf(base1,refreshed)};
 const cases:[Parameters<typeof run>[0],string][]=[
  [{approved:{base:B0,patch:'',compacted:true},current,bases:{[B0]:base0,[B1]:base1}},'prior-patch-compacted'],
  [{approved:{base:B0,patch:approvedPatch},current,bases:{[B1]:base1}},'base-unreadable'],
  [{approved:{base:B0,patch:approvedPatch},current,bases:{[B0]:base0,[B1]:base1},descends:'throw'},'base-unreadable'],
  [{approved:{base:'main',patch:approvedPatch},current,bases:{[B0]:base0,[B1]:base1}},'base-unreadable'],
  [{approved:{base:B0,patch:approvedPatch},current,bases:{[B0]:base0,[B1]:base1},descends:false},'base-not-descendant'],
  [{approved:{base:B2,patch:approvedPatch},current,bases:{[B2]:{'src/a.ts':'other\n'},[B1]:base1}},'prior-patch-unapplied'],
 ];
 for(const [o,reason] of cases){
  const c=await run(o);
  expect(c).toMatchObject({state:'indeterminate',reason});
  expect(c).not.toHaveProperty('paths');
  const text=comparisonText(c);
  expect(text).toContain(`Indeterminate (${reason}): `);
  expect(text).toContain('Nothing is classified');
  expect(text).not.toContain('SECRET-APPROVED-LINE');
 }
});

test('bounded: past maxCompared paths nothing is classified; past maxListed the rest is counted; the text keeps to its bytes',async()=>{
 const many=(n:number,v:string)=>Object.fromEntries(Array.from({length:n},(_,i)=>[`src/f${String(i).padStart(4,'0')}.ts`,`export const v='${v}'; // SECRET-APPROVED-LINE\n`]));
 const big=await run({approved:{base:B0,patch:patchOf({},many(maxCompared+1,'x'))},current:{base:B0,patch:patchOf({},many(maxCompared+1,'x'))},bases:{[B0]:{}}});
 expect(big).toMatchObject({state:'indeterminate',reason:'too-large'});
 const n=maxListed+50,files=many(n,'x');
 const c=await run({approved:{base:B0,patch:patchOf({},files)},current:{base:B0,patch:patchOf({},{...files,'src/f0007.ts':'changed\n'})},bases:{[B0]:{}}});
 expect(c).toMatchObject({state:'compared',omitted:50,counts:{replayed:n-1,'writer-edit':1}});
 if(c.state!=='compared')throw Error('not compared');
 expect(c.paths).toHaveLength(maxListed);
 // The edit comes first, whatever its place among the paths.
 expect(c.paths[0]).toMatchObject({path:'src/f0007.ts',status:'writer-edit'});
 const text=comparisonText(c);
 expect(Buffer.byteLength(text)).toBeLessThanOrEqual(maxTextBytes);
 expect(text).toContain('- writer-edit: src/f0007.ts');
 const said=Number(/- and (\d+) more paths omitted/.exec(text)![1]),listed=text.split('\n').filter(l=>/^- (replayed|writer-edit)/.test(l)).length;
 expect(listed+said).toBe(n);
 expect(text).not.toContain('SECRET-APPROVED-LINE');
 // Less room: still whole lines, the head and the caveat always there.
 const small=comparisonText(c,1500);
 expect(Buffer.byteLength(small)).toBeLessThanOrEqual(1500);
 expect(small).toContain('does not carry over');
 expect(small).toContain(`on base ${B0}`);
});

// A binary modification as git diff --binary writes it: the hub's patch reader takes only new binary files.
const binaryChange=['diff --git a/img.bin b/img.bin','index 96db3e1c616a9650209b6a2491a6a663261c7edf..805d8ffd345dcd569f9cccac756bda540c5050c2 100644','GIT binary patch','literal 7',
 'Ocmb=ZtYRoFD+d4zNdnFQ','','literal 7','OcmYdHN@hq&O#=W4MFLg;','',''].join('\n');

test('a patch the hub cannot read, on either side, is indeterminate with its side named, never pending, and says no line of it',async()=>{
 const current={base:B1,patch:patchOf(base1,refreshed)},bases={[B0]:base0,[B1]:base1};
 const prior=await run({approved:{base:B0,patch:approvedPatch+binaryChange},current,bases});
 // (detail checked on its own: bun's toMatchObject puts an asymmetric matcher in place of the value it matched.)
 expect(prior).toMatchObject({state:'indeterminate',reason:'prior-patch-unapplied'});
 expect(prior.state==='indeterminate'&&prior.detail).toContain('Binary changes other than new regular files are not supported');
 const now=await run({approved:{base:B0,patch:approvedPatch},current:{...current,patch:current.patch+binaryChange},bases});
 expect(now).toMatchObject({state:'indeterminate',reason:'current-patch-unapplied'});
 expect(now.state==='indeterminate'&&now.detail).toContain('revision 3');
 // A line the parser does not take is not quoted.
 const odd=await run({approved:{base:B0,patch:approvedPatch},current:{...current,patch:`${current.patch}diff --git a/x b/x\nSECRET-CURRENT-LINE\n`},bases});
 expect(odd).toMatchObject({state:'indeterminate',reason:'current-patch-unapplied'});
 for(const c of [prior,now,odd]){
  const text=comparisonText(c);
  expect(JSON.stringify(c)+text).not.toMatch(/SECRET-(APPROVED|CURRENT)-LINE|Ocmb=/);
  // Nothing was replayed or compared, and the text does not say it was.
  expect(text).toContain('and could not.');
  expect(text).not.toMatch(/The hub (replayed|applied) revision/);
 }
 const compacted=comparisonText(await run({approved:{base:B0,patch:'',compacted:true},current,bases}));
 expect(compacted).toContain('Indeterminate (prior-patch-compacted)');
 expect(compacted).not.toMatch(/The hub (replayed|applied) revision/);
});

test('bounded by bytes: long multibyte path names keep the record, the text and the delivered note within their budgets, every path counted',async()=>{
 const n=120,name=(i:number)=>`src/${'ж'.repeat(500)}${String(i).padStart(3,'0')}.ts`;
 const files=Object.fromEntries(Array.from({length:n},(_,i)=>[name(i),`export const v=${i}; // SECRET-APPROVED-LINE\n`]));
 const c=await run({approved:{base:B0,patch:patchOf({},files)},current:{base:B0,patch:patchOf({},{...files,[name(7)]:'changed\n'})},bases:{[B0]:{}}});
 expect(c).toMatchObject({state:'compared',counts:{replayed:n-1,'writer-edit':1}});
 if(c.state!=='compared')throw Error('not compared');
 expect(Buffer.byteLength(JSON.stringify(c.paths))).toBeLessThanOrEqual(maxRecordBytes);
 expect(c.paths.length).toBeGreaterThan(0);
 expect(c.paths.length+c.omitted).toBe(n);
 const first=c.paths[0]!;
 expect(first.status).toBe('writer-edit');
 expect(first.path).toBe(name(7));
 expect(Buffer.byteLength(first.path)).toBeGreaterThan(1000);
 // What draft_comparison answers: the record and its text.
 expect(Buffer.byteLength(JSON.stringify({revision:3,state:'recorded',comparison:c,text:comparisonText(c)}))).toBeLessThanOrEqual(maxRecordBytes+maxTextBytes+1024);
 for(const text of [comparisonText(c),noteText(c)]){
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(maxTextBytes);
  const said=Number(/- and (\d+) more paths? omitted/.exec(text)?.[1]??0),listed=text.split('\n').filter(l=>/^- (replayed|writer-edit)/.test(l)).length;
  expect(listed+said).toBe(n);
  expect(text).not.toContain('SECRET-APPROVED-LINE');
 }
 expect(noteText(c).endsWith('draft_comparison returns this comparison as the hub recorded it.')).toBe(true);
 // A summary that fills its own budget still leaves room for the note's last line.
 const short=await run({approved:{base:B0,patch:patchOf({},many(maxListed+50))},current:{base:B0,patch:patchOf({},many(maxListed+50))},bases:{[B0]:{}}});
 expect(Buffer.byteLength(comparisonText(short))).toBeGreaterThan(maxTextBytes-100);
 expect(Buffer.byteLength(noteText(short))).toBeLessThanOrEqual(maxTextBytes);
});
// The exact boundary of the record's bytes: its JSON, brackets and commas included, fills maxRecordBytes, then one byte more.
test('the record fits maxRecordBytes exactly as JSON.stringify writes it, and one byte more omits a path, counted',async()=>{
 const files=many(80),c0=await run({approved:{base:B0,patch:patchOf({},files)},current:{base:B0,patch:patchOf({},files)},bases:{[B0]:{}}});
 if(c0.state!=='compared')throw Error('not compared');
 const left=maxRecordBytes-Buffer.byteLength(JSON.stringify(c0.paths));
 expect(left).toBeGreaterThan(0);
 // The last path listed (in order) made longer by what is left, then by one more: the others keep their place.
 const longer=(by:number)=>{const f={...files},last=Object.keys(files).sort().at(-1)!;f[last.replace(/\.ts$/,`${'x'.repeat(by)}.ts`)]=f[last]!;delete f[last];return f};
 const exact=await run({approved:{base:B0,patch:patchOf({},longer(left))},current:{base:B0,patch:patchOf({},longer(left))},bases:{[B0]:{}}});
 if(exact.state!=='compared')throw Error('not compared');
 expect(Buffer.byteLength(JSON.stringify(exact.paths))).toBe(maxRecordBytes);
 expect([exact.paths.length,exact.omitted]).toEqual([80,0]);
 const over=await run({approved:{base:B0,patch:patchOf({},longer(left+1))},current:{base:B0,patch:patchOf({},longer(left+1))},bases:{[B0]:{}}});
 if(over.state!=='compared')throw Error('not compared');
 expect(Buffer.byteLength(JSON.stringify(over.paths))).toBeLessThanOrEqual(maxRecordBytes);
 expect([over.paths.length,over.omitted,over.counts.replayed]).toEqual([79,1,80]);
 expect(comparisonText(over)).toMatch(/- and \d+ more paths? omitted/);
});

test('a path with a newline, a tab or a quote is one escaped line of the text; the record keeps it as it is',async()=>{
 const odd='docs/two\nlines\t"x".md',files={[odd]:'one\n','src/plain.ts':'two\n'};
 const c=await run({approved:{base:B0,patch:patchOf({},files)},current:{base:B0,patch:patchOf({},{...files,[odd]:'changed\n'})},bases:{[B0]:{}}});
 expect(byPath(c)[odd]).toMatchObject({status:'writer-edit',changes:['content']});
 const text=comparisonText(c);
 expect(text).toContain('- writer-edit: "docs/two\\nlines\\t\\"x\\".md" (replay ');
 expect(text).toContain('- replayed: src/plain.ts (');
 expect(text.split('\n').filter(l=>l.startsWith('lines'))).toEqual([]);
});

// With real git: what it writes for a Unicode name (octal UTF-8 bytes) and for a mode-only change of a name with a space.
const git=(dir:string,...args:string[])=>{
 const r=Bun.spawnSync(['git','-c','core.quotePath=true','-c','user.name=t','-c','user.email=t@t','-C',dir,...args]);
 if(r.exitCode!==0)throw Error(`git ${args.join(' ')}: ${r.stderr.toString()}`);
 return r.stdout;
};
// A tree as the hub reads one, from a commit of a real repository.
const gitTree=(dir:string,sha:string):Tree=>{
 const ls=(path:string)=>{const out=git(dir,'ls-tree','-z',sha,'--',path).toString();if(!out)return null;const [meta]=out.split('\t'),[mode,,blob]=meta!.split(' ');return {mode:mode!,blob:blob!}};
 return {entry:async path=>ls(path),read:async path=>{const e=ls(path);return e?{content:git(dir,'cat-file','blob',e.blob).toString(),mode:e.mode}:null}};
};
async function gitRepo(){
 const {mkdtempSync,writeFileSync,chmodSync,rmSync}=await import('fs'),{join}=await import('path'),{tmpdir}=await import('os');
 const dir=mkdtempSync(join(tmpdir(),'compare-'));
 git(dir,'init','-q','-b','main');
 const commit=(files:Record<string,string>,msg:string,exec:string[]=[])=>{
  for(const [p,t] of Object.entries(files))writeFileSync(join(dir,p),t);
  for(const p of exec)chmodSync(join(dir,p),0o755);
  git(dir,'add','-A');git(dir,'commit','-q','--allow-empty','-m',msg);
  return git(dir,'rev-parse','HEAD').toString().trim();
 };
 return {dir,commit,git:(...a:string[])=>git(dir,...a),done:()=>rmSync(dir,{recursive:true,force:true})};
}
const realRun=(dir:string,o:{approved:{base:string,patch:string},current:{base:string,patch:string}})=>compareRevisions({
 approved:{revision:2,tasks:[11],compacted:false,...o.approved},current:{revision:3,...o.current},
 trees:async sha=>gitTree(dir,sha),descends:async(a,b)=>{try{git(dir,'merge-base','--is-ancestor',a,b);return true}catch{return false}}});

test('real git: an approved Unicode file the new base already has is absorbed, under its own name, not a deletion of a misread one',async()=>{
 const r=await gitRepo();
 try{
  const b0=r.commit({'README.md':'hi\n'},'base');
  const approved=r.commit({'café':'crème\n'},'approved');
  const approvedPatch=r.git('diff','--binary',b0,approved).toString();
  expect(approvedPatch).toContain('"b/caf\\303\\251"');
  r.git('checkout','-q','-b','up',b0);
  const b1=r.commit({'café':'crème\n','other.md':'upstream\n'},'upstream');
  // The refresh onto b1: nothing left to add.
  const c=await realRun(r.dir,{approved:{base:b0,patch:approvedPatch},current:{base:b1,patch:''}});
  expect(c.state).toBe('compared');
  const p=byPath(c);
  expect(Object.keys(p)).toEqual(['café']);
  expect(p['café']).toMatchObject({status:'absorbed',base_moved:true,current:{mode:'100644'}});
  expect(comparisonText(c)).toContain('- absorbed, base_moved: café (');
 }finally{r.done()}
});

test('real git: chmod +x on a name with a space, past the approved revision, is a writer-edit of its mode alone, both modes said',async()=>{
 const r=await gitRepo();
 try{
  const b0=r.commit({'run me':'echo hi\n','a.txt':'one\n'},'base');
  const approved=r.commit({'a.txt':'two\n'},'approved');
  const current=r.commit({},'chmod',['run me']);
  const approvedPatch=r.git('diff','--binary',b0,approved).toString(),currentPatch=r.git('diff','--binary',b0,current).toString();
  expect(currentPatch).toContain('diff --git a/run me b/run me\nold mode 100644\nnew mode 100755\n');
  const c=await realRun(r.dir,{approved:{base:b0,patch:approvedPatch},current:{base:b0,patch:currentPatch}});
  expect(c.state).toBe('compared');
  const p=byPath(c);
  expect(p['run me']).toMatchObject({status:'writer-edit',changes:['mode'],replay:{mode:'100644'},current:{mode:'100755'}});
  expect(p['run me']!.replay!.blob).toBe(p['run me']!.current!.blob);
  expect(p['a.txt']).toMatchObject({status:'replayed'});
  expect(comparisonText(c)).toContain('100644; now ');
 }finally{r.done()}
});

const many=(n:number)=>Object.fromEntries(Array.from({length:n},(_,i)=>[`src/f${String(i).padStart(4,'0')}.ts`,`export const v=${i};\n`]));

// Through the hub (pipeline.ts, publish.ts, coordinator.ts): an approved revision, its base moved with a changelog conflict,
// the round that brought it up to that base, and the review of the refreshed revision.
import {createToken} from './tokens';
import {fakeGitHub,give,startHub,type BusClient,type StartedHub} from './testing';
import {limits} from '../shared/bus';
import {approvedBefore} from './revision-compare';

const repo='octo/project';
const settle=async(h:StartedHub)=>{for(let i=0;i<6;i++){await h.hub.publish.idle();await h.hub.pipeline.idle();await h.hub.pullRounds.idle();await h.hub.prs.idle();await Bun.sleep(10)}};
async function finish(h:StartedHub,c:BusClient,output:string,patch:string,role:string){
 const a=await c.next('task.assign');
 expect(a.role?.name??a.role).toBe(role);
 await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});
 await settle(h);
 return a;
}
const hubLog='# Changelog\n\n## Unreleased\n\n- Older.\n';
const events=(h:StartedHub,type:string)=>h.db.find<{data:string}>('event',{type},{order:'seq',cols:['data']}).map(e=>JSON.parse(e.data));
// What the connected node was sent live (rooms.push over the bus) of the comparison, for a task.
const live=(c:BusClient,task:string|number)=>c.seen('room.message').filter((m:any)=>m.task===String(task)&&String(m.text).startsWith('## Since the approved revision'));

test('the review of a refreshed revision is told what changed since the approved one, privately, without the earlier patch or new access',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n','CHANGELOG.md':hubLog}});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user:{id:42,login:'maintainer'}});
 const h=await startHub({fake:gh,operators:['boss'],catalog:true,rules:true,autopublish:false,prStatus:{delayMs:0}});
 try{
  await h.hub.start();
  const lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray');
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all',drafts:true});
  const b0=gh.refs.get(`${repo} main`)!;
  const v1={'src/a.ts':'export const a=2; // SECRET-APPROVED-LINE\n','CHANGELOG.md':hubLog.replace('- Older.','- Draft.\n- Older.')};
  const rev1=patchOf({'src/a.ts':'export const a=1;\n','CHANGELOG.md':hubLog},v1);
  await give(h,repo,6,'fix');
  await finish(h,c,'Bounded the input.',rev1,'fix');
  const approval=await finish(h,c,'Fine.\nRAN: bun test\nVERDICT: approve','','review');
  // No approved revision before the first: nothing compared.
  expect(events(h,'draft.compared')).toEqual([]);
  // Upstream adds its own note where the draft's goes, and is merged: the hub brings the draft up to it.
  const b1=gh.push(repo,'main',{'CHANGELOG.md':hubLog.replace('- Older.','- Upstream.\n- Older.')});
  if(!gh.items.get(repo)!.some(i=>i.number===50))gh.items.get(repo)!.push({number:50,title:'Other change',labels:[],user:{id:5,login:'erin'},state:'closed',pr:{head:'e'.repeat(40),headRef:'other',merged:true}});
  await h.webhook('pull_request',gh.payload('closed',repo,50));
  await settle(h);
  const resolved={...v1,'CHANGELOG.md':hubLog.replace('- Older.','- Draft.\n- Upstream.\n- Older.')};
  const refresh=await finish(h,c,'Resolved the changelog.',patchOf({'src/a.ts':'export const a=1;\n','CHANGELOG.md':hubLog.replace('- Older.','- Upstream.\n- Older.')},resolved),'fix');
  expect(refresh.ref).toBe(b1);
  const review=await c.next('task.assign');
  expect(review.role?.name??review.role).toBe('review');
  // The draft field is as it was: the revision and its own patch, nothing of revision 1.
  expect(Object.keys(review.draft).sort()).toEqual(['patch','revision']);
  expect(review.draft.revision).toBe(2);
  await settle(h);
  const recorded=events(h,'draft.compared');
  expect(recorded).toHaveLength(1);
  expect(recorded[0]).toMatchObject({draft:expect.any(Number),revision:2,comparison:{state:'compared',same_base:false,
   approved:{revision:1,base:b0,tasks:[Number(approval.task)]},current:{revision:2,base:b1},counts:{'conflict-resolved':1,replayed:1,'writer-edit':0}}});
  // It was dispatched before the comparison was done, and not held for it: told it is to come, then sent it as a note.
  expect(review.instructions).toContain('the hub is still comparing revision 2 with it');
  const said=events(h,'room.message').filter(m=>m.task===Number(review.task)&&String(m.text).startsWith('## Since the approved revision')).map(m=>m.text as string).join('\n');
  expect(said).toContain('- conflict-resolved, base_moved: CHANGELOG.md');
  expect(said).toContain('- replayed: src/a.ts');
  expect(said).toContain(`Revision 1 of this draft was approved (review task ${approval.task}) on base ${b0}`);
  expect(said).toContain(`You review revision 2, on base ${b1}`);
  // Sent live to the node at work, once, as committed: the whole note, within its bytes.
  const pushed=live(c,review.task);
  expect(pushed).toHaveLength(1);
  expect(pushed[0]).toMatchObject({task:String(review.task),attempt:review.attempt,kind:'note',text:said});
  expect(pushed[0].text).toContain('draft_comparison returns this comparison');
  expect(Buffer.byteLength(pushed[0].text)).toBeLessThanOrEqual(maxTextBytes);
  for(const s of [said,JSON.stringify(recorded)])expect(s).not.toContain('SECRET-APPROVED-LINE');
  // Private: no public event, and the lead sees it in draft_status.
  expect(h.db.find<{public:number}>('event',{type:'draft.compared'},{cols:['public']}).map(e=>e.public)).toEqual([0]);
  expect(await h.tool(lead,'draft_status',{repo,number:6})).toMatchObject({revision:2,comparison:{state:'compared',current:{revision:2}},ready:false});
  // The review's token still has no task_patch_read.
  expect((await h.mcp(review.mcp.token,'tools/list')).result.tools.map((t:any)=>t.name)).not.toContain('task_patch_read');
  await c.request('task.done',{task:review.task,attempt:review.attempt,output:'Fine.\nRAN: bun test\nVERDICT: approve',patch:''});
  await settle(h);
  // A review assigned once it is recorded has it in its instructions, after every section the hub must send.
  await h.tool(lead,'item_give',{repo,number:6,role:'verify',why:'A second look at revision 2.',instructions:'Check the bound on empty input.'});
  const verify=await c.next('task.assign');
  expect(verify.draft).toEqual({revision:2,patch:review.draft.patch});
  const text=verify.instructions as string;
  expect(text.indexOf('Check the bound on empty input.')).toBeGreaterThanOrEqual(0);
  expect(text.indexOf('## Since the approved revision')).toBeGreaterThan(text.indexOf('Check the bound on empty input.'));
  expect(text).toContain('- conflict-resolved, base_moved: CHANGELOG.md');
  expect(text).not.toContain('SECRET-APPROVED-LINE');
  expect(text.endsWith('review revision 2 as a whole.')).toBe(true);
  await c.request('task.done',{task:verify.task,attempt:verify.attempt,output:'Fine.\nRAN: bun test\nVERDICT: approve',patch:''});
  await settle(h);
  const notes=(task:string|number)=>events(h,'room.message').filter(m=>m.comparison_of===2&&String(m.text).startsWith('## Since the approved revision')&&(m.task===undefined||m.task===Number(task)));
  const read=async(token:string)=>JSON.parse((await h.mcp(token,'tools/call',{name:'draft_comparison',arguments:{}})).result.content[0].text);
  // The review given it whole in its instructions gets no note of it, and can read the record with its own token.
  expect(notes(verify.task)).toEqual([]);
  // A brief that leaves room for less than the whole comparison: the brief whole, then where the comparison is.
  const mid='Look at it. '.repeat(Math.floor((limits.instructions-700)/12)).trim();
  await h.tool(lead,'item_give',{repo,number:6,role:'design',why:'A design look at revision 2.',instructions:mid});
  const pointed=await c.next('task.assign');
  expect(pointed.instructions).toContain(mid);
  expect(pointed.instructions).toContain('## Since the approved revision');
  expect(pointed.instructions).toContain('(1 conflict-resolved, 0 writer-edit, 0 absorbed, 1 replayed paths)');
  expect(pointed.instructions).toContain('draft_comparison returns this comparison');
  expect(pointed.instructions).not.toContain('- conflict-resolved, base_moved: CHANGELOG.md');
  expect(Buffer.byteLength(pointed.instructions)).toBeLessThanOrEqual(limits.instructions);
  // The whole comparison is in its journal, as a private note in its thread.
  const inJournal=(a:any)=>a.journal.filter((e:any)=>e.type==='room.message'&&e.comparison_of===2);
  expect(inJournal(pointed)).toHaveLength(1);
  expect(inJournal(pointed)[0].text).toContain('- conflict-resolved, base_moved: CHANGELOG.md');
  expect(notes(pointed.task)).toHaveLength(1);
  await c.request('task.done',{task:pointed.task,attempt:pointed.attempt,output:'Fine.\nRAN: bun test\nVERDICT: approve',patch:''});
  await settle(h);
  // No room left past the brief, not even for where it is: the brief whole, and the comparison in the thread all the same.
  const brief='Check this. '.repeat(Math.floor((limits.instructions-300)/12)).trim();
  // Given again by an operator: a second design task at the same revision.
  await h.tool(createToken(h.db,'ops',Date.now(),'operator'),'item_give',{repo,number:6,role:'design',why:'Another design look at revision 2.',instructions:brief});
  const design=await c.next('task.assign');
  expect(design.draft).toEqual({revision:2,patch:review.draft.patch});
  expect(design.instructions).toContain(brief);
  expect(design.instructions).not.toContain('Since the approved revision');
  expect(Buffer.byteLength(design.instructions)).toBeLessThanOrEqual(limits.instructions);
  expect(inJournal(design)).toHaveLength(1);
  const noted=inJournal(design)[0].text as string;
  expect(noted).toContain(`Revision 1 of this draft was approved (review task ${approval.task}) on base ${b0}`);
  expect(noted).toContain(`You review revision 2, on base ${b1}`);
  expect(noted).toContain('- conflict-resolved, base_moved: CHANGELOG.md');
  expect(noted).toContain('- replayed: src/a.ts');
  expect(noted).toContain('draft_comparison returns this comparison');
  expect(noted).not.toContain('SECRET-APPROVED-LINE');
  // Private: no public room message carries it.
  expect(h.db.find<{public:number,data:string}>('event',{type:'room.message'},{cols:['public','data']}).filter(e=>JSON.parse(e.data).comparison_of!==undefined).map(e=>e.public)).toEqual([0,0,0]);
  // Retrieved with the review's own token, no lead's: the record exactly as draft_status has it, and still no task_patch_read.
  const status=await h.tool(lead,'draft_status',{repo,number:6});
  const got=await read(design.mcp.token);
  expect(got).toMatchObject({revision:2,state:'recorded'});
  expect(got.comparison).toEqual(status.comparison);
  expect(got.comparison).toEqual(recorded[0].comparison);
  expect(got.text).toContain('- conflict-resolved, base_moved: CHANGELOG.md');
  expect(JSON.stringify(got)).not.toContain('SECRET-APPROVED-LINE');
  expect((await h.mcp(design.mcp.token,'tools/list')).result.tools.map((t:any)=>t.name)).not.toContain('task_patch_read');
  // A retry: the next attempt has the note in its journal once, and no second note is sent.
  await c.request('task.yield',{task:design.task,attempt:design.attempt,reason:'quota'});
  const again=await c.next('task.assign');
  expect(again).toMatchObject({task:design.task,attempt:design.attempt+1});
  expect(again.instructions).toContain(brief);
  expect(inJournal(again)).toHaveLength(1);
  expect(notes(design.task)).toHaveLength(1);
  // A restart's sweep finds it recorded: nothing is compared or sent again.
  h.hub.pipeline.sweep();
  await settle(h);
  expect(events(h,'draft.compared')).toHaveLength(1);
  expect(notes(design.task)).toHaveLength(1);
 }finally{await h.stop()}
},30000);

// An approved revision 1, then a refresh onto a base with a changelog conflict while the hub cannot compare (it stopped):
// the refreshed revision's review at work, told the comparison is to come. compared() puts the hub's own back.
async function pendingRefresh(h:StartedHub,c:BusClient,gh:ReturnType<typeof fakeGitHub>){
  const v1={'src/a.ts':'export const a=2; // SECRET-APPROVED-LINE\n','CHANGELOG.md':hubLog.replace('- Older.','- Draft.\n- Older.')};
  await give(h,repo,6,'fix');
  const writer=await finish(h,c,'Bounded the input.',patchOf({'src/a.ts':'export const a=1;\n','CHANGELOG.md':hubLog},v1),'fix');
  // The review of the first revision: no earlier revision was approved, nothing to compare.
  const first=await c.next('task.assign');
  expect(first.instructions??'').not.toContain('Since the approved revision');
  expect(JSON.parse((await h.mcp(first.mcp.token,'tools/call',{name:'draft_comparison',arguments:{}})).result.content[0].text)).toEqual({revision:1,state:'none'});
  await c.request('task.done',{task:first.task,attempt:first.attempt,output:'Fine.\nRAN: bun test\nVERDICT: approve',patch:''});
  await settle(h);
  // The hub stops while it compares: nothing is recorded.
  const real=h.hub.publish.compared;
  h.hub.publish.compared=async()=>{throw Error('the hub stopped')};
  const b1=gh.push(repo,'main',{'CHANGELOG.md':hubLog.replace('- Older.','- Upstream.\n- Older.')});
  gh.items.get(repo)!.push({number:50,title:'Other change',labels:[],user:{id:5,login:'erin'},state:'closed',pr:{head:'e'.repeat(40),headRef:'other',merged:true}});
  await h.webhook('pull_request',gh.payload('closed',repo,50));
  await settle(h);
  const resolved={...v1,'CHANGELOG.md':hubLog.replace('- Older.','- Draft.\n- Upstream.\n- Older.')};
  await finish(h,c,'Resolved the changelog.',patchOf({'src/a.ts':'export const a=1;\n','CHANGELOG.md':hubLog.replace('- Older.','- Upstream.\n- Older.')},resolved),'fix');
  const review=await c.next('task.assign');
  expect(review.role?.name??review.role).toBe('review');
  expect(review.draft).toEqual({revision:2,patch:expect.any(String)});
  expect(events(h,'draft.compared')).toEqual([]);
  expect(review.instructions).toContain('the hub is still comparing revision 2 with it');
  const read=async(token:string)=>JSON.parse((await h.mcp(token,'tools/call',{name:'draft_comparison',arguments:{}})).result.content[0].text);
  expect(await read(review.mcp.token)).toEqual({revision:2,state:'pending',approved:1});
  return {writer,first,review,b1,read,compared:()=>{h.hub.publish.compared=real}};
}
const refreshHub=async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n','CHANGELOG.md':hubLog}});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user:{id:42,login:'maintainer'}});
 const h=await startHub({fake:gh,operators:['boss'],catalog:true,rules:true,autopublish:false,prStatus:{delayMs:0}});
 await h.hub.start();
 const c=await h.connect(h.pairNode({login:'alice',id:7}));
 await c.request('ready',{agents:1,projects:'all',drafts:true,context:true});
 return {h,c,gh};
};

test('on a node that renders related work: a comparison the hub stopped before is made by the sweep, sent late once, and found with a full brief',async()=>{
 const {h,c,gh}=await refreshHub();
 try{
  const op=createToken(h.db,'ops',Date.now(),'operator');
  const {writer,review,b1,read,compared}=await pendingRefresh(h,c,gh);
  // At start again: the sweep makes it, records it once and sends it to the review at work, once.
  compared();
  h.hub.pipeline.sweep();
  await settle(h);
  h.hub.pipeline.sweep();
  await settle(h);
  expect(events(h,'draft.compared')).toHaveLength(1);
  expect(events(h,'draft.compared')[0]).toMatchObject({revision:2,comparison:{state:'compared',current:{revision:2,base:b1},counts:{'conflict-resolved':1,replayed:1}}});
  const late=events(h,'room.message').filter(m=>m.comparison_of===2);
  expect(late).toHaveLength(1);
  // The node at work got it live, once, whatever the second sweep did.
  expect(live(c,review.task)).toEqual([expect.objectContaining({task:String(review.task),attempt:review.attempt,text:late[0].text})]);
  expect(late[0]).toMatchObject({task:Number(review.task)});
  expect(late[0].text).toContain('- conflict-resolved, base_moved: CHANGELOG.md');
  expect(late[0].text).not.toContain('SECRET-APPROVED-LINE');
  expect(await read(review.mcp.token)).toMatchObject({revision:2,state:'recorded',comparison:{state:'compared'}});
  await c.request('task.done',{task:review.task,attempt:review.attempt,output:'Fine.\nRAN: bun test\nVERDICT: approve',patch:''});
  await settle(h);
  // A full brief with related work: the related work as fields, the brief whole, the comparison in the thread and by the tool.
  const brief='Check this. '.repeat(Math.floor((limits.instructions-300)/12)).trim();
  await h.tool(op,'item_give',{repo,number:6,role:'verify',why:'A second look at revision 2.',instructions:brief,context:[{task:String(writer.task),note:'The first revision'}]});
  const verify=await c.next('task.assign');
  expect(verify.context?.length).toBe(1);
  expect(verify.instructions).toContain(brief);
  expect(verify.instructions).not.toContain('Since the approved revision');
  const noted=verify.journal.filter((e:any)=>e.type==='room.message'&&e.comparison_of===2);
  expect(noted).toHaveLength(1);
  expect(noted[0].text).toContain('- replayed: src/a.ts');
  expect(noted[0].text).toContain('draft_comparison returns this comparison');
  expect(await read(verify.mcp.token)).toMatchObject({revision:2,state:'recorded'});
  expect(events(h,'room.message').filter(m=>m.comparison_of===2)).toHaveLength(2);
  expect(h.db.find<{public:number,data:string}>('event',{type:'room.message'},{cols:['public','data']}).filter(e=>JSON.parse(e.data).comparison_of!==undefined).every(e=>e.public===0)).toBe(true);
 }finally{await h.stop()}
},30000);

test('a review that checks credit sources only is given no comparison, and its approval is no baseline',async()=>{
 const {h,c,gh}=await refreshHub();
 try{
  const {first,review,compared}=await pendingRefresh(h,c,gh);
  const draft=Number(h.db.get<{draft:number}>('task',{id:Number(review.task)},{cols:['draft']})!.draft);
  expect(approvedBefore(h.db,draft,2)).toEqual({revision:1,tasks:[Number(first.task)]});
  // Had the approval of revision 1 checked credit sources alone, no revision would count as approved.
  h.db.update('task',{id:Number(first.task)},{credit_selection:1});
  expect(approvedBefore(h.db,draft,2)).toBeNull();
  h.db.update('task',{id:Number(first.task)},{credit_selection:null});
  // The review at work checks credit sources only: the comparison, made late, is recorded and not sent to it, nor read by it.
  h.db.update('task',{id:Number(review.task)},{credit_selection:1});
  const refused=await h.mcp(review.mcp.token,'tools/call',{name:'draft_comparison',arguments:{}});
  expect(JSON.stringify(refused)).toContain('checks credit sources only');
  compared();
  h.hub.pipeline.sweep();
  await settle(h);
  expect(events(h,'draft.compared')).toHaveLength(1);
  expect(events(h,'room.message').filter(m=>m.comparison_of===2)).toEqual([]);
  expect(live(c,review.task)).toEqual([]);
 }finally{await h.stop()}
},30000);

test('an approval of revision 1 that finishes after revision 2 was made: the comparison is made then, without a restart, noted once, never left pending',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n','CHANGELOG.md':hubLog}});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user:{id:42,login:'maintainer'}});
 const h=await startHub({fake:gh,operators:['boss'],catalog:true,rules:true,autopublish:false,prStatus:{delayMs:0}});
 try{
  await h.hub.start();
  const lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray');
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:3,projects:'all',drafts:true});
  const was={'src/a.ts':'export const a=1;\n','CHANGELOG.md':hubLog};
  const v1={'src/a.ts':'export const a=2;\n','CHANGELOG.md':hubLog.replace('- Older.','- Draft.\n- Older.')};
  await give(h,repo,6,'fix');
  await finish(h,c,'Bounded the input.',patchOf(was,v1),'fix');
  // The review of revision 1 asks for changes; a verify of revision 1 is given and still at work when revision 2 is written.
  const first=await c.next('task.assign');
  await c.request('task.done',{task:first.task,attempt:first.attempt,output:'Also b.\nVERDICT: changes',patch:''});
  await settle(h);
  await h.tool(lead,'item_give',{repo,number:6,role:'verify',why:'Verify revision 1.',instructions:'Check revision 1.'});
  await settle(h);
  const given=[await c.next('task.assign'),await c.next('task.assign')],role=(a:any)=>a.role?.name??a.role;
  const verify=given.find(a=>role(a)==='verify')!,writer=given.find(a=>role(a)==='fix')!;
  expect(verify.draft.revision).toBe(1);
  await c.request('task.done',{task:writer.task,attempt:writer.attempt,output:'Did b.',patch:patchOf(was,{...v1,'src/b.ts':'export const b=1;\n'})});
  await settle(h);
  const review=await c.next('task.assign');
  expect([role(review),review.draft.revision]).toEqual(['review',2]);
  const read=async(token:string)=>JSON.parse((await h.mcp(token,'tools/call',{name:'draft_comparison',arguments:{}})).result.content[0].text);
  // No revision was approved yet: nothing owed, nothing promised.
  expect(events(h,'draft.compared')).toEqual([]);
  expect(await read(review.mcp.token)).toEqual({revision:2,state:'none'});
  // The verify of revision 1 approves now, after revision 2 exists: revision 2's comparison is owed, and made at once.
  await c.request('task.done',{task:verify.task,attempt:verify.attempt,output:'Fine.\nRAN: bun test\nVERDICT: approve',patch:''});
  await settle(h);
  const recorded=events(h,'draft.compared');
  expect(recorded).toHaveLength(1);
  expect(recorded[0]).toMatchObject({revision:2,comparison:{state:'compared',same_base:true,approved:{revision:1,tasks:[Number(verify.task)]},current:{revision:2},
   counts:{'writer-edit':1,replayed:2}}});
  expect(await read(review.mcp.token)).toMatchObject({revision:2,state:'recorded',comparison:{approved:{revision:1}}});
  // One note in the review's thread, sent live once to the node at work.
  const notes=()=>events(h,'room.message').filter(m=>m.comparison_of===2);
  expect(notes()).toHaveLength(1);
  expect(notes()[0]).toMatchObject({task:Number(review.task)});
  expect(notes()[0].text).toContain('- writer-edit: src/b.ts (replay none; now ');
  expect(live(c,review.task)).toHaveLength(1);
  // A sweep at start finds it recorded: nothing more.
  h.hub.pipeline.sweep();
  await settle(h);
  expect(events(h,'draft.compared')).toHaveLength(1);
  expect(notes()).toHaveLength(1);
 }finally{await h.stop()}
},30000);

// #377's criterion references are optional (coordinator.ts): they never take the comparison's room, and the receipt of
// references (task.acceptance) is there exactly when the node was sent them, also when the frame would not hold them.
import {frameBytes} from './coordinator';
import {buildPrompt} from '../node/agent-run';
test('criterion references leave the comparison its room first: exact fit, one byte over, and a frame too large for them',async()=>{
 const {h,c,gh}=await refreshHub();
 try{
  const op=createToken(h.db,'ops',Date.now(),'operator');
  const {review,compared}=await pendingRefresh(h,c,gh);
  compared();
  h.hub.pipeline.sweep();
  await settle(h);
  await c.request('task.done',{task:review.task,attempt:review.attempt,output:'Fine.\nRAN: bun test\nVERDICT: approve',patch:''});
  await settle(h);
  const said=comparisonText(events(h,'draft.compared')[0].comparison);
  h.db.insert('task',{repo,number:6,role:'triage',state:'done',title:'Triage',created_at:1,ended_at:2,attempts:1,kind:'issue',ref:'main',output:'Cause.\nACCEPT: empty input is refused\nACCEPT: the bound is said'});
  const receipts=(task:string)=>h.db.find<{subject:string,data:string}>('event',{type:'task.acceptance'},{order:'seq',cols:['subject','data']}).filter(e=>e.subject===task).map(e=>JSON.parse(e.data).attempt);
  const verify=async(brief:string)=>{
   await h.tool(op,'item_give',{repo,number:6,role:'verify',why:'Another look at revision 2.',instructions:brief});
   return c.next('task.assign');
  };
  const done=async(a:any)=>{await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Fine.\nRAN: bun test\nVERDICT: approve',patch:''});await settle(h)};
  // A short brief: the references and the comparison whole in the instructions, and a receipt.
  const small=await verify('x');
  const text=small.instructions as string;
  expect(text).toContain('Criterion references in bullet order');
  expect(text.endsWith(said)).toBe(true);
  expect(receipts(small.task)).toEqual([1]);
  // The key's bytes: from the end of the criteria to the comparison.
  const key=text.slice(text.indexOf('says which hold.')+'says which hold.'.length,text.indexOf('\n\n## Since the approved revision'));
  expect(key).toContain('Criterion references');
  const room=limits.instructions-Buffer.byteLength(text)+1;
  // A brief that fills the instructions to the byte with the references, then one byte more: the references go to the
  // prompt, never the comparison out of the instructions.
  await done(small);
  const fit=await verify('x'.repeat(room));
  expect(Buffer.byteLength(fit.instructions)).toBe(limits.instructions);
  expect(fit.instructions).toContain(key);
  expect(fit.instructions.endsWith(said)).toBe(true);
  expect(receipts(fit.task)).toEqual([1]);
  await done(fit);
  const over=await verify('x'.repeat(room+1));
  expect(Buffer.byteLength(over.instructions)).toBeLessThanOrEqual(limits.instructions);
  expect(over.instructions).not.toContain('Criterion references');
  expect(over.instructions).toContain('x'.repeat(room+1));
  expect(over.instructions.endsWith(said)).toBe(true);
  expect(over.role.prompt).toContain('Criterion references in bullet order');
  expect(buildPrompt(over).split('Criterion references in bullet order').length-1).toBe(1);
  expect(receipts(over.task)).toEqual([1]);
  // A frame that holds the assignment without the references and not with them: sent without, no receipt, the
  // comparison whole all the same; one byte less, with them and a receipt.
  const id=Number(over.task);
  const pad=(n:number)=>'"'.repeat(Math.floor(n/2))+'x'.repeat(n%2);
  for(const [slack,refs] of [[1,false],[0,true]] as const){
   const at=over.attempt+(refs?2:1);
   const candidate=frameBytes({...over,attempt:at,journal:h.hub.coord.context(id),patch:''});
   const patch=pad(limits.frame-1024-candidate+slack);
   h.db.update('task',{id},{patch});
   await c.request('task.yield',{task:over.task,attempt:at-1,reason:'quota'});
   const a=await c.next('task.assign');
   expect(a).toMatchObject({task:over.task,attempt:at});
   expect(a.patch===patch).toBe(true);
   expect(frameBytes(a)).toBeLessThanOrEqual(limits.frame-1024);
   expect(a.instructions.endsWith(said)).toBe(true);
   expect(buildPrompt(a).includes('Criterion references in bullet order')).toBe(refs);
   expect(receipts(over.task).includes(at)).toBe(refs);
  }
 }finally{await h.stop()}
},60000);
