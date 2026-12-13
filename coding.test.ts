import {expect,test} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

test('offline review requires unchanged evidence, even after lost replies',()=>{
 const cwd=mkdtempSync(join(tmpdir(),'coding-'));
 const id='bc'.repeat(16),file=join(import.meta.dir,'coding.ts');
 function run(...cmd:string[]){
  const p=Bun.spawnSync(cmd,{cwd,env:{PATH:process.env.PATH}});
  if(p.exitCode!==0)throw Error(p.stderr.toString());
  return p.stdout.toString().trim();
 }
 const git=(...args:string[])=>run('git','-c','user.name=Test','-c','user.email=test@example.invalid',...args);
 const call=(op:string,...args:string[])=>JSON.parse(run(process.execPath,file,op,id,...args));
 function save(text:string){writeFileSync(join(cwd,'foo.ts'),text);git('add','foo.ts');git('commit','-qm','test');return git('rev-parse','HEAD')}
 try {
  git('init','-q');const base=save('before');
  expect(call('assign','author',base,'foo.ts').created).toBe(true);
  expect(call('assign','author',base,'foo.ts').created).toBe(false);
  const head=save('after');const {digest}=call('submit',head).proposal;
  expect(call('submit',head).created).toBe(false);
  const args=['reader',head,digest,'PASS','Verified scope'];
  for(const [i,value] of [[0,'author'],[1,base],[2,'bad']] as const){
    const bad=[...args];bad[i]=value;expect(()=>call('review',...bad)).toThrow('Review mismatch');
  }
  const p=Bun.spawnSync([process.execPath,'-e',`import {coding} from ${JSON.stringify(file)};coding(${JSON.stringify(['review',id,...args])});process.kill(process.pid,'SIGKILL')`],{cwd,env:{PATH:process.env.PATH}});
  expect(p.signalCode).toBe('SIGKILL');
  const status=call('status');expect(status.state).toBe('PASS');
  expect(call('review',...args)).toEqual(status);
  expect(()=>call('review',...args.slice(0,4),'changed')).toThrow('Conflicting retry');
  const db=new Database(join(cwd,'.kinetic/jobs.db'));
  try{db.run("UPDATE coding SET body=replace(body,'reader','other')");expect(()=>call('status')).toThrow('Damaged coding evidence');}
  finally{db.close()}
 }finally{rmSync(cwd,{recursive:true,force:true})}
});

test('FAIL review is terminal across fresh CLI processes',()=>{
 const cwd=mkdtempSync(join(tmpdir(),'coding-'));
 const id='cd'.repeat(16),file=join(import.meta.dir,'coding.ts');
 function run(...cmd:string[]){
  const p=Bun.spawnSync(cmd,{cwd,env:{PATH:process.env.PATH}});
  if(p.exitCode!==0)throw Error(p.stderr.toString());
  return p.stdout.toString().trim();
 }
 const git=(...args:string[])=>run('git','-c','user.name=Test','-c','user.email=test@example.invalid',...args);
 const call=(op:string,...args:string[])=>JSON.parse(run(process.execPath,file,op,id,...args));
 function save(text:string){writeFileSync(join(cwd,'foo.ts'),text);git('add','foo.ts');git('commit','-qm','test');return git('rev-parse','HEAD')}
 try {
  git('init','-q');const base=save('before');
  call('assign','author',base,'foo.ts');
  const head=save('after');const {digest}=call('submit',head).proposal;
  const fail=['reader',head,digest,'FAIL','Out of scope'];
  const first=call('review',...fail);
  expect(first.state).toBe('FAIL');
  expect(call('status').state).toBe('FAIL');
  expect(call('review',...fail)).toEqual({...first,created:false});
  expect(()=>call('review','reader',head,digest,'PASS','Looks fine')).toThrow('Conflicting retry');
  const after=call('status');
  expect(after.state).toBe('FAIL');
  expect(after.review).toEqual(first.review);
 }finally{rmSync(cwd,{recursive:true,force:true})}
});
test('stopped author hands off a scoped draft once across CLI restarts',()=>{
 const cwd=mkdtempSync(join(tmpdir(),'coding-'));
 const id='bc'.repeat(16),file=join(import.meta.dir,'coding.ts');
 function run(...cmd:string[]){
  const p=Bun.spawnSync(cmd,{cwd,env:{PATH:process.env.PATH}});
  if(p.exitCode!==0)throw Error(p.stderr.toString());
  return p.stdout.toString().trim();
 }
 const git=(...args:string[])=>run('git','-c','user.name=Test','-c','user.email=test@example.invalid',...args);
 const call=(op:string,...args:string[])=>JSON.parse(run(process.execPath,file,op,id,...args));
 function save(text:string){writeFileSync(join(cwd,'foo.ts'),text);git('add','foo.ts');git('commit','-qm','test');return git('rev-parse','HEAD')}
 try {
  git('init','-q');const base=save('before');
  call('assign','author',base,'foo.ts');
  function outside(){writeFileSync(join(cwd,'other.ts'),'x');git('add','other.ts');git('commit','-qm','outside');return git('rev-parse','HEAD')}
  const transfer=(draft:string)=>call('handoff-stopped','author','next',draft);
  expect(()=>transfer(outside())).toThrow('Outside assignment');git('reset','--hard',base);
  const draft=save('TODO');expect(transfer(draft).created).toBe(true);
  expect(transfer(draft).created).toBe(false);
  expect(call('status').handoff.draft.head).toBe(draft);
  expect(()=>call('handoff-stopped','author','other',draft)).toThrow('Conflicting retry');
  const pinned=call('status').handoff;
  expect(pinned.draft.head).toBe(draft);
  expect(pinned.from).toBe('author');
  expect(pinned.to).toBe('next');
  expect(()=>call('submit',draft,'next')).toThrow('Wrong parent');
  expect(()=>call('submit',outside(),'next')).toThrow('Outside assignment');git('reset','--hard',draft);
  const head=save('final');
  expect(()=>call('submit',head)).toThrow('Invalid submission');
  expect(()=>call('submit',head,'author')).toThrow('Invalid submission');
  const {digest}=call('submit',head,'next').proposal;
  const review=(name:string)=>call('review',name,head,digest,'PASS','Verified both commits');
  for(const name of ['author','next'])expect(()=>review(name)).toThrow('Review mismatch');
  expect(review('reader').created).toBe(true);
  const passed=call('status');
  expect(passed.state).toBe('PASS');
  expect(()=>transfer(head)).toThrow('Conflicting retry');
  expect(call('status')).toEqual(passed);
  expect(transfer(draft)).toEqual({...passed,created:false});
  expect(call('status')).toEqual(passed);
 }finally{rmSync(cwd,{recursive:true,force:true})}
},15000);
