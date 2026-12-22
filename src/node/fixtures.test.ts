import {afterEach,beforeEach,expect,test} from 'bun:test';
import {lstatSync,mkdirSync,mkdtempSync,realpathSync,rmSync,statSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,relative,sep} from 'node:path';
import {fixtureDir} from './fixtures';

// Fixture state lives outside the checkout, so a test killed before its cleanup leaves nothing
// in git status or in the next workspace patch.
const checkout=realpathSync(join(import.meta.dir,'..','..'));
const previous=process.env.TMPDIR;
let parent:string;const made:string[]=[];
beforeEach(()=>{parent=mkdtempSync(join(realpathSync(tmpdir()),'kinetic-fixtures-'))});
afterEach(()=>{
 if(previous===undefined)delete process.env.TMPDIR;else process.env.TMPDIR=previous;
 for(const dir of made.splice(0))rmSync(dir,{recursive:true,force:true});
 rmSync(parent,{recursive:true,force:true});
});
function check(dir:string){
 made.push(dir);
 const rel=relative(checkout,dir);expect(rel==='..'||rel.startsWith(`..${sep}`)).toBe(true);
 let path='';
 for(const part of dir.split(sep).slice(1)){path+=sep+part;expect(lstatSync(path).isSymbolicLink()).toBe(false)}
 expect(realpathSync(dir)).toBe(dir);expect(statSync(dir).mode&0o777).toBe(0o700);
}
test('a fixture directory is private, outside the checkout and new on each call',()=>{
 process.env.TMPDIR=parent;
 const a=fixtureDir('kinetic-x-'),b=fixtureDir('kinetic-x-');
 for(const dir of [a,b]){check(dir);expect(dir.startsWith(parent+sep)).toBe(true)}
 expect(a).not.toBe(b);
});
test('a symlinked TMPDIR gives a directory with no symlinked component',()=>{
 mkdirSync(join(parent,'real'));symlinkSync(join(parent,'real'),join(parent,'link'));
 process.env.TMPDIR=join(parent,'link');
 const a=fixtureDir('kinetic-x-'),b=fixtureDir('kinetic-x-');
 for(const dir of [a,b]){check(dir);expect(dir.startsWith(join(parent,'real')+sep)).toBe(true)}
 expect(a).not.toBe(b);
});
test('a TMPDIR inside the checkout is refused rather than written to',()=>{
 for(const dir of [checkout,join(checkout,'src','node')]){
  process.env.TMPDIR=dir;expect(()=>made.push(fixtureDir('kinetic-x-'))).toThrow('inside the checkout');
 }
 expect(made).toEqual([]);
});
