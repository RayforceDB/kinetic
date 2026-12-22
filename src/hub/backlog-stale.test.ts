import {test,expect} from 'bun:test';
import {fakeGitHub,give,startHub,type BusClient,type StartedHub} from './testing';

// A person's pull request just reviewed at its head is not asked for another review (backlog.ts; #160):
// the backlog's pr_status of it, read while the review ran, is not gone by once the review ended done,
// whether that read is younger than minMs (A), was under way when the review ended (B), or the pass's
// read budget is spent on others (C). A new head, a failed read and unrelated items stay as they were.
// minMs keeps its default (30 s): no read is due again by time within a test. Offline: a fake GitHub.

const repo='octo/project',A='a'.repeat(40),B='b'.repeat(40);
const erin={id:5,login:'erin'},frank={id:9,login:'frank'},gina={id:10,login:'gina'};
const events=(h:StartedHub,type:string)=>h.db.find<{data:string}>('event',{type},{order:'seq',cols:['data']}).map(e=>JSON.parse(e.data));
async function until(f:()=>boolean,ms=3000){const end=Date.now()+ms;while(!f()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(10)}}

// The clock: the hub's time, which a test may hold still (the same millisecond) or move on.
async function world(o:{reads?:number,idle?:boolean}={}){
 const clock={skew:0,fixed:null as number|null};
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 const h=await startHub({fake:gh,autofill:false,now:()=>clock.fixed??Date.now()+clock.skew,
  backlog:{refreshMs:3600_000,...o.reads!==undefined?{reads:o.reads}:{}},
  ...o.idle?{idle:{delayMs:10,quietMs:0,lowMs:50,graceMs:0}}:{}});
 for(const r of ['triage','fix','review'])h.hub.coord.defineRole(r,`The ${r} role.`);
 // The backlog's pr_status reads, by pull request (pr_status's own refreshes on webhooks are not counted), and
 // a barrier: the next read of a pull request has its status (GitHub and the hub's tasks read) but waits to return it.
 const got=new Map<number,number>(),get=h.hub.prs.get,gates:{n:number,arrive:()=>void,wait:Promise<void>}[]=[];
 h.hub.prs.get=async(r,n,fresh)=>{
  got.set(n,(got.get(n)??0)+1);
  const s=await get(r,n,fresh),i=gates.findIndex(g=>g.n===n);
  if(i>=0){const g=gates.splice(i,1)[0]!;g.arrive();await g.wait}
  return s;
 };
 const hold=(n:number)=>{let arrive!:()=>void,release!:()=>void;const reached=new Promise<void>(r=>{arrive=r});gates.push({n,arrive,wait:new Promise<void>(r=>{release=r})});return {reached,release}};
 return {gh,h,clock,hold,reads:(n:number)=>got.get(n)??0};
}
const person=(gh:ReturnType<typeof fakeGitHub>,number:number,user:{id:number,login:string},head:string)=>
 gh.items.get(repo)!.push({number,title:`Change ${number}`,labels:[],user,pr:{head,headRef:`feature-${number}`}});
const issue=(gh:ReturnType<typeof fakeGitHub>,number:number)=>gh.items.get(repo)!.push({number,title:`Issue ${number}`,labels:[],user:erin});
const report=(h:StartedHub)=>h.hub.backlog.report({accounted:true});
const of=(b:Awaited<ReturnType<typeof report>>,n:number)=>({entry:b.entries.find(e=>e.number===n)??null,account:b.accounted!.find(a=>a.number===n)??null});
const approve=(c:BusClient,a:{task:number,attempt:number})=>c.request('task.done',{task:a.task,attempt:a.attempt,output:'Read it.\nRAN: bun test\nVERDICT: approve',patch:''});
// A review of #n given and running on the node, with the backlog's pr_status of #n read meanwhile.
async function running(h:StartedHub,c:BusClient,n:number){
 await give(h,repo,n,'review');
 const a=await c.next('task.assign');
 expect(a.number).toBe(n);
 return a;
}

