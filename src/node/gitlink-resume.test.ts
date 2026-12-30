import {afterAll,expect,test} from 'bun:test';
import {chmodSync,existsSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {gitlinkChanges,runAgent,type RunOptions} from './agent-run';
import {assignment,fakeClaude,fixtureDir} from './fixtures';
import {parsePatch} from '../hub/patch';

// #230: a gitlink change (a submodule's commit) the delivered patch carries lives only in the index: the submodule is
// not checked out. Resuming from it keeps it, or the attempt fails before its agent starts, and nothing it does before
// its workspace is ready replaces the checkpoint the hub has.

const root=fixtureDir('kinetic-gitlink-');
afterAll(()=>rmSync(root,{recursive:true,force:true}));
const claude=fakeClaude(root),ident='-c user.name=t -c user.email=t@t',file='-c protocol.file.allow=always';
const sh=(cmd:string,cwd:string)=>{const r=Bun.spawnSync(['sh','-ec',cmd],{cwd});if(r.exitCode)throw Error(r.stderr.toString());return r.stdout.toString()};
const until=async(f:()=>unknown,ms=20_000)=>{const end=Date.now()+ms;while(!f()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(20)}};
// What fake claude adds to README.md in every run, taken back: the agent leaves the workspace as it found it.
const nothing=`sed '$d' README.md > .git/back; cat .git/back > README.md; rm .git/back`;

// A GitHub stand-in at <base>/octo/demo: README.md, f, an executable script.sh, pin.txt reading "Subproject commit
// C1", and the submodule lib at C1 of <base>/lib (commits C1, C2, C3). On the branch moved: lib at C3, README.md changed.
function fixture(name:string,setup=''){
 const base=join(root,name),repo=join(base,'octo','demo'),lib=join(base,'lib');
 mkdirSync(repo,{recursive:true});mkdirSync(lib);
 sh(`git init -q -b main; for m in 1 2 3; do git ${ident} commit -q --allow-empty -m $m; done`,lib);
 const c=sh('git rev-list --reverse HEAD',lib).trim().split('\n');
 sh(`git init -q -b main; echo '# demo' > README.md; echo f > f; printf '#!/bin/sh\\n' > script.sh; echo 'Subproject commit ${c[0]}' > pin.txt;
  git ${file} submodule add -q '${lib}' lib; ${setup} git add .; git update-index --cacheinfo 160000,${c[0]},lib; git ${ident} commit -qm init;
  git checkout -qb moved; echo '# moved' > README.md; git add .; git update-index --cacheinfo 160000,${c[2]},lib; git ${ident} commit -qm moved; git checkout -q main`,repo);
 return {base,lib,c:c as [string,string,string]};
}
// A patch as the node captures one: script run in a clone of ref.
function patchOf(base:string,script:string,ref='main'){
 const dir=mkdtempSync(join(root,'patch-'));
 sh(`git clone -q '${join(base,'octo','demo')}' .; git checkout -q ${ref}; ${script}; git add -A;
  git -c core.quotePath=true diff --cached --binary --no-color --no-ext-diff --no-renames --ignore-submodules=none --submodule=short --src-prefix=a/ --dst-prefix=b/ HEAD > ../${dir.split('/').at(-1)}.patch`,dir);
 return readFileSync(`${dir}.patch`,'utf8');
}
// The part of a patch that moves lib from one commit to another (git abbreviates a gitlink's index line).
const bump=(from:string,to:string)=>new RegExp(`diff --git a/lib b/lib\nindex ${from.slice(0,7)}\\w*\\.\\.${to.slice(0,7)}\\w* 160000\n--- a/lib\n\\+\\+\\+ b/lib\n@@ -1 \\+1 @@\n-Subproject commit ${from}\n\\+Subproject commit ${to}\n`);
// A git that runs a script of its own in place of the one call matching pattern (a case pattern); everything else is the real git.
function gitWith(name:string,pattern:string,script:string){
 const dir=join(root,`git-${name}`);mkdirSync(dir,{recursive:true});
 writeFileSync(join(dir,'git'),`#!/bin/sh\ncase "$*" in\n ${pattern}) ${script} ;;\nesac\nexec ${JSON.stringify(Bun.which('git')!)} "$@"\n`);chmodSync(join(dir,'git'),0o755);
 return {PATH:`${dir}:${process.env.PATH}`};
}
// A real run of a scripted worker: each step a shell script in its workspace; step i>0 waits for go(i). The prompt it got, and whether it started, from its log.
function worker(steps:string[],o:{hold?:boolean,a?:Parameters<typeof assignment>[0],env?:Record<string,string>}&Partial<RunOptions>={}){
 const go=mkdtempSync(join(root,'go-')),log=mkdtempSync(join(root,'log-')),{hold,a,env,...rest}=o,sent:{method:string,params:any}[]=[];
 const run=runAgent(assignment(a),{work:join(root,'work'),bin:claude,state:join(root,'state'),keep:true,
  env:{TMPDIR:root,FAKE_MODE:'steps',FAKE_GO:go,FAKE_LOG:log,FAKE_STEPS:JSON.stringify(steps.map(s=>({['$ '+s]:''}))),...hold?{FAKE_HOLD:'1'}:{},...env},send:(method,params)=>{sent.push({method,params})},...rest});
 const of=(m:string)=>sent.filter(s=>s.method===m).map(s=>s.params);
 const calls=()=>readdirSync(log).filter(f=>f.startsWith('call-')).map(f=>JSON.parse(readFileSync(join(log,f),'utf8')));
 return {run,sent,of,calls,go:(i:number)=>writeFileSync(join(go,String(i)),''),
  notes:()=>of('task.journal').flatMap(j=>j.entries).filter((e:any)=>e.type==='kinetic.note').map((e:any)=>e.text as string)};
}
// What the agent found staged in its workspace, written by its step.
const staged='git diff --cached --name-only --ignore-submodules=none > .kinetic/staged';
const stagedIn=(dir:string)=>readFileSync(join(dir,'.kinetic','staged'),'utf8');
const held=(w:ReturnType<typeof worker>)=>w.notes().filter(n=>n.includes('only in the index'));

for(const [label,next] of [['edits another file','echo other > other.txt'],['edits nothing',nothing]] as const)test(`a submodule bump survives a real checkpoint, a yield and two resumes when the next agent ${label}`,async()=>{
 const {base,c}=fixture(`bump-${label.length}`);
 // The first agent checks the submodule out and moves it; the capture stages the bump.
 const w1=worker([`git ${file} submodule update -q --init; git -C lib checkout -q ${c[1]}`],{gitBase:base,hold:true});
 await until(()=>w1.of('task.checkpoint').some(x=>x.patch.includes('160000')));
 w1.run.stop('paused');
 expect(await w1.run.end).toMatchObject({outcome:'yielded'});
 const cp=w1.of('task.checkpoint').at(-1);
 expect(cp.patch).toMatch(bump(c[0],c[1]));
 // The next agent: nothing is fetched or checked out, the bump is staged, the journal and the prompt say so.
 const w2=worker([`test -d lib; test -z "$(ls -A lib)"; test ! -e .git/modules; ${staged}; ${next}`],{gitBase:base,a:{attempt:2,patch:cp.patch,journal:w1.of('task.journal').flatMap(j=>j.entries)}});
 expect(await w2.run.end).toMatchObject({outcome:'done'});
 expect(stagedIn(w2.run.dir)).toBe('lib\n');
 const [done]=w2.of('task.done');
 expect(done.patch).toMatch(bump(c[0],c[1]));
 if(next===nothing)expect(done.patch).toBe(cp.patch);else expect(done.patch).toContain('diff --git a/other.txt b/other.txt\nnew file mode 100644\n');
 expect(()=>parsePatch(done.patch)).toThrow('Unsupported gitlink (mode 160000): lib');
 expect(held(w2)).toHaveLength(1);
 expect(held(w2)[0]).toContain(`"lib" from ${c[0]} to ${c[1]}`);
 expect(w2.calls()[0].prompt).toContain(`"lib" from ${c[0]} to ${c[1]}`);
 expect(w2.calls()[0].prompt).toContain('held only in the index');
 // A third attempt, from the second's result.
 const w3=worker([`${staged}; ${nothing}`],{gitBase:base,a:{attempt:3,patch:done.patch}});
 expect(await w3.run.end).toMatchObject({outcome:'done'});
 expect(stagedIn(w3.run.dir)).toBe('lib\n');
 expect(w3.of('task.done')[0].patch).toBe(done.patch);
},60_000);

test('a new submodule and a file replaced by a submodule keep .gitmodules and their gitlinks: resumed, continued as a draft and in a third attempt',async()=>{
 const {base,lib,c}=fixture('added');
 const w1=worker([`git ${file} submodule add -q '${lib}' added; git rm -q f; git ${file} submodule add -q '${lib}' f`],{gitBase:base});
 expect(await w1.run.end).toMatchObject({outcome:'done'});
 const has=(patch:string)=>{
  for(const x of ['+[submodule "added"]\n','+\tpath = added\n','+[submodule "f"]\n','+\tpath = f\n','diff --git a/f b/f\ndeleted file mode 100644\n'])expect(patch).toContain(x);
  for(const p of ['added','f'])expect(patch).toMatch(new RegExp(`diff --git a/${p} b/${p}\nnew file mode 160000\nindex 0+\\.\\.${c[2].slice(0,7)}\\w*\n--- /dev/null\n\\+\\+\\+ b/${p}\n@@ -0,0 \\+1 @@\n\\+Subproject commit ${c[2]}\n`));
 };
 const p1=w1.of('task.done')[0].patch;has(p1);
 // Resumed after a yield, continued by a writer as a draft revision, then a third attempt from that.
 const w2=worker([`test -d f; test -z "$(ls -A f)"; test -z "$(ls -A added)"; ${staged}; echo two > two.txt`],{gitBase:base,a:{attempt:2,patch:p1,journal:[{type:'text',text:'earlier'}]}});
 expect(await w2.run.end).toMatchObject({outcome:'done'});
 const w3=worker([`${staged}; ${nothing}`],{gitBase:base,a:{attempt:1,draft:{revision:1},patch:w2.of('task.done')[0].patch}});
 expect(await w3.run.end).toMatchObject({outcome:'done'});
 const w4=worker([`${staged}; ${nothing}`],{gitBase:base,a:{attempt:2,draft:{revision:1},patch:w3.of('task.done')[0].patch,journal:[{type:'text',text:'earlier'}]}});
 expect(await w4.run.end).toMatchObject({outcome:'done'});
 for(const w of [w2,w3,w4]){
  expect(stagedIn(w.run.dir)).toBe('added\nf\n');
  const {patch}=w.of('task.done')[0];has(patch);
  expect(w.of('task.checkpoint').every(x=>x.omitted===undefined)).toBe(true);
  expect(held(w)[0]).toContain(`"added" from none to ${c[2]}`);expect(held(w)[0]).toContain(`"f" from none to ${c[2]}`);
  expect(w.calls()[0].prompt).toContain('held only in the index');
 }
 expect(w2.of('task.done')[0].patch).toContain('+two\n');
 expect(w4.of('task.done')[0].patch).toBe(w3.of('task.done')[0].patch);
 expect(w3.of('task.done')[0].patch).toBe(w2.of('task.done')[0].patch);
},90_000);

test('a new submodule whose path has a space and non-ASCII characters keeps its gitlink on resume',async()=>{
 const {base,lib,c}=fixture('quoted');
 const p='déps/my lib',patch=patchOf(base,`git config -f .gitmodules 'submodule.${p}.path' '${p}'; git config -f .gitmodules 'submodule.${p}.url' '${lib}'; mkdir -p '${p}'; git update-index --add --cacheinfo '160000,${c[1]},${p}'`);
 expect(patch).toContain('+++ "b/d\\303\\251ps/my lib"\t\n');
 const w=worker([`${staged}; ${nothing}`],{gitBase:base,a:{attempt:2,patch}});
 expect(await w.run.end).toMatchObject({outcome:'done'});
 expect(stagedIn(w.run.dir)).toBe('"d\\303\\251ps/my lib"\n');
 expect(w.of('task.done')[0].patch).toBe(patch);
 expect(held(w)[0]).toContain(`"d\\303\\251ps/my lib" from none to ${c[1]}`);
},60_000);

// A submodule's removal is in the index alone too: git reset puts its gitlink back, and git takes a directory of files in
// its place for a submodule that is not checked out, so neither the removal nor the files would be in a later capture.
const removals:[string,string,string,string[]][]=[
 ['a directory of ordinary files',"git rm -q lib; mkdir -p lib/sub; echo a > lib/a; printf '#!/bin/sh\\n' > lib/sub/run; chmod +x lib/sub/run; ln -s a lib/link; printf 'a\\0b' > 'lib/ü x.bin'",'lib\n',
  ['diff --git a/lib/a b/lib/a\nnew file mode 100644\n','diff --git a/lib/sub/run b/lib/sub/run\nnew file mode 100755\n','diff --git a/lib/link b/lib/link\nnew file mode 120000\n','diff --git "a/lib/\\303\\274 x.bin" "b/lib/\\303\\274 x.bin"\nnew file mode 100644\n']],
 ['a file','git rm -q lib; echo file > lib','lib\n',['diff --git a/lib b/lib\nnew file mode 100644\n']],
 ['nothing','git rm -q lib','lib\n',[]],
 ['the same submodule at a path inside it','git rm -q lib; git '+file+' submodule add -q --name inner "$URL" lib/inner; echo a > lib/a','lib\nlib/inner\n',
  ['diff --git a/lib/inner b/lib/inner\nnew file mode 160000\n','diff --git a/lib/a b/lib/a\nnew file mode 100644\n']],
];
for(const [i,[by,script,index,parts]] of removals.entries())for(const ignore of [false,true])test(`a submodule replaced by ${by}${ignore?', with ignore = all in .gitmodules':''}: a checkpoint, a resume and a draft continued unmodified keep the removal and every file`,async()=>{
 const name=`removed-${i}-${ignore}`,url=join(root,name,'lib');
 // kept: a submodule nobody changes, not checked out in any attempt.
 const {base,c}=fixture(name,`git ${file} submodule add -q '${url}' kept; ${ignore?'for s in lib kept; do git config -f .gitmodules submodule.$s.ignore all; done;':''}`);
 const w1=worker([`URL='${url}'; ${script}`],{gitBase:base,hold:true});
 await until(()=>w1.of('task.checkpoint').some(x=>x.patch.includes('160000')));
 w1.run.stop('paused');
 expect(await w1.run.end).toMatchObject({outcome:'yielded'});
 const {patch}=w1.of('task.checkpoint').at(-1);
 expect(patch).toMatch(new RegExp(`diff --git a/lib b/lib\ndeleted file mode 160000\nindex ${c[0].slice(0,7)}\\w*\\.\\.0+\n--- a/lib\n\\+\\+\\+ /dev/null\n@@ -1 \\+0,0 @@\n-Subproject commit ${c[0]}\n`));
 for(const x of ['-[submodule "lib"]\n',...parts])expect(patch).toContain(x);
 expect(patch).not.toContain('b/kept');
 for(const a of [{attempt:2},{attempt:1,draft:{revision:1}}]){
  const w=worker([`test -z "$(ls -A kept)"; test ! -e .git/modules; ${staged}; ${nothing}`],{gitBase:base,a:{...a,patch}});
  expect(await w.run.end).toMatchObject({outcome:'done'});
  const [done]=w.of('task.done');
  expect(done.patch).toBe(patch);
  expect(stagedIn(w.run.dir)).toBe(index);
  expect(()=>parsePatch(done.patch)).toThrow('Unsupported gitlink (mode 160000): lib');
  expect(w.of('task.checkpoint').every(x=>x.omitted===undefined)).toBe(true);
  expect(held(w)).toHaveLength(1);
  expect(held(w)[0]).toContain(`"lib" from ${c[0]} to none`);
  expect(w.calls()[0].prompt).toContain(`"lib" from ${c[0]} to none`);
  expect(w.calls()[0].prompt).toContain('held only in the index');
 }
},60_000);

// Configuration that hides submodules from git diff, and ignore rules (which are for untracked files, not tracked gitlinks).
test('diff.ignoreSubmodules = all, ignore = all in .gitmodules and a .gitignore naming the submodule cannot hide a delivered bump; an ignored file stays out',async()=>{
 const {base,c}=fixture('ignore-all',`git config -f .gitmodules submodule.lib.ignore all; printf 'lib\\nscratch.log\\n' > .gitignore;`);
 const patch=patchOf(base,`git update-index --cacheinfo 160000,${c[1]},lib; echo edit >> README.md`);
 expect(patch).toMatch(bump(c[0],c[1]));
 const w=worker([`${staged}; echo noise > scratch.log`],{gitBase:base,a:{attempt:2,patch},env:{GIT_CONFIG_COUNT:'2',GIT_CONFIG_KEY_0:'diff.ignoreSubmodules',GIT_CONFIG_VALUE_0:'all',GIT_CONFIG_KEY_1:'status.submoduleSummary',GIT_CONFIG_VALUE_1:'true'}});
 expect(await w.run.end).toMatchObject({outcome:'done'});
 expect(stagedIn(w.run.dir)).toBe('lib\n');
 const done=w.of('task.done')[0].patch;
 expect(done).toMatch(bump(c[0],c[1]));expect(done).toContain('+edit\n');expect(done).not.toContain('scratch.log');
 expect(held(w)[0]).toContain(`"lib" from ${c[0]} to ${c[1]}`);
},60_000);

for(const how of ['exits 0 without doing it','fails'] as const)for(const [what,script] of [['new commit','git update-index --cacheinfo 160000,$C2,lib; echo edit >> README.md'],['removal','git rm -q lib; mkdir lib; echo a > lib/a']] as const)test(`a delivered gitlink's ${what} that cannot be restored (git update-index ${how}) fails the attempt before its agent starts, naming it, and sends no checkpoint`,async()=>{
 const name=`restore-${how.length}-${what.length}`,{base,c}=fixture(name);
 const patch=patchOf(base,`C2=${c[1]}; ${script}`);
 const w=worker(['true'],{gitBase:base,a:{attempt:2,patch},env:gitWith(name,'update-index\\ -z\\ --index-info',how==='fails'?'cat >/dev/null; exit 1':'cat >/dev/null; exit 0')});
 const end=await w.run.end;
 expect(end).toMatchObject({outcome:'failed'});
 expect(end.reason).toContain(`"lib" from ${c[0]} to ${what==='removal'?'none':c[1]}`);
 expect(w.calls()).toEqual([]);
 expect(w.of('task.checkpoint')).toEqual([]);
 expect(w.sent.map(s=>s.method)).toEqual(['task.fail']);
},60_000);

test('a git reset that fails while the workspace is prepared fails the attempt before its agent starts, and sends no checkpoint',async()=>{
 const {base}=fixture('reset');
 const w=worker(['true'],{gitBase:base,a:{attempt:2,patch:patchOf(base,'echo edit >> README.md')},env:gitWith('reset','reset\\ --quiet','echo "fatal: index file broken" >&2; exit 128')});
 const end=await w.run.end;
 expect(end).toMatchObject({outcome:'failed'});expect(end.reason).toContain('fatal: index file broken');
 expect(w.calls()).toEqual([]);
 expect(w.sent.map(s=>s.method)).toEqual(['task.fail']);
},60_000);

for(const [what,script] of [['bump','git update-index --cacheinfo 160000,$C2,lib; echo edit > other.txt'],['replacement by files','git rm -q lib; mkdir lib; echo a > lib/a']] as const)test(`a delivered gitlink ${what} whose old commit is not the one the ref has fails the attempt, naming both, and sends no checkpoint`,async()=>{
 const {base,c}=fixture(`moved-${what.length}`);
 // Made on main (lib at C1), given on moved (lib at C3).
 const patch=patchOf(base,`C2=${c[1]}; ${script}`);
 const w=worker(['true'],{gitBase:base,a:{attempt:2,patch,ref:'moved'}});
 const end=await w.run.end;
 expect(end).toMatchObject({outcome:'failed'});
 for(const x of ['"lib"',c[0],c[2]])expect(end.reason).toContain(x);
 expect(w.calls()).toEqual([]);expect(w.of('task.checkpoint')).toEqual([]);
},60_000);

test('a delivered patch in conflict with the ref fails the attempt and sends no checkpoint of the conflicted workspace',async()=>{
 const {base}=fixture('conflict');
 const patch=patchOf(base,`echo '# patched' > README.md; echo new > new.txt`);
 const w=worker(['true'],{gitBase:base,a:{attempt:2,patch,ref:'moved'}});
 const end=await w.run.end;
 expect(end).toMatchObject({outcome:'failed'});expect(end.reason).toContain('could not apply the previous agent\'s changes');
 expect(readFileSync(join(w.run.dir,'README.md'),'utf8')).toContain('<<<<<<<');
 expect(w.calls()).toEqual([]);expect(w.of('task.checkpoint')).toEqual([]);
},60_000);

test('an attempt stopped while its workspace is prepared yields and sends no checkpoint',async()=>{
 const {base,c}=fixture('stopped');
 const patch=patchOf(base,`git update-index --cacheinfo 160000,${c[1]},lib; echo edit >> README.md`);
 const mark=join(mkdtempSync(join(root,'mark-')),'mark');
 const w=worker(['true'],{gitBase:base,a:{attempt:2,patch},env:{...gitWith('stopped','reset\\ --quiet',`touch '${mark}'; sleep 2`)}});
 await until(()=>existsSync(mark));
 w.run.stop('paused');
 expect(await w.run.end).toMatchObject({outcome:'yielded'});
 expect(w.calls()).toEqual([]);
 expect(w.sent.map(s=>s.method)).toEqual(['task.yield']);
},60_000);

test('ordinary changes resume as before: unstaged, with no gitlink note, the same patch again',async()=>{
 const {base,c}=fixture('ordinary');
 const patch=patchOf(base,`echo more >> README.md; echo new > new.txt; git rm -q f; chmod +x script.sh; printf 'a\\0b' > blob.bin; ln -s README.md link;
  echo 'Subproject commit ${c[1]}' > pin.txt; echo 'Subproject commit ${c[2]}' > text.txt`);
 for(const x of ['new file mode 100644','deleted file mode 100644','new mode 100755','GIT binary patch','new file mode 120000',`-Subproject commit ${c[0]}\n+Subproject commit ${c[1]}\n`,`+Subproject commit ${c[2]}\n`])expect(patch).toContain(x);
 const w=worker([`${staged}; ${nothing}`],{gitBase:base,a:{attempt:2,patch}});
 expect(await w.run.end).toMatchObject({outcome:'done'});
 expect(stagedIn(w.run.dir)).toBe('');
 expect(w.of('task.done')[0].patch).toBe(patch);
 expect(w.notes()).toEqual([]);
 expect(w.calls()[0].prompt).not.toContain('only in the index');
 expect(w.calls()[0].prompt).toContain('Task patch applied to the working tree (uncommitted).');
},60_000);

test('gitlinkChanges reads gitlink parts only, with quoted paths, and none from text that reads like one',()=>{
 const [a,b,z]=['a'.repeat(40),'b'.repeat(40),'0'.repeat(40)];
 const patch=[
  `diff --git a/lib b/lib\nindex ${a}..${b} 160000\n--- a/lib\n+++ b/lib\n@@ -1 +1 @@\n-Subproject commit ${a}\n+Subproject commit ${b}\n`,
  `diff --git "a/caf\\303\\251 x" "b/caf\\303\\251 x"\nnew file mode 160000\nindex ${z}..${b}\n--- /dev/null\n+++ "b/caf\\303\\251 x"\n@@ -0,0 +1 @@\n+Subproject commit ${b}\n`,
  `diff --git a/old b/old\ndeleted file mode 160000\nindex ${a}..${z}\n--- a/old\n+++ /dev/null\n@@ -1 +0,0 @@\n-Subproject commit ${a}\n`,
  `diff --git a/pin.txt b/pin.txt\nindex 1111111..2222222 100644\n--- a/pin.txt\n+++ b/pin.txt\n@@ -1 +1 @@\n-Subproject commit ${a}\n+Subproject commit ${b}\n`,
 ].join('');
 expect(gitlinkChanges(patch)).toEqual([{path:'lib',old:a,new:b},{path:'café x',old:null,new:b},{path:'old',old:a,new:null}]);
 expect(gitlinkChanges('')).toEqual([]);
});
