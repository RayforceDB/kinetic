import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {dependsOn} from './prs';
import {fakeGitHub,startHub,type StartedHub} from './testing';

// The list after "Depends on" and its kin goes on after a serial comma (#243): "#21, #22, and #26" names all
// three, so an open #26 blocks an automatic merge. Prose after the list still ends it, and a bulleted list is
// not read.

test('dependsOn: a comma, "and" and ", and" each go on with the list (#243)',()=>{
 expect(dependsOn('Depends on #1, #2, and #3',9)).toEqual([1,2,3]);
 expect(dependsOn('Depends on #1, #2 and #3',9)).toEqual([1,2,3]);
 expect(dependsOn('Depends on #1 and #2, and #3, #4 #5,and #6',9)).toEqual([1,2,3,4,5,6]);
 // In order, once each, never itself.
 expect(dependsOn('Depends on #3, #9, #1, and #3',9)).toEqual([3,1]);
 expect(dependsOn('Blocked by: #4, #5, and #6. Requires #7, #8, and #9',9)).toEqual([4,5,6,7,8]);
});

test('dependsOn: prose after the list ends it (#243)',()=>{
 for(const body of ['Depends on #1, #2, and see #3','Depends on #1, #2, and unrelated #3','Depends on #1, #2. And #3 is unrelated',
  'Depends on #1, #2, andrew #3','Depends on #1, #2, and\n\nthen #3','Depends on #1, #2, and, #3'])
  expect(dependsOn(body,9)).toEqual([1,2]);
 expect(dependsOn('See #1, #2, and #3',9)).toEqual([]);
});

test('dependsOn: a bulleted, numbered or checkbox list after the phrase is not read (#243)',()=>{
 expect(dependsOn('Depends on:\n- #1\n- #2\n- #3',9)).toEqual([]);
 expect(dependsOn('Depends on:\n1. #1\n2. #2',9)).toEqual([]);
 expect(dependsOn('Depends on:\n- [ ] #1\n- [x] #2',9)).toEqual([]);
});

test('dependsOn: six serial-comma names parse to all six (#243)',()=>{
 expect(dependsOn('Depends on #21, #22, #23, #24, #25, and #26',9)).toEqual([21,22,23,24,25,26]);
});

// ---- Merge readiness and automatic merge ----

const repo='octo/project',n=40,head='a'.repeat(40);
const sha=(x:number)=>String(x).padStart(2,'0').repeat(20);

async function world(body:string,deps:number[],open:number[],extra:{base?:string,stacked?:number}={}){
 const gh=fakeGitHub(),user={id:42,login:'maintainer'};
 gh.addRepo(9,{id:100,full_name:repo,default_branch:'main'});
 gh.items.get(repo)!.push({number:n,title:'Fix #6',body,labels:[],user:{id:99,login:'kinetic[bot]'},pr:{head,headRef:'kinetic/task-77',mergeableState:'clean',...extra.base?{base:extra.base}:{}}});
 for(const d of deps)gh.items.get(repo)!.push({number:d,title:`Change ${d}`,labels:[],user,
  pr:{head:sha(d),headRef:d===extra.stacked?extra.base!:`branch-${d}`,...open.includes(d)?{}:{merged:true}},...open.includes(d)?{}:{state:'closed' as const}});
 gh.checkRuns.set(head,[{name:'ci',status:'completed',conclusion:'success'}]);
 const h:StartedHub=await startHub({fake:gh,operators:['boss'],prStatus:{delayMs:0}});
 await h.hub.start();
 const op=createToken(h.db,'ops',Date.now(),'operator');
 const item=(x:number)=>gh.items.get(repo)!.find(i=>i.number===x)!;
 const w={gh,h,op,
  merges:()=>gh.calls.filter(c=>c.startsWith(`PUT /repos/${repo}/pulls/${n}/merge`)).length,
  async idle(){for(let i=0;i<3;i++){await Bun.sleep(5);await h.hub.prs.idle();await h.hub.pipeline.idle()}},
  async merge(x:number){
   item(x).state='closed';item(x).pr!.merged=true;
   expect((await h.webhook('pull_request',gh.payload('closed',repo,x))).ok).toBe(true);
   await w.idle();
  },
  // The prerequisites one fresh status read looked up.
  async lookups(){
   const from=gh.calls.length;
   const s=await h.hub.prs.get(repo,n,true);
   const looked=new Set(gh.calls.slice(from).map(c=>/^GET \/repos\/octo\/project\/(?:pulls|issues)\/(\d+)$/.exec(c.split('?')[0]!)?.[1]).filter(Boolean).map(Number));
   looked.delete(n);
   return {s,looked:[...looked]};
  },
 };
 await h.tool(op,'project_set',{repo,automerge:'kinetic'});
 return w;
}
const run=(name:string,setup:Parameters<typeof world>,f:(w:Awaited<ReturnType<typeof world>>)=>Promise<void>)=>test(name,async()=>{
 const w=await world(...setup);
 try{await f(w)}finally{await w.h.stop()}
});

