import {test,expect} from 'bun:test';
import {mkdtempSync,writeFileSync,rmSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {snapshot,inspect,normalize} from './snapshot';

test('commit scope, file mode and exact review target',()=>{
 const cwd=mkdtempSync(join(tmpdir(),'kinetic-snapshot-'));
 function git(...args:string[]){
  const p=Bun.spawnSync(['git','-c','user.name=Test','-c','user.email=test@example.invalid',...args],{cwd});
  if(p.exitCode)throw Error(p.stderr.toString());
  return p.stdout.toString().trim();
 }
 const write=(file:string,text:string)=>writeFileSync(join(cwd,file),text);
 function save(){git('add','-A');git('commit','-qm','fixture');return git('rev-parse','HEAD')}
 try {
  git('init','-q');write('example.ts','base');write('example.test.ts','protected');const base=save();
  const paths=['example.ts'];const {binding}=snapshot(cwd,base,paths);
  const check=(head:string,digest?:string)=>inspect(cwd,base,paths,binding,head,digest);
  write('example.ts','proposal');const head=save();
  const first=check(head);
  // A shallow boundary must not change replay of a pinned proposal.
  write(".git/shallow",head+"\n");
  expect(check(head,first.digest)).toEqual(first);
  rmSync(join(cwd,".git/shallow"));
  const tree=git("rev-parse",head+"^{tree}");
  const make=(t:string,...parents:string[])=>git("commit-tree",t,...parents.flatMap(p=>["-p",p]),"-m","snapshot");
  const wrap=make(git("rev-parse",base+"^{tree}"),base);
  const submitted=make(tree,wrap);
  const convert=(h:string)=>normalize(cwd,base,paths,binding,h);
  expect(()=>check(submitted)).toThrow("Wrong parent");
  const normalized=convert(submitted);
  expect(normalized.tree).toBe(tree);
  expect(convert(submitted)).toEqual(normalized);
  expect(check(normalized.head,normalized.digest).files).toEqual(first.files);
  expect(git("rev-parse","HEAD")).toBe(head);
  expect(()=>convert(make(tree,make(tree,base)))).toThrow("unchanged");
  expect(()=>convert(make(tree,make(git("rev-parse",base+"^{tree}"))))).toThrow("unchanged");
  expect(()=>convert(make(tree,wrap,head))).toThrow();
  expect(check(head,first.digest)).toEqual(first);
  expect(()=>inspect(cwd,base,['example.test.ts','example.ts'],binding,head)).toThrow('Assignment mismatch');
  write('example.ts','next');expect(()=>check(save())).toThrow('Wrong parent');
  git('reset','--hard',base);write('example.ts','altered');expect(()=>check(save(),first.digest)).toThrow('Proposal changed');
  git('reset','--hard',base);write('example.ts','proposal');write('example.test.ts','changed');expect(()=>check(save())).toThrow('Outside assignment');
  expect(()=>convert(make(git("rev-parse","HEAD^{tree}"),wrap))).toThrow("Outside assignment");
  git('reset','--hard',base);rmSync(join(cwd,'example.ts'));symlinkSync('example.test.ts',join(cwd,'example.ts'));expect(()=>check(save())).toThrow('regular file');
  write('dirty','local');const status=git('status','--porcelain');expect(check(head)).toEqual(first);expect(git('status','--porcelain')).toBe(status);
 } finally {rmSync(cwd,{recursive:true,force:true})}
});