test('A: a review just done at the head, its status read while it ran and younger than minMs: no review entry, and hub.underused never names it',async()=>{
 const {gh,h,reads}=await world({idle:true});
 try{
  person(gh,7,frank,A);issue(gh,1);
  await h.hub.start();
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  // Slots to spare: every entry could be assigned, so hub.underused would name a review of #7 if it were one.
  await c.request('ready',{agents:3,projects:'all'});
  const a=await running(h,c,7);
  const b0=await report(h);
  expect(of(b0,7).account).toMatchObject({reason:'in-flight'});
  expect(of(b0,1).entry).toMatchObject({step:'triage'});
  const reads0=reads(7),seen=events(h,'hub.underused').length;
  await approve(c,a);
  // Its slot is free again: the capacity watch reads the backlog and tells the lead what all three could take.
  await until(()=>events(h,'hub.underused').slice(seen).some(e=>e.free===3));
  const told=events(h,'hub.underused').slice(seen);
  expect(told.flatMap(e=>e.top).filter((t:any)=>t.number===7)).toEqual([]);
  expect(told.some(e=>e.top.some((t:any)=>t.number===1))).toBe(true);
  const b=await report(h);
  expect(of(b,7).entry).toBeNull();
  expect(of(b,7).account).toMatchObject({reason:'reviewed'});
  expect(of(b,7).account!.detail).toContain(`read it at its head ${A.slice(0,12)}`);
  expect(reads(7)).toBeGreaterThan(reads0);
  // The unrelated issue stays listed through it.
  expect(of(b,1).entry).toMatchObject({step:'triage'});
  expect(events(h,'hub.underused').slice(seen).flatMap(e=>e.top).filter((t:any)=>t.number===7)).toEqual([]);
 }finally{await h.stop()}
});

test('B: task.done while the backlog reads the pull request: the next pass reads it again, no webhook or pr.status needed; a mark made during a read in the same millisecond is kept',async()=>{
 const {gh,h,clock,hold,reads}=await world();
 try{
  person(gh,7,frank,A);issue(gh,1);
  await h.hub.start();
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  const a=await running(h,c,7);
  // The pass's read of #7 is under way (its tasks read, GitHub's reviews not yet) when the review ends.
  const held=hold(7);
  const pass=report(h);
  await held.reached;
  await approve(c,a);
  held.release();
  const b1=await pass;
  // That read began before the review ended: nothing is taken from it.
  expect(of(b1,7).entry).toBeNull();
  expect(of(b1,7).account).toMatchObject({reason:'status-pending'});
  expect(of(b1,7).account!.detail).toContain(`task ${a.task} ended`);
  expect(of(b1,1).entry).toMatchObject({step:'triage'});
  // The next pass reads it again (minMs has not passed; no webhook came) and finds the review at its head.
  const webhooks=events(h,'item.updated').length+events(h,'item.reviewed').length;
  const reads1=reads(7);
  const b2=await report(h);
  expect(reads(7)).toBe(reads1+1);
  expect(of(b2,7).entry).toBeNull();
  expect(of(b2,7).account).toMatchObject({reason:'reviewed'});
  expect(of(b2,1).entry).toMatchObject({step:'triage'});
  expect(events(h,'item.updated').length+events(h,'item.reviewed').length).toBe(webhooks);
  // Read again only once for it: a third pass goes by that read.
  await report(h);
  expect(reads(7)).toBe(reads1+1);

  // A webhook that says #7 changed while a read of it is under way, all in one millisecond: the mark outlives
  // that read, so once minMs has passed it is read again.
  await h.webhook('pull_request',gh.payload('labeled',repo,7,{sender:frank}));
  clock.fixed=Date.now()+clock.skew+60_000;
  const held2=hold(7);
  const pass2=report(h);
  await held2.reached;
  await h.webhook('pull_request',gh.payload('edited',repo,7,{sender:frank}));
  held2.release();
  await pass2;
  const reads2=reads(7);
  await report(h);
  expect(reads(7)).toBe(reads2);
  clock.fixed+=30_000;
  await report(h);
  expect(reads(7)).toBe(reads2+1);
 }finally{await h.stop()}
});

