import {afterAll,expect,test} from 'bun:test';
import {chmodSync,existsSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {runAgent,type RunOptions} from './agent-run';
import {assignment,fakeClaude,fixtureDir} from './fixtures';

// #232: a file the delivered patch adds and Git ignores (git add -f) is told from every other ignored file by the index
// alone. Resuming keeps it there, and only it, or the attempt fails before its agent starts.

const root=fixtureDir('kinetic-ignored-');
afterAll(()=>rmSync(root,{recursive:true,force:true}));
const claude=fakeClaude(root),ident='-c user.name=t -c user.email=t@t';
const sh=(cmd:string,cwd:string)=>{const r=Bun.spawnSync(['sh','-ec',cmd],{cwd});if(r.exitCode)throw Error(r.stderr.toString());return r.stdout.toString()};
const until=async(f:()=>unknown,ms=20_000)=>{const end=Date.now()+ms;while(!f()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(20)}};
// What fake claude adds to README.md in every run, taken back: the agent leaves the workspace as it found it.
const nothing=`sed '$d' README.md > .git/back; cat .git/back > README.md; rm .git/back`;
// Ignored files nobody asked for, beside the carried ones: none may ever be in a patch.
const noise='mkdir -p build; echo noise > build/other.o; echo noise > noise.log; echo noise > .kinetic/noise';

// A GitHub stand-in at <base>/octo/demo: README.md, f, an executable script.sh, and a .gitignore for *.log and build/.
function fixture(name:string,setup=''){
 const base=join(root,name),repo=join(base,'octo','demo');mkdirSync(repo,{recursive:true});
 sh(`git init -q -b main; echo '# demo' > README.md; echo f > f; printf '#!/bin/sh\\n' > script.sh; chmod +x script.sh; printf '*.log\\nbuild/\\n' > .gitignore;
  git add .; ${setup} git ${ident} commit -qm init`,repo);
 return base;
}
// A patch as the node captures one: script, which stages what is ignored itself, run in a clone.
function patchOf(base:string,script:string){
 const dir=mkdtempSync(join(root,'patch-'));
 sh(`git clone -q '${join(base,'octo','demo')}' .; ${script}\ngit add -A;
  git -c core.quotePath=true diff --cached --binary --no-color --no-ext-diff --no-renames --ignore-submodules=none --submodule=short --src-prefix=a/ --dst-prefix=b/ HEAD > ../${dir.split('/').at(-1)}.patch`,dir);
 return readFileSync(`${dir}.patch`,'utf8');
}
// A git that runs a script of its own in place of the one call matching pattern (a case pattern); everything else is the real git.
function gitWith(name:string,pattern:string,script:string){
 const dir=join(root,`git-${name}`);mkdirSync(dir,{recursive:true});
 writeFileSync(join(dir,'git'),`#!/bin/sh\ncase "$*" in\n ${pattern}) ${script} ;;\nesac\nexec ${JSON.stringify(Bun.which('git')!)} "$@"\n`);chmodSync(join(dir,'git'),0o755);
 return {PATH:`${dir}:${process.env.PATH}`};
}
// A real run of a scripted worker: each step a shell script in its workspace; step i>0 waits for go(i).
function worker(steps:string[],o:{hold?:boolean,a?:Parameters<typeof assignment>[0],env?:Record<string,string>}&Partial<RunOptions>={}){
 const go=mkdtempSync(join(root,'go-')),log=mkdtempSync(join(root,'log-')),{hold,a,env,...rest}=o,sent:{method:string,params:any}[]=[];
 const run=runAgent(assignment(a),{work:join(root,'work'),bin:claude,state:join(root,'state'),keep:true,
  env:{TMPDIR:root,FAKE_MODE:'steps',FAKE_GO:go,FAKE_LOG:log,FAKE_STEPS:JSON.stringify(steps.map(s=>({['$ '+s]:''}))),...hold?{FAKE_HOLD:'1'}:{},...env},send:(method,params)=>{sent.push({method,params})},...rest});
 const of=(m:string)=>sent.filter(s=>s.method===m).map(s=>s.params);
 const calls=()=>readdirSync(log).filter(f=>f.startsWith('call-')).map(f=>JSON.parse(readFileSync(join(log,f),'utf8')));
 return {run,sent,of,calls,go:(i:number)=>writeFileSync(join(go,String(i)),''),
  // Every patch the attempt sent, checkpoints and result.
  patches:()=>[...of('task.checkpoint'),...of('task.done')].map(x=>x.patch as string),
  notes:()=>of('task.journal').flatMap(j=>j.entries).filter((e:any)=>e.type==='kinetic.note').map((e:any)=>e.text as string)};
}
// What the agent found staged in its workspace, written by its step.
const staged='git diff --cached --name-only > .kinetic/staged';
const stagedIn=(dir:string)=>readFileSync(join(dir,'.kinetic','staged'),'utf8');
const paths=(patch:string)=>[...patch.matchAll(/^diff --git (?:"?a\/.*?"?) "?b\/(.*?)"?$/gm)].map(m=>m[1]!);
const adds=(path:string,text:string,mode='100644')=>new RegExp(`diff --git a/${path} b/${path}\nnew file mode ${mode}\nindex 0+\\.\\.[0-9a-f]+\n--- /dev/null\n\\+\\+\\+ b/${path}\n@@ -0,0 \\+1 @@\n\\+${text}\n`);

for(const [label,next,more] of [['edits another file','echo other > other.txt',['other.txt']],['edits nothing',nothing,[]]] as const)test(`a force-added ignored file is in every checkpoint and result of attempts 2 and 3 and of a writer continuing the draft when the agent ${label}`,async()=>{
 const base=fixture(`kept-${label.length}`);
 const w1=worker([`${noise}; echo sample > ign.log; echo made > build/made.o; git add -f ign.log build/made.o; ${nothing}`],{gitBase:base,hold:true});
 await until(()=>w1.of('task.checkpoint').length);
 w1.run.stop('paused');
 expect(await w1.run.end).toMatchObject({outcome:'yielded'});
 const first=w1.of('task.checkpoint').at(-1).patch;
 expect(paths(first)).toEqual(['build/made.o','ign.log']);
 // The next agent is stopped after a checkpoint, the third finishes from that; a writer then continues the result as a draft.
 const w2=worker([`${staged}; ${noise}; ${next}`],{gitBase:base,hold:true,a:{attempt:2,patch:first,journal:w1.of('task.journal').flatMap(j=>j.entries)}});
 await until(()=>w2.of('task.checkpoint').length);
 w2.run.stop('paused');
 expect(await w2.run.end).toMatchObject({outcome:'yielded'});
 const w3=worker([`${staged}; ${noise}; ${next}`],{gitBase:base,a:{attempt:3,patch:w2.of('task.checkpoint').at(-1).patch}});
 expect(await w3.run.end).toMatchObject({outcome:'done'});
 const w4=worker([`${staged}; ${noise}; ${next}`],{gitBase:base,a:{attempt:1,draft:{revision:1},patch:w3.of('task.done')[0].patch}});
 expect(await w4.run.end).toMatchObject({outcome:'done'});
 for(const w of [w2,w3,w4]){
  expect(stagedIn(w.run.dir)).toBe('build/made.o\nign.log\n');
  expect(w.of('task.checkpoint').length).toBeGreaterThan(0);
  for(const p of w.patches()){
   expect(p).toMatch(adds('ign.log','sample'));expect(p).toMatch(adds('build/made.o','made'));
   expect(paths(p).filter(x=>x!=='README.md')).toEqual(['build/made.o','ign.log',...more]);
   if(next===nothing)expect(p).toBe(first);
  }
  // The agent and whoever reads the journal are told which files only the index keeps.
  for(const s of [w.calls()[0].prompt,w.notes().join('\n')])expect(s).toContain('adds files that Git ignores: "build/made.o", "ign.log"');
 }
},90_000);

// Each a patch whose new files are ignored in the next checkout, for another reason; global: the node's own ignore file.
const odd=['-dash.log',':(top)x.log','*.log','[a].log','a b.log','é.log','q"b\\s.log','n\nl.log','t\t.log','#c.log','!n.log',' lead.log'];
const kinds:[string,string,{global?:string,staged?:number}][]=[
 ['a tracked file renamed to an ignored name','git mv script.sh script.log',{}],
 ['files whose ignore rule is added in the same patch','echo new > made.txt; mkdir gen; echo g > gen/g; git add made.txt gen; printf "made.txt\\ngen/\\n" >> .gitignore',{staged:2}],
 ['a new file only the global ignore file matches','echo new > note.swp',{global:'*.swp\n'}],
 ['paths with special characters',odd.map(p=>`echo x > './${p}'`).join('\n')+'\ngit add -f .',{staged:odd.length}],
 ['an executable, a symlink, a binary and an empty file',`mkdir build; echo run > build/run; chmod +x build/run; ln -s ../f build/link; printf 'a\\0b' > build/bin; : > build/empty; git add -f build`,{staged:4}],
];
for(const [i,[what,script,{global,staged:count=1}]] of kinds.entries())test(`${what}: resumed twice and continued as a draft, the patch is the same`,async()=>{
 const base=fixture(`kind-${i}`),patch=patchOf(base,script),excludes=join(root,`excludes-${i}`);
 writeFileSync(excludes,global??'');
 const env={GIT_CONFIG_COUNT:'1',GIT_CONFIG_KEY_0:'core.excludesFile',GIT_CONFIG_VALUE_0:excludes};
 for(const a of [{attempt:2},{attempt:3},{attempt:1,draft:{revision:1}}]){
  const w=worker([`git diff --cached --name-only -z > .kinetic/staged; ${noise}; ${nothing}`],{gitBase:base,env,a:{...a,patch}});
  expect(await w.run.end).toMatchObject({outcome:'done'});
  expect(stagedIn(w.run.dir).split('\0').length-1).toBe(count);
  expect(w.patches()).toEqual([patch,patch]);
 }
},60_000);

test('a mode the workspace cannot show (core.fileMode = false) stays as the patch has it',async()=>{
 const base=fixture('filemode'),patch=patchOf(base,'echo run > run.log; chmod +x run.log; git add -f run.log');
 expect(patch).toContain('new file mode 100755');
 const w=worker([nothing],{gitBase:base,a:{attempt:2,patch},env:{GIT_CONFIG_COUNT:'1',GIT_CONFIG_KEY_0:'core.fileMode',GIT_CONFIG_VALUE_0:'false'}});
 expect(await w.run.end).toMatchObject({outcome:'done'});
 expect(w.of('task.done')[0].patch).toBe(patch);
},60_000);

// macOS's filesystem takes no such name.
test.skipIf(process.platform==='darwin')('a path whose bytes are not UTF-8 is kept as it is',async()=>{
 const base=fixture('bytes'),patch=patchOf(base,`p=$(printf 'b\\377.log'); echo x > "$p"; git add -f "$p"`);
 expect(patch).toContain('b\\377.log');
 const w=worker([nothing],{gitBase:base,a:{attempt:2,patch}});
 expect(await w.run.end).toMatchObject({outcome:'done'});
 expect(w.of('task.done')[0].patch).toBe(patch);
},60_000);

test('ignored files in the place of a removed submodule are kept with its removal',async()=>{
 const base=fixture('gitlink',`git update-index --add --cacheinfo 160000,${'1'.repeat(40)},build; git update-index --add --cacheinfo 160000,${'2'.repeat(40)},one.log;`);
 const patch=patchOf(base,'git rm -q --cached build one.log; rmdir build one.log; mkdir build; echo a > build/a; echo one > one.log; git add -f build/a one.log');
 expect(patch).toContain('deleted file mode 160000');expect(patch).toMatch(adds('build/a','a'));
 const w=worker([`${noise}; ${nothing}`],{gitBase:base,a:{attempt:2,patch}});
 expect(await w.run.end).toMatchObject({outcome:'done'});
 expect(w.patches()).toEqual([patch,patch]);
},60_000);

test('an edit of a carried file is captured, in the attempt that makes it and the next',async()=>{
 const base=fixture('edited'),patch=patchOf(base,'echo sample > ign.log; git add -f ign.log');
 const w2=worker([`${noise}; echo edited > ign.log; ${nothing}`],{gitBase:base,a:{attempt:2,patch}});
 expect(await w2.run.end).toMatchObject({outcome:'done'});
 const w3=worker([nothing],{gitBase:base,a:{attempt:3,patch:w2.of('task.done')[0].patch}});
 expect(await w3.run.end).toMatchObject({outcome:'done'});
 for(const p of [...w2.patches(),...w3.patches()]){expect(p).toMatch(adds('ign.log','edited'));expect(paths(p)).toEqual(['ign.log'])}
},60_000);

for(const remove of ['rm','git rm -q --cached'])test(`a carried file removed with ${remove} is in no later checkpoint or result, nor in the next attempt`,async()=>{
 const base=fixture(`removed-${remove.length}`),patch=patchOf(base,'echo sample > ign.log; echo keep > keep.log; echo new > new.txt; git add -f ign.log keep.log');
 const w2=worker([nothing,`${noise}; ${remove} ign.log`,'echo more > more.txt'],{gitBase:base,a:{attempt:2,patch}});
 await until(()=>w2.of('task.checkpoint').length===1);
 expect(w2.patches()).toEqual([patch]);
 w2.go(1);await until(()=>w2.of('task.checkpoint').length===2);w2.go(2);
 expect(await w2.run.end).toMatchObject({outcome:'done'});
 for(const p of w2.patches().slice(1))expect(paths(p).filter(x=>x!=='more.txt')).toEqual(['keep.log','new.txt']);
 const w3=worker([nothing],{gitBase:base,a:{attempt:3,patch:w2.of('task.done')[0].patch}});
 expect(await w3.run.end).toMatchObject({outcome:'done'});
 expect(paths(w3.of('task.done')[0].patch)).toEqual(['keep.log','more.txt','new.txt']);
},60_000);

for(const remove of ['rm','git rm -q --cached'])test(`removing the only file a patch carries with ${remove}, then yielding, sends a checkpoint without it`,async()=>{
 const base=fixture(`only-${remove.length}`),patch=patchOf(base,'echo sample > ign.log; git add -f ign.log');
 const w=worker([`${remove} ign.log; ${nothing}`],{gitBase:base,hold:true,a:{attempt:2,patch}});
 await until(()=>w.of('task.checkpoint').length);
 w.run.stop('paused');
 expect(await w.run.end).toMatchObject({outcome:'yielded'});
 // Else the hub would keep the patch it has, and the next attempt would get the file back.
 expect(w.patches()).toEqual(['']);
},60_000);

test('nothing under .kinetic/ is carried on, also when the delivered patch has it',async()=>{
 const base=fixture('private'),patch=patchOf(base,'mkdir .kinetic; echo secret > .kinetic/old; echo sample > ign.log; git add -f .kinetic/old ign.log');
 expect(paths(patch)).toEqual(['.kinetic/old','ign.log']);
 const w=worker([`${staged}; ${noise}; ${nothing}`],{gitBase:base,a:{attempt:2,patch}});
 expect(await w.run.end).toMatchObject({outcome:'done'});
 expect(stagedIn(w.run.dir)).toBe('ign.log\n');
 for(const p of w.patches())expect(paths(p)).toEqual(['ign.log']);
},60_000);

// Each step of the restoration that can fail; the last one does nothing and does not say so.
const failures:[string,string,string,string[]][]=[
 ['listing the added files','diff-index\\ --cached*','echo "fatal: no list" >&2; exit 128',['could not list the files the previous agent\'s patch adds','no list']],
 ['git reset','reset\\ --quiet','echo "fatal: index file broken" >&2; exit 128',['could not unstage','index file broken']],
 ['listing what git ignores','ls-files\\ -z\\ --others*','echo "fatal: no rules" >&2; exit 128',['"ign.log"','no rules']],
 ['git update-index','update-index\\ -z\\ --index-info','cat >/dev/null; echo "fatal: no space" >&2; exit 128',['"ign.log"','no space']],
 ['git update-index, without a word,','update-index\\ -z\\ --index-info','cat >/dev/null; exit 0',['"ign.log"']],
];
for(const [i,[what,pattern,script,said]] of failures.entries())test(`${what} failing while a carried file is restored fails the attempt before its agent starts, and sends no checkpoint`,async()=>{
 const base=fixture(`fails-${i}`),patch=patchOf(base,'echo sample > ign.log; git add -f ign.log');
 const w=worker(['true'],{gitBase:base,a:{attempt:2,patch},env:gitWith(`fails-${i}`,pattern,script)});
 const end=await w.run.end;
 expect(end).toMatchObject({outcome:'failed'});
 for(const x of said)expect(end.reason).toContain(x);
 expect(w.calls()).toEqual([]);
 expect(w.sent.map(s=>s.method)).toEqual(['task.fail']);
},60_000);

for(const [i,at] of ['reset\\ --quiet','update-index\\ -z\\ --index-info'].entries())test(`an attempt stopped during git ${at.replaceAll('\\','')} yields without starting its agent or sending a checkpoint`,async()=>{
 const base=fixture(`stopped-${i}`),patch=patchOf(base,'echo sample > ign.log; echo edit >> README.md; git add -f ign.log');
 const mark=join(mkdtempSync(join(root,'mark-')),'mark');
 const w=worker(['true'],{gitBase:base,a:{attempt:2,patch},env:gitWith(`stopped-${i}`,at,`touch '${mark}'; sleep 2`)});
 await until(()=>existsSync(mark));
 w.run.stop('paused');
 expect(await w.run.end).toMatchObject({outcome:'yielded'});
 expect(w.calls()).toEqual([]);
 expect(w.sent.map(s=>s.method)).toEqual(['task.yield']);
},60_000);

test('ordinary edits, new files and deletions stay unstaged beside a carried file, and alone get no note',async()=>{
 const base=fixture('ordinary'),ordinary=`echo more >> README.md; echo new > new.txt; rm f; chmod -x script.sh`;
 for(const [script,index] of [[ordinary,''],[`${ordinary}; echo sample > ign.log; git add -f ign.log`,'ign.log\n']] as const){
  const patch=patchOf(base,script),w=worker([`${staged}; ${noise}; ${nothing}`],{gitBase:base,a:{attempt:2,patch}});
  expect(await w.run.end).toMatchObject({outcome:'done'});
  expect(stagedIn(w.run.dir)).toBe(index);
  expect(w.patches()).toEqual([patch,patch]);
  expect(w.notes()).toHaveLength(index?1:0);
  expect(w.calls()[0].prompt.includes('Git ignores')).toBe(!!index);
 }
},60_000);
