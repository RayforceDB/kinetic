import {test,expect} from 'bun:test';
import {inTurns,type Load} from './share';
import {createToken} from './tokens';
import {fakeGitHub,startHub,type StartedHub} from './testing';

// Which project a free slot takes work from (share.ts): the one with the least running for its importance.

const A='octo/alpha',Z='octo/zeta',erin={id:5,login:'erin'};
async function until(ok:()=>boolean,ms=8000){const end=Date.now()+ms;while(!ok()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(10)}}
const load=(n:Record<string,number>,w:Record<string,number>={}):Load=>({of:r=>(n[r]??0)/(w[r]??1),take:r=>{n[r]=(n[r]??0)+1}});
const drain=(items:{repo:string,id:number}[],l:Load)=>{const out:string[]=[];for(const i of inTurns(items,l,(a,b)=>a.id-b.id)){out.push(`${i.repo}${i.id}`);l.take(i.repo)}return out};
const many=(repo:string,ids:number[])=>ids.map(id=>({repo,id}));

test('slots go to the least loaded project, evened out by importance; a project alone gets them all',()=>{
 const items=[...many('a',[1,2,3,4]),...many('z',[5,6,7,8])];
 expect(drain(items,load({a:2}))).toEqual(['z5','z6','a1','z7','a2','z8','a3','a4']);
 expect(drain(items,load({},{z:2})).slice(0,6)).toEqual(['a1','z5','z6','a2','z7','z8']);
 expect(drain(many('a',[1,2,3]),load({a:9,z:0}))).toEqual(['a1','a2','a3']);
});

async function world(o:{fillWaitMs?:number}={}){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:A});gh.addRepo(9,{id:101,full_name:Z});
 const h=await startHub({fake:gh,autofill:true,backlog:{refreshMs:0,minMs:0},idle:{delayMs:5,quietMs:0,lowMs:0,askMs:0,leadWaitMs:60_000,graceMs:60_000,...o}});
 h.hub.coord.defineRole('triage','The triage role.');
 const token=createToken(h.db,'lead',Date.now(),'lead'),lead=await h.connect(token);
 await lead.request('subscribe',{topics:['capacity']});
 const issue=(repo:string,number:number)=>gh.items.get(repo)!.push({number,title:`Crash ${number}`,labels:[],user:erin});
 return {h,token,issue};
}
const running=(h:StartedHub,repo:string)=>h.db.count('task',{repo,state:'assigned'});
async function node(h:StartedHub,agents:number){const c=await h.connect(h.pairNode({login:'alice',id:7}));await c.request('ready',{agents,projects:'all'});return c}

test('free agents take the backlog of both projects, not the first by name; importance gives the greater share; the lead is not asked',async()=>{
 const {h,issue}=await world({fillWaitMs:0});
 try{
  for(let n=1;n<=6;n++){issue(A,n);issue(Z,n)}
  await h.hub.start();
  h.hub.settings.apply(Z,{importance:'high'});
  await node(h,6);
  await until(()=>h.db.count('task',{state:'assigned'})===6);
  expect([running(h,A),running(h,Z)]).toEqual([2,4]);
  expect(h.db.find('event',{type:'hub.underused'})).toEqual([]);
 }finally{await h.stop()}
});

test('queued tasks: a project with work running lets the other go first, though its tasks are older; priority comes before both',async()=>{
 const {h,token,issue}=await world();
 try{
  for(let n=1;n<=4;n++)issue(A,n);
  issue(Z,1);issue(Z,2);
  await h.hub.start();
  for(const [repo,number] of [[A,1],[A,2],[A,3],[Z,1],[Z,2]] as const)await h.tool(token,'item_give',{repo,number,role:'triage',why:'Asked by erin.'});
  await h.tool(token,'item_give',{repo:A,number:4,role:'triage',why:'Asked by erin.',priority:5});
  await node(h,3);
  await until(()=>h.db.count('task',{state:'assigned'})===3);
  expect(h.db.find<{repo:string,number:number}>('task',{state:'assigned'},{cols:['repo','number']}).map(t=>`${t.repo}#${t.number}`).sort()).toEqual([`${A}#1`,`${A}#4`,`${Z}#1`]);
 }finally{await h.stop()}
});

test('importance is low, normal or high; anything else is refused',async()=>{
 const {h}=await world();
 try{
  await h.hub.start();
  expect(h.hub.settings.get(A).importance).toBe('normal');
  expect(h.hub.settings.apply(A,{importance:'low'}).settings.importance).toBe('low');
  expect(()=>h.hub.settings.apply(A,{importance:'huge'})).toThrow('importance is low, normal or high');
 }finally{await h.stop()}
});