run('automerge: "Depends on #21, #22, and #26" waits for an open #26, and merges once after it (#243)',
 ['Depends on #21, #22, and #26',[21,22,26],[26]],async w=>{
  await w.h.hub.prs.check(repo,n);
  await w.idle();
  const s=await w.h.hub.prs.get(repo,n,true);
  expect(s.depends_on.map(d=>[d.number,d.state])).toEqual([[21,'merged'],[22,'merged'],[26,'open']]);
  expect(s.ready_to_merge).toBe(false);
  expect(s.blockers).toEqual([{kind:'dependency',detail:'depends on #26 (named, open), not merged'}]);
  expect(w.merges()).toBe(0);
  await w.merge(26);
  expect(w.merges()).toBe(1);
  // Nothing after it merges again.
  await w.h.hub.prs.check(repo,n);
  await w.h.hub.pipeline.automerge(repo,n);
  await w.idle();
  expect(w.merges()).toBe(1);
 });

run('automerge: five serial-comma names with the fifth open are blocked on it (#243)',
 ['Depends on #21, #22, #23, #24, and #25',[21,22,23,24,25],[25]],async w=>{
  await w.h.hub.prs.check(repo,n);
  await w.idle();
  const s=await w.h.hub.prs.get(repo,n,true);
  expect(s.blockers).toEqual([{kind:'dependency',detail:'depends on #25 (named, open), not merged'}]);
  expect(w.merges()).toBe(0);
  await w.merge(25);
  expect(w.merges()).toBe(1);
 });

run('pr_status: six serial-comma names and a stacked base look up at most five named and the base (#243)',
 ['Depends on #21, #22, #23, #24, #25, and #26',[21,22,23,24,25,26,7],[7],{base:'kinetic/task-7',stacked:7}],async w=>{
  const {s,looked}=await w.lookups();
  expect(s.depends_on.map(d=>d.number)).toEqual([21,22,23,24,25,7]);
  expect(looked.sort((a,b)=>a-b)).toEqual([7,21,22,23,24,25]);
 });

run('automerge: a sixth serial-comma name is not looked up and blocks (#243, #241)',
 ['Depends on #21, #22, #23, #24, #25, and #26',[21,22,23,24,25,26],[26]],async w=>{
  await w.h.hub.prs.check(repo,n);
  await w.idle();
  const {s,looked}=await w.lookups();
  expect(looked.sort((a,b)=>a-b)).toEqual([21,22,23,24,25]);
  expect(s.ready_to_merge).toBe(false);
  expect(s.blockers.map(b=>b.kind)).toEqual(['dependency']);
  expect(s.blockers[0]!.detail).toContain('those not checked include #26,');
  expect(w.merges()).toBe(0);
 });
