import {expect,test} from 'bun:test';
import {rayFooter,squashHistory} from './live-squash';
import {squashMessage} from './squash';

// RayforceDB/rayforce#3324, e1c35fda and 582d0cd1 verbatim.
const published=`fix: Keyless count(take): adding k: 7 changes effectful nonaggregate eval from four calls to one and changes the result

Kinetic fix task 4398, written by volunteer coding agents.

Fixes #3311.
BREAKING CHANGE: Inside select, an eval of quoted code nested in an aggregate's argument (not the argument itself) that calls no aggregate now runs once over the kept rows, alone as beside k: 7, and not over no rows: (count (take w (+ 0 (eval (quote (do (set n (+ n 1)) 0)))))) is 0 with n+1, not 4 with n+4; its sum raised type and is now 11. To run code once per row put it in a projection, (+ 0 E); to count rows count a column, (count w).
Co-authored-by: ser-vasilich <23247647+ser-vasilich@users.noreply.github.com>`;
const prose=`Scope the empty-input migration to aggregates written as outputs

The #3311 migration applies when the aggregate is the output. Under outer arithmetic, quoted and parsed bounds still run once even over no rows. Pin the call counts separately from the result.`;
const title=published.split('\n')[0]!,footer=published.split('\n\n').at(-1)!;
const restored='Restore footer\n\n'+footer;
const tail='\n\n---\n\nCo-authored-by: Extra <1+Extra@users.noreply.github.com>\n\nSigned-off-by: Example <x@example.org>';

test('release_notes.breaking at 582d0cd1 sees 1, 0, 1, even below credit-only paragraphs',()=>{
 for(const suffix of ['',tail,'\n\n-----\nReviewed-by: A <a@example.org>']){
  const read=(messages:string[])=>rayFooter(squashMessage(title,messages).message+suffix);
  const controls=[[published],[published,prose],[published,prose,restored]].map(read);
  expect(controls.map(c=>c.notes.length)).toEqual([1,0,1]);
  expect(controls[2]).toEqual(controls[0]);
  expect(controls[0].credits).toHaveLength(1);
 }
});

test('release_notes.message_end removes fenced blocks and respects trailer continuations and separators',()=>{
 for(const fence of ['```','~~~~']){
  expect(rayFooter('prose\n\n  '+fence+'txt\n'+footer+'\n'+fence).notes).toEqual([]);
  expect(rayFooter('prose\n\n'+fence+'\n'+fence.slice(1)+'\n'+footer).notes).toEqual([]);
  expect(rayFooter(published+'\n'+fence+'\nBREAKING CHANGE: sample\n'+fence+tail).notes).toEqual(rayFooter(published).notes);
 }
 expect(rayFooter(published+tail+'\nadditional prose').notes).toEqual([]);
 expect(rayFooter('BREAKING CHANGE: original\nchanged\nSigned-off-by: A').notes).toEqual(['original changed']);
 expect(rayFooter('text\n'.repeat(4)+'BREAKING CHANGE: sample').notes).toEqual([]);
});

test('ordered evidence through 250 commits, including mixed pages and a last-moment push',async()=>{
 const sha=(i:number)=>i.toString(16).padStart(40,'0');
 const commits=Array.from({length:250},(_,i)=>({sha:sha(i+1),commit:{message:'Change '+i},parents:[{sha:sha(i)}]}));
 const pr={head:{sha:sha(250)},commits:250,base:{ref:'dev'},state:'open',title,body:'Fixes #3311.'};
 const calls:string[]=[];
 let moved=false,next=false;
 const read=()=>squashHistory({async call(_,method,path){
  calls.push(method+' '+path);
  if(path==='/pulls/1')return {status:200,body:moved?{...pr,head:{sha:sha(251)}}:pr};
  const page=Number(path.split('page=').at(-1));
  return {status:200,body:commits.slice((page-1)*100,page*100),next:page<3||next};
 }},'RayforceDB/rayforce',1,pr);
 expect((await read()).messages).toEqual(commits.map(c=>c.commit.message));
 expect(calls).toEqual([1,2,3].map(p=>'GET /pulls/1/commits?per_page=100&page='+p).concat('GET /pulls/1'));
 moved=true;
 expect((await read()).why).toContain('changed');
 moved=false;next=true;
 expect((await read()).why).toContain('page 3');
 next=false;
 commits[100]!.parents=[{sha:sha(900)}];
 expect((await read()).why).toContain('ancestry');
 commits[100]!.sha=commits[99]!.sha;
 expect((await read()).why).toContain('duplicate');
});

for(const [name,parents] of [
 ['ordered merge',[[0],[1],[1,2]]],
 ['child before parent',[[2],[0],[1,2]]],
 ['missing parent SHA',[[0],[1],[1,2,null]]],
 ['invalid parent SHA',[[0],[1],[1,2,-1]]],
 ['cycle',[[2],[1],[2]]],
 ['self parent',[[0],[1],[2,3]]],
] as const)test(`commit ancestry: ${name}`,async()=>{
 const sha=(n:number)=>String(n).repeat(40);
 const commits=parents.map((from,i)=>({sha:sha(i+1),commit:{message:'Change '+i},
  parents:from.map(n=>n===null?{}:{sha:sha(n)})}));
 const pr={head:{sha:sha(3)},commits:3,base:{ref:'dev'},state:'open',title,body:null};
 const result=await squashHistory({async call(_,method,path){
  return {status:200,body:path==='/pulls/1'?pr:commits};
 }},'RayforceDB/rayforce',1,pr);
 if(name==='ordered merge')expect(result.messages).toEqual(commits.map(c=>c.commit.message));
 else expect(result.why).toBeDefined();
});
