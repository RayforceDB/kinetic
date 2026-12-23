import {afterAll,expect,test} from 'bun:test';
import {existsSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {check} from '../shared/bus';
import {runAgent,type RunOptions} from './agent-run';
import {assignment,fakeClaude,fixtureDir,fixtureRepo} from './fixtures';
import {startNode} from './node';
import {Rdb} from './rdb';
import {pause,resume,writeSettings} from './settings';
import {startHub} from '../hub/testing';
import {parsePatch} from '../hub/patch';

// #225: an untracked Git repository nested in the workspace keeps no other edit from a checkpoint, is never in a
// patch itself, and what lacks one is never a result: in this attempt, nor in one that continues from it.

const root=fixtureDir('kinetic-nested-');
afterAll(()=>rmSync(root,{recursive:true,force:true}));
const {gitBase}=fixtureRepo(root),claude=fakeClaude(root);
const ident='-c user.name=t -c user.email=t@t';
const unborn=(p:string)=>`git init -q '${p}'; echo secret > '${p}/inner.txt'`;
const committed=(p:string)=>`${unborn(p)}; git -C '${p}' add .; git ${ident} -C '${p}' commit -qm inner`;
const edits='mkdir -p notes; echo outer > notes/new.txt';
const sh=(cmd:string,cwd:string)=>{const r=Bun.spawnSync(['sh','-ec',cmd],{cwd});if(r.exitCode)throw Error(r.stderr.toString());return r.stdout.toString()};
const until=async(f:()=>unknown,ms=20_000)=>{const end=Date.now()+ms;while(!f()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(20)}};
// A real run of a scripted worker: each step a shell script in its workspace; step i>0 waits for go(i).
function worker(steps:string[],o:{hold?:boolean,a?:Parameters<typeof assignment>[0],env?:Record<string,string>}&Partial<RunOptions>={}){
 const go=mkdtempSync(join(root,'go-')),{hold,a,env,...rest}=o,sent:{method:string,params:any}[]=[];
 const run=runAgent(assignment(a),{work:join(root,'work'),bin:claude,state:join(root,'state'),gitBase,keep:true,
  env:{TMPDIR:root,FAKE_MODE:'steps',FAKE_GO:go,FAKE_STEPS:JSON.stringify(steps.map(s=>({['$ '+s]:''}))),...hold?{FAKE_HOLD:'1'}:{},...env},send:(method,params)=>{sent.push({method,params})},...rest});
 const of=(m:string)=>sent.filter(s=>s.method===m).map(s=>s.params);
 return {run,sent,of,go:(i:number)=>writeFileSync(join(go,String(i)),''),
  notes:()=>of('task.journal').flatMap(j=>j.entries).filter((e:any)=>e.type==='kinetic.note').map((e:any)=>e.text as string)};
}
const clean=(patch:string)=>{expect(patch).not.toContain('160000');expect(patch).not.toContain('secret');expect(patch).not.toContain('inner.txt')};

for(const [name,make,path] of [
 ['an unborn repository',unborn('nested'),'nested/'],
 ['a repository with a commit',committed('nested'),'nested/'],
 ['one below a new directory, with a space in its name',`mkdir -p deep; echo beside > deep/file.txt; ${unborn('deep/my repo')}`,'deep/my repo/'],
 ['a linked worktree','git worktree add -q nested HEAD','nested/'],
 ['one whose name reads as a pathspec',unborn(':(glob)*'),':(glob)*/'],
 ['one the agent staged',`${committed('nested')}; git add nested`,'nested/'],
 ['one the agent committed',`${committed('nested')}; git add -A; git ${ident} commit -qm all`,'nested/'],
] as const)test(`${name}: the outer edits are saved without it, and the finished run is refused naming it`,async()=>{
 const w=worker([`${edits}; ${make}`]);
 const staged=()=>sh('git ls-files -s',w.run.dir);
 expect(await w.run.end).toMatchObject({outcome:'failed'});
 const cps=w.of('task.checkpoint'),last=cps.at(-1);
 for(const c of cps){expect(check['task.checkpoint'](c)).not.toBeNull();clean(c.patch)}
 expect(last.omitted).toEqual([path]);
 expect(last.patch).toContain('+edited by fake claude');expect(last.patch).toContain('+outer');
 if(path.startsWith('deep/'))expect(last.patch).toContain('+beside');
 expect(w.notes().filter(n=>n.includes(`"${path}"`)&&n.startsWith(`checkpoint ${last.n} leaves out`))).toHaveLength(1);
 // Refused after the last checkpoint, with nothing reported done.
 expect(w.of('task.done')).toEqual([]);
 expect(w.sent.at(-1)!.method).toBe('task.fail');
 expect(w.sent.at(-1)!.params.reason).toContain(`"${path}"`);
 expect(w.sent.at(-1)!.params.incomplete).toBeUndefined();
 // The agent's own index is as the agent left it.
 expect(staged().includes('notes/new.txt')).toBe(name==='one the agent committed');
 expect(staged().includes('160000')).toBe(name.startsWith('one the agent'));
 // The next attempt's workspace has the outer edits.
 const next=worker(['test -f notes/new.txt; test ! -e nested'],{a:{attempt:2,patch:last.patch,omitted:last.omitted}});
 expect(await next.run.end).toMatchObject({outcome:'failed'});
 expect(readFileSync(join(next.run.dir,'notes/new.txt'),'utf8')).toBe('outer\n');
 expect(readFileSync(join(next.run.dir,'README.md'),'utf8')).toBe('# demo\nedited by fake claude\nedited by fake claude\n');
 // It started from partial work: refused though its own workspace is complete.
 expect(next.of('task.done')).toEqual([]);
 expect(next.of('task.checkpoint').at(-1).omitted).toBeUndefined();
 expect(next.of('task.fail')).toEqual([expect.objectContaining({incomplete:true,reason:expect.stringContaining(`"${path}"`)})]);
},60_000);

test('a nested repository removed again: a complete capture of the same workspace replaces the partial one, and the run is done',async()=>{
 const w=worker([`${edits}; ${unborn('nested')}`,'rm -rf nested','true']);
 await until(()=>w.of('task.checkpoint').some(c=>c.omitted));
 w.go(1);
 await until(()=>w.of('task.checkpoint').length===2);
 const [a,b]=w.of('task.checkpoint');
 expect(b).toEqual({task:'t1',attempt:1,n:a.n+1,patch:a.patch}); // Only the omission changed.
 expect(w.notes().at(-1)).toBe(`checkpoint ${b.n} leaves out no nested repository of this workspace any more: it is complete.`);
 w.go(2);
 expect(await w.run.end).toMatchObject({outcome:'done'});
 expect(w.of('task.done')[0].patch).toBe(b.patch);expect(w.of('task.fail')).toEqual([]);
},60_000);

test('a change to a tracked submodule, a new submodule and ignored repositories are captured as plain git captures them',async()=>{
 const base=join(root,'with-submodule'),repo=join(base,'octo','demo'),lib=join(base,'lib');
 mkdirSync(repo,{recursive:true});mkdirSync(lib);
 const file='-c protocol.file.allow=always';
 sh(`git init -q -b main; git ${ident} commit -q --allow-empty -m one`,lib);
 sh(`git init -q -b main; echo ignored/ > .gitignore; echo '# demo' > README.md; git ${file} submodule add -q '${lib}' lib; git add .; git ${ident} commit -qm init`,repo);
 const w=worker([`${edits}; git ${file} submodule update -q --init; git ${ident} -C lib commit -q --allow-empty -m two; echo dirt > lib/untracked;
  git ${file} submodule add -q '${lib}' added; ${unborn('ignored/repo')}; ${committed('ignored/other')}; echo excluded/ >> .git/info/exclude; ${unborn('excluded')}`],{gitBase:base});
 expect(await w.run.end).toMatchObject({outcome:'done'});
 const [done]=w.of('task.done');
 expect(done.patch).toMatch(/diff --git a\/lib b\/lib\nindex \w+\.\.\w+ 160000\n/);
 expect(done.patch).toContain('diff --git a/added b/added\nnew file mode 160000\n');
 expect(done.patch).toBe(sh('git add -A -- .; git diff --cached --binary --no-color --no-ext-diff --no-renames HEAD',w.run.dir));
 expect(w.of('task.checkpoint').every(c=>c.omitted===undefined)).toBe(true);
 expect(done.patch).not.toContain('secret');
},60_000);

// The repository at the end of a scratch base: README.md, a tracked file f and a tracked directory vendor/.
function tracked(name:string){
 const base=join(root,name),repo=join(base,'octo','demo');mkdirSync(repo,{recursive:true});
 sh(`git init -q -b main; echo '# demo' > README.md; echo f > f; mkdir vendor; echo a > vendor/a.txt; echo b > vendor/b.txt; git add .; git ${ident} commit -qm init`,repo);
 return base;
}
for(const [name,make,path,has] of [
 ['an unborn repository in place of a tracked file',`rm f; ${unborn('f')}`,'f/',['deleted file mode 100644\n','-f\n']],
 ['one with a commit in place of a tracked file',`rm f; ${committed('f')}`,'f/',['deleted file mode 100644\n','-f\n']],
 ['one in place of a tracked directory',`rm -rf vendor; ${unborn('vendor')}`,'vendor/',['diff --git a/vendor/a.txt b/vendor/a.txt\ndeleted file']],
 ['one over a tracked directory that still has tracked files',`rm -rf vendor; ${unborn('vendor')}; echo changed > vendor/a.txt`,'vendor/',['+changed\n','diff --git a/vendor/b.txt b/vendor/b.txt\ndeleted file']],
 ['the same, its files staged by the agent',`rm -rf vendor; ${committed('vendor')}; echo changed > vendor/a.txt; git add -A`,'vendor/',['+changed\n']],
 ['the same, committed by the agent',`rm -rf vendor; ${committed('vendor')}; echo changed > vendor/a.txt; git add -A; git ${ident} commit -qm all`,'vendor/',['+changed\n']],
] as const)test(`${name}: the outer edits are saved without its files, and the finished run is refused naming it`,async()=>{
 const gitBase=tracked(`tracked-${path.slice(0,-1)}-${name.length}`);
 const w=worker([`${edits}; ${make}`],{gitBase}),index=()=>sh('git ls-files -s',w.run.dir);
 expect(await w.run.end).toMatchObject({outcome:'failed'});
 const cps=w.of('task.checkpoint'),last=cps.at(-1);
 expect(last.omitted).toEqual([path]);
 for(const c of cps)clean(c.patch);
 for(const x of ['+edited by fake claude','+outer',...has])expect(last.patch).toContain(x);
 expect(w.of('task.done')).toEqual([]);
 expect(w.of('task.fail')).toEqual([expect.objectContaining({reason:expect.stringContaining(`"${path}"`)})]);
 expect(w.notes().filter(n=>n.startsWith(`checkpoint ${last.n} leaves out "${path}"`))).toHaveLength(1);
 // The agent's own index still has what the agent staged, and only that.
 expect(index().includes('inner.txt')).toBe(name.startsWith('the same'));
 expect(index().includes('notes/new.txt')).toBe(name.startsWith('the same'));
 const next=worker(['true'],{gitBase,a:{attempt:2,patch:last.patch,omitted:last.omitted}});
 expect(await next.run.end).toMatchObject({outcome:'failed'});
 expect(readFileSync(join(next.run.dir,'notes/new.txt'),'utf8')).toBe('outer\n');
 expect(existsSync(join(next.run.dir,path,'inner.txt'))).toBe(false);
 expect(next.of('task.done')).toEqual([]);
},60_000);

test('git init in a tracked directory leaves nothing out while it has no other file, and removing its .git makes the capture whole',async()=>{
 const w=worker([`git init -q vendor; echo changed > vendor/a.txt; echo x.log > .git/info/exclude; echo log > vendor/x.log`,'echo new > vendor/new.txt','rm -rf vendor/.git'],{gitBase:tracked('init-in-place')});
 await until(()=>w.of('task.checkpoint').length===1);
 expect(w.of('task.checkpoint')[0].omitted).toBeUndefined();expect(w.of('task.checkpoint')[0].patch).toContain('+changed');
 w.go(1);await until(()=>w.of('task.checkpoint').length===2);
 expect(w.of('task.checkpoint')[1].omitted).toEqual(['vendor/']);expect(w.of('task.checkpoint')[1].patch).not.toContain('new.txt');
 w.go(2);expect(await w.run.end).toMatchObject({outcome:'done'});
 expect(w.of('task.done')[0].patch).toContain('vendor/new.txt');expect(w.of('task.done')[0].patch).not.toContain('x.log');
},60_000);

// A directory is a repository only as git sees one. A copied submodule checkout has a .git file that names nothing here.
const dead=(p:string)=>`mkdir -p ${p}; echo 'gitdir: ../../.git/modules/gone' > ${p}/.git; echo code > ${p}/code.c`;
for(const [name,make] of [
 ['a copied submodule checkout',`mkdir "$FAKE_GO/top"; (cd "$FAKE_GO/top"; git init -q lib; echo code > lib/code.c; git -C lib add .; git ${ident} -C lib commit -qm one; git init -q; git -c protocol.file.allow=always submodule --quiet add "$PWD/lib" deps/foo); mkdir third_party; cp -r "$FAKE_GO/top/deps/foo" third_party/foo; grep -q '^gitdir: ../' third_party/foo/.git`],
 ['one whose .git file names nothing',dead('third_party/foo')],
 ['the same with an absolute path',`${dead('third_party/foo')}; echo "gitdir: $PWD/gone" > third_party/foo/.git`],
 ['a copied submodule checkout in a tracked directory',dead('vendor/foo')],
 ['one over a tracked directory',dead('vendor')],
 ['one the agent staged',`${dead('vendor')}; git add -A`],
 ['a .git directory with only a HEAD, over a tracked directory',"mkdir vendor/.git; echo 'ref: refs/heads/main' > vendor/.git/HEAD; echo code > vendor/code.c"],
 ['the same in a new directory',"mkdir -p lib/.git; echo 'ref: refs/heads/main' > lib/.git/HEAD; echo code > lib/code.c"],
 ['a .git directory whose HEAD is not one, over a tracked directory','git init -q vendor; echo none > vendor/.git/HEAD; echo code > vendor/code.c'],
] as const)test(`${name}: no repository, so its files are the project's own and the run is done`,async()=>{
 const w=worker([`${edits}; ${make}`],{gitBase:tracked(`dead-${name.replace(/\W/g,'').length}-${name.length}`)});
 expect(await w.run.end).toMatchObject({outcome:'done'});
 const {patch}=w.of('task.done')[0];
 expect(patch).toContain('code.c\n@@ -0,0 +1 @@\n+code\n');expect(patch).toContain('+outer');
 expect(patch).toBe(sh('git add -A -- .; git diff --cached --binary --no-color --no-ext-diff --no-renames HEAD',w.run.dir));
 expect(w.of('task.checkpoint').every(c=>c.omitted===undefined)).toBe(true);
},60_000);
// Over a tracked directory git names no repository, so the node looks for itself.
for(const [name,make] of [
 ['a linked worktree','git worktree add -q --no-checkout wt HEAD; mv wt/.git vendor/.git'],
 ['a .git file with a relative path','git init -q --separate-git-dir .git/elsewhere vendor; echo "gitdir: ../.git/elsewhere" > vendor/.git'],
 ['an unborn repository whose HEAD is a symbolic link','git init -q vendor; ln -sfn refs/heads/main vendor/.git/HEAD'],
 ['a repository with a detached HEAD',`git init -q vendor; git ${ident} -C vendor commit -q --allow-empty -m one; git -C vendor checkout -q --detach`],
] as const)test(`${name}, over a tracked directory: its other files are left out and the run is refused`,async()=>{
 const w=worker([`${edits}; ${make}; echo secret > vendor/inner.txt; echo changed > vendor/a.txt`],{gitBase:tracked(`live-${name.length}`)});
 expect(await w.run.end).toMatchObject({outcome:'failed'});
 const last=w.of('task.checkpoint').at(-1);
 expect(last.omitted).toEqual(['vendor/']);clean(last.patch);expect(last.patch).toContain('+changed\n');
 expect(sh('git -C vendor rev-parse --show-toplevel',w.run.dir).trim()).toEndWith('/vendor');
},60_000);

for(const [name,keep] of [['staged','git add -A'],['committed',`git add -A; git ${ident} commit -qm all`]] as const)
 for(const [where,make,path] of [['a new directory',committed('nested'),'nested'],['the place of a tracked file',`rm f; ${committed('f')}`,'f']] as const)
  test(`the .git of a repository the agent ${name}, in ${where}, removed: its files are saved and the run is done`,async()=>{
   const w=worker([`${edits}; ${make}; ${keep}`,`rm -rf ${path}/.git; git add -A; echo '*.log' >> .git/info/exclude; echo log > ${path}/x.log`],{gitBase:tracked(`cleaned-${name}-${path}`)});
   await until(()=>w.of('task.checkpoint').length===1);
   expect(w.of('task.checkpoint')[0].omitted).toEqual([`${path}/`]);clean(w.of('task.checkpoint')[0].patch);
   w.go(1);expect(await w.run.end).toMatchObject({outcome:'done'});
   const {patch}=w.of('task.done')[0],last=w.of('task.checkpoint').at(-1);
   expect(patch).toContain(`diff --git a/${path}/inner.txt b/${path}/inner.txt\nnew file mode 100644\n`);expect(patch).toContain('+secret\n');
   expect(patch).toContain('+outer');expect(patch).not.toContain('160000');
   if(path==='f')expect(patch).toContain('diff --git a/f b/f\ndeleted file mode 100644\n');
   expect(patch).not.toContain('x.log');
   expect(last.patch).toBe(patch);expect(last.omitted).toBeUndefined();
   // The agent's own index still has its gitlink.
   expect(sh('git ls-files -s',w.run.dir)).toMatch(new RegExp(`^160000 \\w+ 0\t${path}$`,'m'));
   expect(w.notes().at(-1)).toContain('it is complete.');
  },60_000);

test('a new submodule whose checkout is gone keeps the gitlink .gitmodules names, and its publisher refusal',async()=>{
 const lib=join(root,'gone-lib');mkdirSync(lib);sh(`git init -q -b main; git ${ident} commit -q --allow-empty -m one`,lib);
 const w=worker([`${edits}; git -c protocol.file.allow=always submodule add -q '${lib}' lib; git submodule -q deinit -f lib`],{gitBase:tracked('deinit')});
 expect(await w.run.end).toMatchObject({outcome:'done'});
 const {patch}=w.of('task.done')[0];
 expect(patch).toContain('diff --git a/lib b/lib\nnew file mode 160000\n');expect(()=>parsePatch(patch)).toThrow(/Unsupported gitlink.*lib/);
},60_000);
test('a new submodule whose gitlink is unstaged again is an untracked repository: left out and refused',async()=>{
 const lib=join(root,'reset-lib');mkdirSync(lib);sh(`git init -q -b main; git ${ident} commit -q --allow-empty -m one`,lib);
 const w=worker([`${edits}; git -c protocol.file.allow=always submodule add -q '${lib}' lib; git reset -q`],{gitBase:tracked('unstaged')});
 expect(await w.run.end).toMatchObject({outcome:'failed'});
 const last=w.of('task.checkpoint').at(-1);
 expect(last.omitted).toEqual(['lib/']);clean(last.patch);expect(last.patch).toContain('+outer');
},60_000);
test('a submodule of the base whose .git is removed stays one: git keeps its gitlink, and no file of it is saved',async()=>{
 const base=mkdtempSync(join(root,'base-link-')),repo=join(base,'octo','demo');mkdirSync(repo,{recursive:true});
 // A gitlink with no .gitmodules: the base alone says it is one.
 sh(`git init -q -b main; echo '# demo' > README.md; ${committed('lib')}; git add .; git ${ident} commit -qm init`,repo);
 const w=worker([`${edits}; echo secret > lib/inner.txt`],{gitBase:base});
 expect(await w.run.end).toMatchObject({outcome:'done'});
 clean(w.of('task.done')[0].patch);expect(w.of('task.done')[0].patch).toContain('+outer');expect(w.of('task.done')[0].patch).not.toContain('b/lib');
},60_000);

test('git config core.quotePath false: a staged repository with a name outside ASCII is reported escaped',async()=>{
 const w=worker([`git config core.quotePath false; ${edits}; echo x > thé.txt; ${committed('café')}; git add café`]);
 expect(await w.run.end).toMatchObject({outcome:'failed'});
 expect(w.of('task.checkpoint').at(-1).omitted).toEqual(['caf\\303\\251/']);
 expect(w.of('task.checkpoint').at(-1).patch).toContain('+++ "b/th\\303\\251.txt"\n');
},60_000);

for(const config of ['diff.submodule log','diff.submodule diff','diff.mnemonicPrefix true','diff.noprefix true','diff.ignoreSubmodules all'])test(`git config ${config}: a nested repository the agent staged is still left out and refused`,async()=>{
 const w=worker([`git config ${config}; ${edits}; ${committed('nested')}; git add nested`]);
 expect(await w.run.end).toMatchObject({outcome:'failed'});
 expect(w.of('task.done')).toEqual([]);
 expect(w.of('task.fail')[0].reason).toContain('"nested/"');
 const last=w.of('task.checkpoint').at(-1);
 expect(last.omitted).toEqual(['nested/']);clean(last.patch);
 expect(last.patch).not.toContain('Submodule');expect(last.patch).toContain('diff --git a/notes/new.txt b/notes/new.txt\n');expect(last.patch).toContain('+outer');
},60_000);

// Hidden from the patch, a submodule's change would be missing from a result the hub then publishes; in it, the hub refuses the whole patch.
for(const config of ['true','git config diff.submodule log','git config diff.mnemonicPrefix true','git config diff.noprefix true','git config diff.ignoreSubmodules all','git config submodule.vendor/lib.ignore all','git config -f .gitmodules submodule.vendor/lib.ignore all'])test(`${config}: a tracked submodule's bump and a new submodule are in the first capture, as the publisher refuses them`,async()=>{
 const base=mkdtempSync(join(root,'bump-')),repo=join(base,'octo','demo'),lib=join(base,'lib'),file='-c protocol.file.allow=always';
 mkdirSync(repo,{recursive:true});mkdirSync(lib);
 sh(`git init -q -b main; git ${ident} commit -q --allow-empty -m one`,lib);
 sh(`git init -q -b main; echo '# demo' > README.md; git ${file} submodule add -q '${lib}' vendor/lib; git add .; git ${ident} commit -qm init`,repo);
 const w=worker([`git ${file} submodule update -q --init; ${config}; git ${ident} -C vendor/lib commit -q --allow-empty -m two; ${edits}`,`git ${file} submodule add -q '${lib}' added`],{gitBase:base});
 await until(()=>w.of('task.checkpoint').length===1);
 const bump=/diff --git a\/vendor\/lib b\/vendor\/lib\nindex \w+\.\.\w+ 160000\n--- a\/vendor\/lib\n\+\+\+ b\/vendor\/lib\n@@ -1 \+1 @@\n-Subproject commit \w{40}\n\+Subproject commit \w{40}\n/;
 expect(w.of('task.checkpoint')[0].patch).toMatch(bump);
 for(const x of ['+edited by fake claude','+outer'])expect(w.of('task.checkpoint')[0].patch).toContain(x);
 // The agent's own index still has the base's commit.
 expect(sh('git ls-files -s vendor/lib',w.run.dir)).toBe(`160000 ${sh('git rev-parse HEAD:vendor/lib',w.run.dir).trim()} 0\tvendor/lib\n`);
 expect(()=>parsePatch(w.of('task.checkpoint')[0].patch)).toThrow(/Unsupported gitlink.*vendor\/lib/);
 w.go(1);expect(await w.run.end).toMatchObject({outcome:'done'});
 const {patch}=w.of('task.done')[0];
 expect(patch).toMatch(bump);expect(patch).toContain('diff --git a/added b/added\nnew file mode 160000\n');
 expect(()=>parsePatch(patch)).toThrow(/Unsupported gitlink/);
 expect(w.of('task.checkpoint').every(c=>c.omitted===undefined)).toBe(true);
},60_000);

test('submodules with ignore = all in .gitmodules, one not initialized and one with only local dirt: neither is in the patch',async()=>{
 const base=mkdtempSync(join(root,'unchanged-')),repo=join(base,'octo','demo'),lib=join(base,'lib'),file='-c protocol.file.allow=always';
 mkdirSync(repo,{recursive:true});mkdirSync(lib);
 sh(`echo one > inner.txt; git init -q -b main; git add .; git ${ident} commit -q -m one`,lib);
 sh(`git init -q -b main; echo '# demo' > README.md; for m in empty dirty; do git ${file} submodule add -q '${lib}' $m; git config -f .gitmodules submodule.$m.ignore all; done; git add .; git ${ident} commit -qm init`,repo);
 const w=worker([`${edits}; git ${file} submodule update -q --init dirty; echo secret > dirty/inner.txt; echo secret > dirty/new; touch .gitmodules`],{gitBase:base});
 expect(await w.run.end).toMatchObject({outcome:'done'});
 const {patch}=w.of('task.done')[0];
 expect(patch.match(/^diff --git .*$/gm)).toEqual(['diff --git a/README.md b/README.md','diff --git a/notes/new.txt b/notes/new.txt']);
 expect(readdirSync(join(w.run.dir,'empty'))).toEqual([]);expect(w.of('task.checkpoint').at(-1).omitted).toBeUndefined();
},60_000);
// The same capture whatever git's version: git add -u stages this one before 2.54 and passes over it from then on.
test('a submodule with ignore = all in .gitmodules, not staged, in place of a tracked file: the deletion and the gitlink are in the patch, as the publisher refuses them',async()=>{
 const w=worker([`${edits}; rm f; ${committed('f')}; git config -f .gitmodules submodule.f.path f; git config -f .gitmodules submodule.f.ignore all`],{gitBase:tracked('ignored-in-place')});
 expect(await w.run.end).toMatchObject({outcome:'done'});
 const {patch}=w.of('task.done')[0];
 expect(patch).toContain('diff --git a/f b/f\ndeleted file mode 100644\n');expect(patch).toContain('diff --git a/f b/f\nnew file mode 160000\n');
 expect(patch).toContain('+outer');expect(patch).not.toContain('secret');
 expect(()=>parsePatch(patch)).toThrow(/Unsupported gitlink/);
 expect(sh('git ls-files -s f',w.run.dir)).toStartWith('100644 ');
},60_000);
// From 2.54 on git add leaves it unmerged, and the patch would lack its change.
test('a submodule with ignore = all in .gitmodules, its gitlink in conflict: the checked out commit is in the patch',async()=>{
 const base=mkdtempSync(join(root,'conflict-')),repo=join(base,'octo','demo'),lib=join(base,'lib'),file='-c protocol.file.allow=always';
 mkdirSync(repo,{recursive:true});mkdirSync(lib);
 sh(`git init -q -b main; git ${ident} commit -q --allow-empty -m one`,lib);
 sh(`git init -q -b main; echo '# demo' > README.md; git ${file} submodule add -q '${lib}' lib; git config -f .gitmodules submodule.lib.ignore all; git add .; git ${ident} commit -qm init`,repo);
 const w=worker([`${edits}; git ${file} submodule update -q --init; old=$(git rev-parse HEAD:lib); git ${ident} -C lib commit -q --allow-empty -m two; new=$(git -C lib rev-parse HEAD);
  printf "0 $(printf '%040d' 0)\\tlib\\n160000 $old 1\\tlib\\n160000 $old 2\\tlib\\n160000 $new 3\\tlib\\n" | git update-index --index-info`],{gitBase:base});
 expect(await w.run.end).toMatchObject({outcome:'done'});
 expect(w.of('task.done')[0].patch).toContain(`+Subproject commit ${sh('git -C lib rev-parse HEAD',w.run.dir)}`);
 // The agent's own index still has the conflict.
 expect(sh('git ls-files -u',w.run.dir).trim().split('\n')).toHaveLength(3);
},60_000);

test('another failure to stage stays git\'s own error, with a nested repository beside it or not; the last good checkpoint stays the last',async()=>{
 for(const nested of [true,false]){
  const w=worker([edits,`git config filter.broken.clean false; git config filter.broken.required true; echo 'bad.txt filter=broken' > .git/info/attributes; echo x > bad.txt${nested?'; '+unborn('nested'):''}`]);
  await until(()=>w.of('task.checkpoint').length===1);
  w.go(1);
  expect(await w.run.end).toMatchObject({outcome:'failed'});
  expect(w.of('task.checkpoint')).toHaveLength(1);
  expect(w.of('task.checkpoint')[0].omitted).toBeUndefined();
  expect(w.of('task.done')).toEqual([]);
  expect(w.of('task.fail')[0].reason).toMatch(/^could not read the workspace: .*bad\.txt/s);
  expect(w.notes().some(n=>/^checkpoint failed.*bad\.txt/s.test(n))).toBe(true);
 }
},60_000);

test('many nested repositories with unprintable names: what is said and sent stays bounded',async()=>{
 const w=worker([`for i in $(seq 10 34); do git init -q "$(printf 'n%s\\033[31m\\303\\251' $i)$(printf 'x%.0s' $(seq 200))"; done`]);
 expect(await w.run.end).toMatchObject({outcome:'failed'});
 const cp=w.of('task.checkpoint').at(-1),[fail]=w.of('task.fail');
 expect(check['task.checkpoint'](cp)).not.toBeNull();
 expect(cp.omitted).toHaveLength(20);
 expect(cp.omitted[0]).toStartWith('n10\\033[31m\\303\\251xxx');
 for(const p of cp.omitted){expect(p.length).toBeLessThanOrEqual(256);expect(p).toMatch(/^[\x20-\x7e…]+$/)}
 expect(fail.reason).toContain('(25 untracked nested Git repositories)');expect(fail.reason.length).toBeLessThan(2000);
},60_000);

// The real node against the real hub: interrupted by a pause, the task goes to the next attempt.
test('interrupted beside a nested repository: the next attempt gets the edits, is told what is missing, and nothing is published',async()=>{
 for(const make of [unborn('nested'),committed('nested')]){
  const h=await startHub(),dir=mkdtempSync(join(root,'node-')),log=join(dir,'log'),state=join(dir,'state');
  mkdirSync(log);mkdirSync(state);
  const pair=h.pairNode({login:'contributor',id:77}),db=new Rdb({dir:join(state,'node.rdb')});
  db.insert('device',{id:1,account:'a',publicKey:pair.publicKey,approved:1,login:'contributor',hub:h.url});
  writeSettings(db,{enabled:true,agents:1});
  const env:Record<string,string>={FAKE_MODE:'steps',FAKE_LOG:log,FAKE_HOLD:'1',FAKE_STEPS:JSON.stringify([{[`$ ${edits}; ${make}`]:''}])};
  const node=startNode({db,origin:h.url,publicKey:pair.publicKey,key:pair.privateKey,bins:{claude},state,work:join(dir,'work'),gitBase,env,tools:async()=>({})});
  const events=(type:string):any[]=>h.db.find('event',{type},{order:'seq',cols:['data']}).map((e:any)=>JSON.parse(e.data));
  try{
   await until(()=>node.bus.online());
   const id=Number(h.hub.coord.open({repo:'octo/demo',kind:'issue',number:3,ref:'main',role:'fix',title:'Fix the readme',authorId:1}).id);
   await until(()=>events('task.checkpoint').some(e=>e.omitted));
   pause(db);node.refresh();
   await until(()=>events('task.released').length===1);
   expect(events('task.released')[0]).toMatchObject({attempt:1,reason:'yield'});
   clean(h.hub.coord.task(id)!.patch);
   // The second attempt keeps what it found, then finishes with a workspace that looks complete.
   delete env.FAKE_HOLD;
   env.FAKE_STEPS=JSON.stringify([{[`$ cp notes/new.txt '${log}/found'; ls -A > '${log}/ls'; echo more > more.txt`]:''}]);
   resume(db);node.refresh();
   await until(()=>events('task.abandoned').length===1);
   const calls=readdirSync(log).filter(f=>f.startsWith('call-')).sort().map(f=>JSON.parse(readFileSync(join(log,f),'utf8')));
   expect(calls).toHaveLength(2);
   expect(calls[1].prompt).toContain('## The saved work is incomplete');
   expect(calls[1].prompt).toContain('"nested/" (1 untracked nested Git repository)');
   expect(calls[1].prompt).toContain('Continuation — attempt 2');
   expect(calls[1].journal).toContain('leaves out \\"nested/\\"');
   expect(calls[1].readme).toContain('edited by fake claude');
   expect(readFileSync(join(log,'found'),'utf8')).toBe('outer\n');
   expect(readFileSync(join(log,'ls'),'utf8').split('\n')).not.toContain('nested');
   // Its own edits are kept; the omission still stands; no result, revision or further attempt.
   const t=h.hub.coord.task(id)!;
   expect(t.state).toBe('abandoned');expect(t.patch).toContain('+more');clean(t.patch);
   expect(events('task.released')[1]).toMatchObject({attempt:2,reason:'failed',detail:expect.stringContaining('"nested/"')});
   expect(events('task.done')).toEqual([]);expect(h.db.count('draft_revision')).toBe(0);
   expect(existsSync(join(dir,'work'))&&readdirSync(join(dir,'work')).length).toBeFalsy();
  }finally{await node.stop(3000);db.close();await h.stop()}
 }
},90_000);