test('C: the read budget spent: a pull request whose review just ended is read first, or accounted status-pending, never a review entry',async()=>{
 const {gh,h,reads}=await world({reads:1});
 try{
  person(gh,7,frank,A);person(gh,9,gina,A);person(gh,8,erin,B);issue(gh,1);
  await h.hub.start();
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:2,projects:'all'});
  const a7=await running(h,c,7),a9=await running(h,c,9);
  // One read per pass: #7, then #9, are read while their reviews run.
  await report(h);await report(h);
  expect(reads(7)).toBe(1);expect(reads(9)).toBe(1);
  // #8 was worked on long ago and never read: older than any read.
  h.db.insert('task',{repo,kind:'pr',number:8,ref:A,role:'review',title:'t',state:'done',created_at:Date.parse('2026-10-01T00:00:00Z'),ended_at:Date.parse('2026-10-01T00:00:00Z'),output:'Looked.'});
  await approve(c,a7);await approve(c,a9);
  // Pass 1: one read, for one of the two just reviewed; the other waits as status-pending, and so does #8.
  const b1=await report(h);
  for(const n of [7,9,8])expect(of(b1,n).entry).toBeNull();
  expect(reads(8)).toBe(0);
  const first=reads(7)===2?7:9,second=first===7?9:7;
  expect(reads(first)).toBe(2);expect(reads(second)).toBe(1);
  expect(of(b1,first).account).toMatchObject({reason:'reviewed'});
  expect(of(b1,second).account).toMatchObject({reason:'status-pending'});
  expect(of(b1,8).account).toMatchObject({reason:'status-pending'});
  expect(of(b1,1).entry).toMatchObject({step:'triage'});
  // Pass 2: the other one; pass 3: #8, which was never starved.
  const b2=await report(h);
  expect(of(b2,second).account).toMatchObject({reason:'reviewed'});
  expect(of(b2,second).entry).toBeNull();
  const b3=await report(h);
  expect(reads(8)).toBe(1);
  expect(of(b3,8).entry).toMatchObject({step:'review'});
  expect(of(b3,1).entry).toMatchObject({step:'triage'});
 }finally{await h.stop()}
});

test('D: a new head after the approval is listed for review once read; a failed read stays status-pending with its error',async()=>{
 const {gh,h,clock,hold,reads}=await world();
 try{
  person(gh,7,frank,A);issue(gh,1);
  await h.hub.start();
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  const a=await running(h,c,7);
  await report(h);
  // The review ends, and the read after it fails: what was read before is not gone by, and the error shows.
  gh.limits.fail={call:`GET /repos/${repo}/pulls/7`,status:500,times:100};
  await approve(c,a);
  const b1=await report(h);
  expect(of(b1,7).entry).toBeNull();
  expect(of(b1,7).account).toMatchObject({reason:'status-pending'});
  expect(of(b1,7).account!.detail).toMatch(/the read since failed \(.+\)/);
  expect(of(b1,1).entry).toMatchObject({step:'triage'});
  expect(of(await report(h),7).account).toMatchObject({reason:'status-pending'});
  gh.limits.fail=undefined;
  clock.skew+=31_000;
  const b2=await report(h);
  expect(of(b2,7).account).toMatchObject({reason:'reviewed'});
  // frank pushes a new head: once it is read, #7 is listed for a review of it.
  gh.items.get(repo)!.find(i=>i.number===7)!.pr!.head=B;
  await h.webhook('pull_request',gh.payload('synchronize',repo,7,{sender:frank}));
  clock.skew+=31_000;
  const b3=await report(h);
  expect(of(b3,7).entry).toMatchObject({step:'review',courtesy:true});
  expect(of(b3,7).entry!.why).toContain(`was at ${A.slice(0,12)}, its head is ${B.slice(0,12)} now`);
  expect(of(b3,1).entry).toMatchObject({step:'triage'});
 }finally{await h.stop()}
});
