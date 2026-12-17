import {test,expect} from 'bun:test';
import {mkdtempSync,rmSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {diffLines,filePatch,merge3,mergePatch} from './merge3';
import {PatchError} from './patch';

// The hub's three-way merge against git's own, on random texts: the same answer to "does it conflict", the
// same text where it does not, and patches git applies.

const labels={ours:'draft revision 2',theirs:'dev'};
let seed=7;
const rnd=(n:number)=>{seed=(seed*1103515245+12345)&0x7fffffff;return seed%n};
const lines=(n:number,words:number)=>Array.from({length:n},()=>`w${rnd(words)}`);
const edit=(l:string[],times:number,tag:string)=>{
 const out=[...l];
 for(let i=0;i<times;i++){
  const at=rnd(out.length+1),k=rnd(3);
  if(k===0)out.splice(at,0,`${tag}${rnd(50)}`);else if(k===1)out.splice(at,1+rnd(2));else out.splice(at,1,`${tag}${rnd(50)}`);
 }
 return out;
};
const text=(l:string[],end=true)=>l.length?l.join('\n')+(end?'\n':''):'';
const run=(args:string[],cwd:string)=>{const r=Bun.spawnSync(['git',...args],{cwd,stdout:'pipe',stderr:'pipe',env:{...process.env,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null'}});return {code:r.exitCode,out:r.stdout.toString(),err:r.stderr.toString()}};
const reader=(files:Record<string,string>)=>async(p:string)=>p in files?{content:files[p]!,mode:'100644'}:null;

test('merges and conflicts as git merge-file does',()=>{
 const dir=mkdtempSync(join(tmpdir(),'kinetic-merge3-'));
 try{
  let clean=0,conflicted=0;
  for(let i=0;i<400;i++){
   // Distinct lines mostly: with many equal lines two right diffs may line up differently.
   const base=Array.from({length:5+rnd(40)},(_,k)=>`line ${k}`),a=edit(base,1+rnd(4),'a'),b=rnd(6)?edit(base,1+rnd(4),'b'):[...a.slice(0,-1),'end'];
   const o=text(base,rnd(5)>0),x=text(a,rnd(5)>0),y=text(b,rnd(5)>0);
   writeFileSync(join(dir,'o'),o);writeFileSync(join(dir,'a'),x);writeFileSync(join(dir,'b'),y);
   const g=run(['merge-file','-p','-L',labels.ours,'-L','base','-L',labels.theirs,'a','o','b'],dir),m=merge3(o,x,y,labels);
   expect({i,conflict:m.conflicts>0}).toEqual({i,conflict:g.code>0});
   if(g.code===0){clean++;expect(m.text).toBe(g.out)}else conflicted++;
  }
  expect(clean).toBeGreaterThan(80);expect(conflicted).toBeGreaterThan(80);
 }finally{rmSync(dir,{recursive:true,force:true})}
});

test('a diff turns one text into the other, also when they are far apart; git applies the patch',()=>{
 const dir=mkdtempSync(join(tmpdir(),'kinetic-merge3-'));
 try{
  run(['init','-q'],dir);
  for(let i=0;i<150;i++){
   const a=lines(rnd(60),12),b=rnd(4)?edit(a,1+rnd(8),'n'):lines(rnd(60),12),x=text(a,rnd(3)>0),y=text(b,rnd(3)>0);
   const path=i%3?'f.txt':'a dir/é "f".txt';
   if(i%3===0)run(['init','-q'],dir);
   const p=filePatch(path,x===''?null:{content:x,mode:'100644'},y===''?null:{content:y,mode:'100644'});
   if(x===y){expect(p).toBe('');continue}
   rmSync(join(dir,'a dir'),{recursive:true,force:true});rmSync(join(dir,'f.txt'),{force:true});
   if(x!==''){Bun.spawnSync(['mkdir','-p',join(dir,'a dir')]);writeFileSync(join(dir,path),x)}
   writeFileSync(join(dir,'p'),p);
   const r=run(['apply','p'],dir);
   expect({i,err:r.err,code:r.code}).toEqual({i,err:r.err,code:0});
   expect(existsSync(join(dir,path))?readFileSync(join(dir,path),'utf8'):'').toBe(y);
  }
 }finally{rmSync(dir,{recursive:true,force:true})}
 // Over the edit limit: the patience split, then blocks replaced whole.
 const a=Array.from({length:6000},(_,k)=>k%5?`a${k}`:`same ${k}`),b=Array.from({length:6000},(_,k)=>k%5?`b${k}`:`same ${k}`);
 const out:string[]=[];let at=0;
 for(const e of diffLines(a,b)){out.push(...a.slice(at,e.a0),...b.slice(e.b0,e.b1));at=e.a1}
 expect([...out,...a.slice(at)]).toEqual(b);
 expect(diffLines(a,b)).toHaveLength(1200);
});

test('a patch merged into a newer base: what the base did not touch is kept to the byte, both sides\' changes meet, each conflict is named',async()=>{
 const mid='1\n2\n3\n4\n5\n6\n7\n8\n9\n';
 const base={'a.c':mid,'b.c':mid,'gone.c':mid,'dead.c':mid,'keep.c':mid},next={...base,'a.c':mid.replace('9','nine'),'b.c':mid.replace('2','deux'),'dead.c':mid+'10\n','new.c':'theirs\n'} as Record<string,string>;
 delete next['gone.c'];
 const ours=(p:string,from:string,to:string)=>filePatch(p,{content:mid,mode:'100644'},{content:mid.replace(from,to),mode:'100644'});
 const keep=ours('keep.c','5','five');
 const patch=ours('a.c','1','one')+ours('b.c','2','two')+ours('gone.c','3','three')+filePatch('dead.c',{content:mid,mode:'100644'},null)+filePatch('new.c',null,{content:'ours\n',mode:'100644'})+keep;
 const m=await mergePatch(patch,reader(base),reader(next),labels);
 expect(m.conflicts).toEqual([{path:'b.c',what:'content'},{path:'gone.c',what:'deleted-in-base'},{path:'dead.c',what:'changed-in-base'},{path:'new.c',what:'both-added'}]);
 expect(m.patch).toEndWith(keep);
 expect(m.patch).toContain('+<<<<<<< draft revision 2\n+two\n+=======\n deux\n+>>>>>>> dev\n');
 // It applies to the newer commit with git, markers and all.
 const dir=mkdtempSync(join(tmpdir(),'kinetic-merge3-'));
 try{
  run(['init','-q'],dir);
  for(const [p,c] of Object.entries(next))writeFileSync(join(dir,p),c);
  writeFileSync(join(dir,'p'),m.patch);
  expect(run(['apply','p'],dir)).toMatchObject({code:0});
  expect(readFileSync(join(dir,'a.c'),'utf8')).toBe(mid.replace('1','one').replace('9','nine'));
  expect(readFileSync(join(dir,'gone.c'),'utf8')).toBe(mid.replace('3','three'));
 }finally{rmSync(dir,{recursive:true,force:true})}
 // Nothing in the way: clean. Already there: nothing left.
 expect((await mergePatch(ours('a.c','1','one'),reader(base),reader(next),labels)).conflicts).toEqual([]);
 expect(await mergePatch(ours('b.c','2','deux'),reader(base),reader(next),labels)).toEqual({patch:'',conflicts:[]});
});

test('what is no text on the base, a link both changed, a rename whose target is there, a last line without its end',async()=>{
 const f=(content:string,mode='100644')=>({content,mode});
 const at=(files:Record<string,{content:string,mode:string}|'binary'>)=>async(p:string)=>{const x=files[p];if(x==='binary')throw new PatchError(`${p} is not text`);return x??null};
 // A binary at the path the draft adds: said, and the rest of the draft still merged.
 const added=filePatch('logo.png',null,f('text\n')),edit=filePatch('a.c',f('1\n'),f('2\n'));
 expect(await mergePatch(added+edit,at({'a.c':f('1\n')}),at({'a.c':f('1\n'),'logo.png':'binary'}),labels)).toEqual({patch:edit,conflicts:[{path:'logo.png',what:'not-text'}]});
 expect(await mergePatch(filePatch('l',f('x','120000'),f('y','120000')),at({l:f('x','120000')}),at({l:f('z','120000')}),labels)).toEqual({patch:'',conflicts:[{path:'l',what:'not-text'}]});
 const rename='diff --git a/o b/n\nsimilarity index 100%\nrename from o\nrename to n\n';
 const r=await mergePatch(rename,at({o:f('1\n')}),at({o:f('1\n'),n:f('1\n')}),labels);
 expect(r).toEqual({patch:filePatch('o',f('1\n'),null),conflicts:[]});
 // The draft changes the first line of a file that ends without a newline; the base its last.
 const long=Array.from({length:12},(_,k)=>`l${k}`).join('\n');
 const m=await mergePatch(filePatch('t',f(long),f(long.replace('l0','first'))),at({t:f(long)}),at({t:f(long.replace('l11','last'))}),labels);
 expect(m.conflicts).toEqual([]);
 expect(m.patch).not.toContain('No newline');
 // A bare CR before what looks like a file's header does not split the patch.
 const cr=filePatch('c',f('1\n'),f('x\rdiff --git y\n'));
 expect((await mergePatch(cr+edit,at({c:f('1\n'),'a.c':f('1\n')}),at({c:f('1\n'),'a.c':f('1\n')}),labels)).patch).toBe(cr+edit);
});
