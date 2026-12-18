import {test,expect} from 'bun:test';
import {LEAD_WIRE} from '../shared/bus';
import {fakeGitHub,give,startHub,type StartedHub} from './testing';

// A merge into the default branch that changes files an open draft changes too is told to the lead in the draft's
// issue room, once per merge (HUB.md, Drafts behind a merge); a merge into another branch, or of other files, is not.

const repo='octo/project',user={id:42,login:'maintainer'},erin={id:5,login:'erin'};
const events=(h:StartedHub,type:string)=>h.db.find<{subject:string,data:string}>('event',{type},{order:'seq',cols:['subject','data']}).map(e=>({subject:e.subject,...JSON.parse(e.data)}));
const diff=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;

test('a merge into the default branch that changes a draft\'s files is told to the lead, once; other merges are not',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n','src/b.ts':'export const b=1;\n'}});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user});
 const h=await startHub({fake:gh});
 try{
  await h.hub.start();
  await give(h,repo,6,'fix');
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  const a=await c.next('task.assign');
  await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Fixed the bound.\nSCOPE: fix',patch:diff('src/a.ts','export const a=1;','export const a=2;')});
  await h.hub.publish.idle();
  // A person's pull requests: one merged into main that changes src/a.ts, one into main of other files, one into a feature branch of src/a.ts.
  const merged=(number:number,file:string,base='main')=>{
   gh.items.get(repo)!.push({number,title:`Change ${number}`,labels:[],user:erin,pr:{head:String(number).repeat(40).slice(0,40),headRef:`p${number}`,base,merged:true},state:'closed'});
   gh.files.set(`${repo}#${number}`,[{filename:file,status:'modified',additions:1,deletions:1}]);
  };
  merged(40,'src/a.ts');merged(41,'src/b.ts');merged(42,'src/a.ts','feature');
  for(const n of [40,41,42])await h.webhook('pull_request',gh.payload('closed',repo,n));
  await h.hub.behind.idle();
  expect(events(h,'draft.behind')).toEqual([expect.objectContaining({subject:`${repo}#6`,repo,number:6,merged:{repo,number:40},files:['src/a.ts']})]);
  const note=events(h,'room.message').filter(e=>e.subject==='#octo/project/6'&&e.for===LEAD_WIRE).at(-1)!;
  expect(note.text).toContain('#40 was merged into main and changes src/a.ts');
  expect(note.mentions).toEqual(['lead']);
  // Told once per merge.
  await h.webhook('pull_request',gh.payload('closed',repo,40));
  await h.hub.behind.idle();
  expect(events(h,'draft.behind')).toHaveLength(1);
  // Nothing was written to GitHub.
  expect(gh.calls.filter(x=>/^(POST|PUT|PATCH|DELETE) \/repos\//.test(x))).toEqual([]);
 }finally{await h.stop()}
});
