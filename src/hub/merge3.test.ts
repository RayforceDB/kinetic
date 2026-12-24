import {test,expect} from 'bun:test';
import {mkdtempSync,rmSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {changelogWrong,diffLines,filePatch,merge3,mergePatch} from './merge3';
import {applyPatch,PatchError} from './patch';
import {before,released} from './fixtures/changelog';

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

// ---- The root changelog's sections (#332) ----

const note='- **A new note (#9).** Its text.\n';
const file=(content:string)=>({content,mode:'100644'});
const changed=(path:string,base:string,ours:string,theirs:string)=>mergePatch(filePatch(path,file(base),file(ours)),reader({[path]:base}),reader({[path]:theirs}),labels);
const swap=(text:string,from:string,to:string)=>{expect(text.split(from)).toHaveLength(2);return text.replace(from,()=>to)};
// The text after the merge's patch, markers and all.
const after=async(patch:string,path:string,theirs:string)=>patch?(await applyPatch(patch,reader({[path]:theirs})))[0]!.content!:theirs;
const block=(ours:string,theirs='')=>`<<<<<<< draft revision 2\n${ours}=======\n${theirs}>>>>>>> dev\n`;

// The release only renames the heading: the draft's note under it, or as a fresh Unreleased section above the release it renamed too.
const small='# Changelog\n\nWhat changed.\n\n## Unreleased\n\n- One.\n- Two.\n\n## 1.0\n\n- Old.\n';
const cut=swap(small,'## Unreleased','## 1.1');
for(const [name,base,theirs] of [['small',small,cut],['this project\'s',before,swap(before,'\n## Unreleased\n','\n## 1.11.26\n')]] as const)test(`a release that only renames the heading, ${name} changelog: a conflict in both layouts, where line by line it merges silently`,async()=>{
 const heading=theirs===cut?'## 1.1':'## 1.11.26',next=theirs===cut?'\n## 1.0\n':'\n## 1.11.25\n';
 const under=swap(base,next,note+next),fresh=swap(theirs,`${heading}\n`,`## Unreleased\n\n${note}\n${heading}\n`);
 for(const ours of [under,fresh]){
  expect(merge3(base,ours,theirs,labels).conflicts).toBe(0);
  const m=await changed('CHANGELOG.md',base,ours,theirs);
  expect(m.conflicts).toEqual([{path:'CHANGELOG.md',what:'sections'}]);
  // Marked where the draft's lines are, and theirs otherwise to the byte.
  const text=await after(m.patch,'CHANGELOG.md',theirs);
  expect(text).toContain('<<<<<<< draft revision 2\n');expect(text).toContain(note);
  expect(text.replace(/<<<<<<< draft revision 2\n[^]*?=======\n([^]*?)>>>>>>> dev\n/g,'$1')).toBe(theirs);
 }
 expect(await after((await changed('CHANGELOG.md',base,under,theirs)).patch,'CHANGELOG.md',theirs)).toBe(swap(theirs,next,block(note)+next));
 // Silently: the note in the release, or the release there twice and no Unreleased.
 expect(merge3(base,fresh,theirs,labels).text.split(`\n${heading}\n`)).toHaveLength(3);
 expect(merge3(base,fresh,theirs,labels).text).not.toContain('\n## Unreleased\n');
 // On the new base: the draft's own section above the release, and nothing left to find.
 expect((await changed('CHANGELOG.md',theirs,fresh,theirs.replace('- Old','- Older'))).conflicts).toEqual([]);
});

test('this project\'s changelog across release 1.11.26 (a4322b7 to d520455): a note anywhere under Unreleased, or a fresh Unreleased, is a conflict',async()=>{
 const l=before.split(/(?<=\n)/),from=l.indexOf('## Unreleased\n'),to=l.indexOf('## 1.11.25\n');
 let silent=0,places=0;
 for(let k=from+2;k<to;k++)if(l[k]!.startsWith('- ')||k===to-1){
  const ours=[...l.slice(0,k),note,...l.slice(k)].join('');
  places++;
  if(!merge3(before,ours,released,labels).conflicts)silent++;
  const m=await changed('CHANGELOG.md',before,ours,released);
  expect(m.conflicts).toEqual([{path:'CHANGELOG.md',what:expect.stringMatching(/^(content|sections)$/)}]);
  expect(m.patch).toContain('+<<<<<<< draft revision 2\n');
 }
 expect(places).toBeGreaterThan(15);expect(silent).toBeGreaterThan(10);
 // The other layout: the released text with a fresh section on top, written on the old base.
 expect((await changed('CHANGELOG.md',before,swap(released,'\n## 1.11.26\n',`\n## Unreleased\n\n${note}\n## 1.11.26\n`),released)).conflicts).toHaveLength(1);
});

test('the changelog\'s headings are only compared: no version, no Unreleased, `#` or `##`',async()=>{
 for(const [was,now] of [['## Coming up','## The spring edition'],['# Next','# Aurora'],['  ## Next ##','## Aurora']] as const){
  const base=`${was}\n\n- One.\n- Two.\n\n${was.trim().split(' ')[0]} Before\n\n- Old.\n`,ours=swap(base,'- Two.\n',`- Two.\n${note}`),theirs=swap(base,was,now);
  expect(merge3(base,ours,theirs,labels).conflicts).toBe(0);
  expect((await changed('CHANGELOG.md',base,ours,theirs)).conflicts).toEqual([{path:'CHANGELOG.md',what:'sections'}]);
 }
 // The `#` above a `##` that stays.
 const base='# Next\n\n## Fixed\n\n- One.\n- Two.\n\n# Before\n\n## Fixed\n\n- Old.\n';
 expect((await changed('CHANGELOG.md',base,swap(base,'- Two.\n',`- Two.\n${note}`),swap(base,'# Next','# Aurora'))).conflicts).toHaveLength(1);
 // An edit of a line that is released now, and one taken out of it.
 expect((await changed('CHANGELOG.md',small,swap(small,'- Two.','- Two, better.'),cut)).conflicts).toHaveLength(1);
 expect((await changed('CHANGELOG.md',small,swap(small,'- Two.\n',''),cut)).conflicts).toHaveLength(1);
});

test('a section both sides newly add is a conflict, at other places and with the same text too; one under another `#` is not the same',async()=>{
 const base='# Log\n\n## B\n\n- b\n- bb\n\n## A\n\n- a\n',ours=swap(base,'\n## B\n','\n## New\n\n- ours\n\n## B\n'),theirs=base+'\n## New\n\n- theirs\n';
 expect(merge3(base,ours,theirs,labels).conflicts).toBe(0);
 expect((await changed('CHANGELOG.md',base,ours,theirs)).conflicts).toEqual([{path:'CHANGELOG.md',what:'sections'}]);
 // Both released it under the same name, and the draft says more.
 const both=swap(small,'## Unreleased','## 1.1');
 const m=await changed('CHANGELOG.md',small,swap(both,'- Two.\n',`- Two.\n${note}`),both);
 expect(m.conflicts).toHaveLength(1);
 expect(await after(m.patch,'CHANGELOG.md',both)).toBe(swap(both,'## 1.1\n',block('## 1.1\n','## 1.1\n')).replace('- Two.\n',`- Two.\n${note}`));
 // The very same change is no conflict: nothing of the draft's is left to place.
 expect(await changed('CHANGELOG.md',small,both,both)).toEqual({patch:'',conflicts:[]});
 const tops='# Two\n\n- b\n- bb\n\n# One\n\n- a\n';
 expect((await changed('CHANGELOG.md',tops,swap(tops,'- b\n','- b\n\n## Fixed\n\n- x\n\n'),tops+'\n## Fixed\n\n- y\n')).conflicts).toEqual([]);
});

test('what stays a clean merge: one side only, the same heading, ### headings, headings in fenced examples, any other file',async()=>{
 const under=swap(small,'- Two.\n',`- Two.\n${note}`),clean=async(base:string,ours:string,theirs:string,path='CHANGELOG.md')=>{
  const m=await changed(path,base,ours,theirs);
  expect(m.conflicts).toEqual([]);
  expect(await after(m.patch,path,theirs)).toBe(merge3(base,ours,theirs,labels).text);
 };
 // Only the draft changed it, or only the base did (the draft changes another file).
 await clean(small,under,small);
 const other=filePatch('a.c',file('1\n'),file('2\n'));
 expect(await mergePatch(other,reader({'a.c':'1\n','CHANGELOG.md':small}),reader({'a.c':'1\n','CHANGELOG.md':cut}),labels)).toEqual({patch:other,conflicts:[]});
 // Two notes at different places under one heading, and a release cut elsewhere in the file.
 await clean(small,under,swap(small,'- One.\n','- Zero.\n- One.\n'));
 await clean(small,swap(small,'- Old.\n','- Old.\n- Forgotten.\n'),cut);
 // A section only one side adds, the other's note beside it.
 await clean(small,swap(small,'\n## 1.0\n',`\n## Security\n\n${note}\n## 1.0\n`),swap(small,'- One.\n','- Zero.\n- One.\n'));
 // Subheadings are part of their section.
 const sub='# Log\n\n## Next\n\n### Fixed\n\n- One.\n- Two.\n\n## 1.0\n\n- Old.\n';
 await clean(sub,swap(sub,'- Two.\n',`- Two.\n${note}`),swap(sub,'### Fixed','### Repaired'));
 // A heading shown in an example, in either kind of fence, one of them inside a longer one and one inside a list.
 for(const [open,close] of [['```md','```'],['~~~','~~~'],['````\n```','```\n````'],['  ```','  ```']] as const){
  const pad=open.startsWith(' ')?'  ':'',shown=`# Log\n\n## Next\n\n- One, as in\n${open}\n${pad}## Unreleased\n${close}\n- Two.\n\n## 1.0\n\n- Old.\n`;
  await clean(shown,swap(shown,'- Two.\n',`- Two.\n${note}`),swap(shown,'## Unreleased','## 1.1'));
  // Both show the same new heading in an example of their own.
  await clean(shown,swap(shown,'- Two.\n',`- Two.\n${open}\n${pad}## 9\n${close}\n`),shown+`\n${open}\n${pad}## 9\n${close}\n`);
 }
 // A fence that is closed: headings after it count again.
 const closed='# Log\n\n```\n## 9\n```\n\n## Next\n\n- One.\n- Two.\n';
 expect((await changed('CHANGELOG.md',closed,closed+note,swap(closed,'## Next','## 1.1'))).conflicts).toHaveLength(1);
 // Another file, whatever its name, is merged by lines alone.
 for(const path of ['docs/CHANGELOG.md','packages/a/CHANGELOG.md','NEWS.md','README.md','changelog.md'])await clean(small,under,cut,path);
});

test('a fence opened on a list line is one: headings in it are none, and those after it count, however it ends',async()=>{
 const base=(fence:string)=>`# Log\n\n${fence}\n\n## Next\n\n- One.\n- Two.\n\n## 1.0\n\n- Old.\n`;
 for(const fence of [
  '- ```md\n  ## Example\n  ```','1. ```sh\n   ls\n   ```','10. ~~~\n    ## Example\n    ~~~','  * ```\n    x\n      ```','- 1) ````md\n     ```\n     ## Example\n     ````','-\t```\n\tx\n\t```',
  // Closed at the margin, or by the end of its list item.
  '- ```md\n  ## Example\n```','- ```md\n  ## Example\n\n- Next item.','- ```md\n  ## Example\n\nText.',
 ]){
  const text=base(fence);
  // A release after it is seen, and a note under a heading that stays is clean.
  expect((await changed('CHANGELOG.md',text,swap(text,'- Two.\n',`- Two.\n${note}`),swap(text,'## Next','## 1.1'))).conflicts).toEqual([{path:'CHANGELOG.md',what:'sections'}]);
  expect((await changed('CHANGELOG.md',text,swap(text,'- Two.\n',`- Two.\n${note}`),text+'- Older.\n')).conflicts).toEqual([]);
  // One in the draft's own section: an example is no section, and the release above it is seen past it.
  const shown=`# Log\n\n## Next\n\n- One.\n\n${fence}\n\n- Two.\n\n## 1.0\n\n- Old.\n`,ours=swap(shown,'- Two.\n',`- Two.\n${note}`);
  expect((await changed('CHANGELOG.md',shown,ours,swap(shown,'## Next','## 1.1'))).conflicts).toHaveLength(1);
  if(fence.includes('## Example'))expect((await changed('CHANGELOG.md',shown,ours,swap(shown,'## Example','## Other'))).conflicts).toEqual([]);
 }
 // Not a fence: inline code on a list line.
 const inline=base('- ```a``` and more');
 expect((await changed('CHANGELOG.md',inline,swap(inline,'- Two.\n',`- Two.\n${note}`),swap(inline,'## Next','## 1.1'))).conflicts).toHaveLength(1);
});

test('the changelog at a head merged with its base by GitHub: wrong while it is just that merge, a person\'s once changed',async()=>{
 const at=(s:string)=>reader({'CHANGELOG.md':s}),under=swap(small,'- Two.\n',`- Two.\n${note}`),patch=filePatch('CHANGELOG.md',file(small),file(under));
 const silent=merge3(small,under,cut,labels).text,right=swap(cut,'## 1.1\n',`## Unreleased\n\n${note}\n## 1.1\n`);
 const wrong=(head:string,merged:string,next:string,p=patch)=>changelogWrong({head:at(head),merged:at(merged),next:at(next),patch:p,base:at(small)});
 // Not merged with the release yet; merged silently; put right by hand; the draft never touched the changelog.
 expect(await wrong(under,small,cut)).toBe(true);
 expect(await wrong(silent,cut,cut)).toBe(true);
 expect(await wrong(right,cut,cut)).toBe(false);
 expect(await wrong(cut,cut,cut,filePatch('a.c',file('1\n'),file('2\n')))).toBe(false);
 expect(await wrong(under,small,small)).toBe(false);
 // No changelog there.
 expect(await changelogWrong({head:reader({}),merged:reader({}),next:reader({}),patch,base:at(small)})).toBe(false);
});
