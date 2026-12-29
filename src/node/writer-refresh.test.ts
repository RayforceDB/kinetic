import {test,expect} from 'bun:test';
import {join} from 'node:path';
import {rmSync,writeFileSync} from 'node:fs';
import {buildPrompt,runAgent} from './agent-run';
import {assignment,fakeClaude,fixtureDir,fixtureRepo} from './fixtures';
import {mergePatch} from '../hub/merge3';

test('initial and resumed writers keep integrations separate from the pinned workspace',()=>{
 for(const attempt of [1,2])for(const draft of [undefined,{revision:1}]){
  const prompt=buildPrompt(assignment({attempt,draft,ref:'assigned'}));
  expect(prompt).toContain('pinned assignment (assigned)');
  expect(prompt).toContain('separate scratch clone or worktree under $TMPDIR');
  expect(prompt).toContain('fresh writer assignment');
 }
});

test('moving HEAD or copying B keeps the A delta, a fresh pin captures exactly B to W including intentional deletion',async()=>{
 const root=fixtureDir('writer-refresh-');
 try{
  const {gitBase}=fixtureRepo(root),bin=fakeClaude(root),cwd=join(gitBase,'octo','demo');
  const git=(...args:string[])=>{
   const r=Bun.spawnSync(['git','-c','user.name=test','-c','user.email=test@example.org',...args],{cwd});
   if(r.exitCode)throw Error(r.stderr.toString());
   return r.stdout.toString();
  };
  const path='CHANGELOG.md',old='# Log\n## Old\n',release='# Log\n## Release\n- upstream\n## Old\n';
  const w=release.replace('- upstream','- upstream\n- note');
  const commit=(text:string)=>{
   writeFileSync(join(cwd,path),text);
   git('add','.');git('commit','-qm','fixture');
   return git('rev-parse','HEAD').trim();
  };
  const a=commit(old);
  writeFileSync(join(cwd,'extra'),'upstream\n');
  const b=commit(release),writer=commit(w);
  git('rm','extra');
  const deleted=commit(w);
  const capture=async(ref:string,command:string,expected:string)=>{
   const patches:Record<string,string>={};
   const steps=[{['$ git restore README.md && '+command]:'',[path]:Buffer.from(w).toString('hex'),
    '$ git -c user.name=test -c user.email=t@example.org commit -qam local':''}];
   const run=runAgent(assignment({ref}),{gitBase,bin,work:join(root,'work'),state:join(root,'state'),
    env:{FAKE_MODE:'steps',FAKE_STEPS:JSON.stringify(steps)},send:(method,p)=>{if('patch' in p)patches[method]=p.patch as string}});
   expect((await run.end).outcome).toBe('done');
   const patch=git('diff','--binary',ref,expected);
   expect(patches['task.checkpoint']).toBe(patch);
   expect(patches['task.done']).toBe(patch);
   return patch;
  };
  const read=(text:string)=>async(name:string)=>({content:name===path?text:'upstream\n',mode:'100644'});
  const labels={ours:'draft',theirs:'main'};
  const replay=await capture(a,'git checkout '+b,writer);
  expect(await capture(a,'git restore --source='+b+' --staged --worktree .',writer)).toBe(replay);
  expect((await mergePatch(replay,async name=>name===path?read(old)(name):null,read(release),labels)).conflicts).toContainEqual({path,what:'content'});
  const clean=await capture(b,'true',writer);
  expect(clean).not.toContain('extra');
  expect(await mergePatch(clean,read(release),read(release),labels)).toEqual({patch:clean,conflicts:[]});
  expect(await capture(b,'git rm extra',deleted)).toContain('deleted file mode');
 }finally{rmSync(root,{recursive:true,force:true})}
});
