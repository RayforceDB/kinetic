import {expect,test} from 'bun:test';
import {autofill} from './autofill';
import {fakeGitHub,startHub} from './testing';
import {createToken} from './tokens';

const repo='octo/project',number=22,review={repo,number,role:'review',why:'Review the head.'};
async function until(f:()=>boolean){const end=Date.now()+1500;while(!f()){if(Date.now()>end)throw Error("timed out");await Bun.sleep(5)}}
async function world(){
 const gh=fakeGitHub(),answer=gh.fetch;
 gh.addRepo(9,{id:100,full_name:repo});
 const pr={number,title:'Fix',labels:[],user:{id:77,login:'kinetic-hub[bot]'},pr:{head:'2'.repeat(40),headRef:'kinetic/task-3'},state:'open' as 'open'|'closed'};
 gh.items.get(repo)!.push(pr);
 const read={status:200,limited:false,count:0,endpoint:'issues',message:'private detail'};
 gh.fetch=(async(input:string,init:RequestInit={})=>{
  if(init.method==='GET'&&new URL(input).pathname===`/repos/${repo}/${read.endpoint}/${number}`){
   read.count++;
   if(read.status===0)throw Error('private detail');
   if(read.status!==200)return Response.json({message:read.message},{status:read.status,headers:read.limited?{'Retry-After':'60'}:{}});
  }
  return answer(input,init);
 }) as typeof gh.fetch;
 const h=await startHub({fake:gh,autofill:false,backlog:{refreshMs:0,minMs:0}});
 h.hub.coord.defineRole('review','Review this change.');
 const lead=createToken(h.db,'lead',Date.now(),'lead');
 await h.hub.start();
 return {h,lead,read,pr,writes:()=>gh.calls.filter(c=>/^(POST|PATCH|PUT|DELETE) \/repos\//.test(c))};
}

test('#447: item_get and item_give distinguish missing, closed, denied and unavailable reads',async()=>{
 const {h,lead,pr,read,writes}=await world();
 try{
  const give=()=>h.tool(lead,'item_give',{...review,note:'Review requested.'});
  for(const [status,limited,code,why] of [[0,false,'unavailable','GitHub unavailable'],[404,false,'not-found','No item'],[410,false,'not-found','No item'],[401,false,'denied','401'],[403,false,'denied','403'],[403,true,'unavailable','rate limited'],[429,false,'unavailable','rate limited'],[503,false,'unavailable','503']] as const){
   Object.assign(read,{status,limited});
   for(const run of [()=>h.hub.items.get(repo,number),()=>h.hub.items.give(repo,number,'review')]){
    const action=run();
    await expect(action).rejects.toMatchObject({code,message:expect.stringContaining(why)});
    await expect(action).rejects.not.toThrow('private detail');
   }
  }
  await expect(give()).rejects.toThrow('503');
  read.endpoint='pulls';
  read.status=403;read.message='private detail: secondary rate limit';
  await expect(give()).rejects.toThrow('403 (rate limited)');
  for(const status of [403,429,503]){
   read.status=status;
   const action=h.hub.items.get(repo,number);
   await expect(action).rejects.toMatchObject({code:'unavailable',message:expect.stringContaining(String(status))});
   await expect(action).rejects.not.toThrow('private detail');
  }
  read.status=200;
  expect(await h.hub.items.get(repo,number)).toMatchObject({head:{sha:pr.pr.head}});
  pr.state='closed';
  await expect(give()).rejects.toThrow('is closed');
  expect(h.db.find('task',{})).toHaveLength(0);
  expect(writes()).toEqual([]);
  pr.state='open';
  expect(await give()).toMatchObject({opened:true});
  expect(h.db.find('task',{})).toHaveLength(1);
  expect(writes()).toEqual([`POST /repos/${repo}/issues/${number}/comments`]);
 }finally{await h.stop()}
});

test('#447: auto-fill can review on the next eligible pass after an unavailable item read',async()=>{
 const {h,read,writes}=await world();
 try{
  const {store,coord,items,backlog}=h.hub;
  const entry=(await backlog.report({})).entries.find(e=>e.number===number)!;
  expect(entry).toMatchObject({step:'review',next_role:'review'});
  const assign={name:'alice',pin:'test'};
  let now=store.now();
  const filler=autofill({...store,now:()=>now},coord,{items,retryMs:1000});
  const fill=()=>filler.fill({entries:[{...entry,assign,takers:[assign]}]},()=>true,backlog.drafted);
  read.status=503;read.count=0;
  expect((await fill()).left[0]).toMatchObject({not_autofilled:'failed',detail:expect.stringContaining('503')});
  expect(read.count).toBe(1);
  expect(h.db.find('task',{})).toHaveLength(0);
  read.status=200;
  expect((await fill()).opened).toHaveLength(0);
  expect(read.count).toBe(1);
  now+=1000;
  expect((await fill()).opened).toHaveLength(1);
  expect((await fill()).opened).toHaveLength(0);
  expect(read.count).toBe(2);
  expect(h.db.find('task',{})).toHaveLength(1);
  expect(writes()).toEqual([]);
 }finally{await h.stop()}
});

test('#447: a planned review waits through a rate limit until the next work graph event',async()=>{
 const {h,lead,read,writes}=await world();
 try{
  const {store}=h.hub;
  let now=store.now();store.now=()=>now;
  read.endpoint='pulls';read.status=429;
  await h.tool(lead,'item_plan',review);
  const detail=()=>h.db.get<{detail:string|null}>('plan',{repo,number})?.detail;
  await until(()=>!!detail());
  expect(detail()).toContain('429 (rate limited)');
  const kick=()=>store.write(emit=>emit('graph.observed',`${repo}#${number}`,{repo,number}));
  const first=detail();
  now+=10*60_000; kick();
  await until(()=>detail()!==first);
  expect(store.since(0).filter(e=>e.type==="room.message"&&e.data.text.includes("delayed by a GitHub read failure"))).toHaveLength(1);
  read.status=200;
  kick();kick();
  await Bun.sleep(0);
  expect(read.count).toBe(2);
  now+=10*60_000; kick();
  await until(()=>h.db.exists('plan',{repo,number,state:'opened'}));
  expect(read.count).toBe(3);
  expect(detail()).toBeNull();
  expect(h.db.exists('event',{type:'plan.refused'})).toBe(false);
  expect(h.db.find('task',{})).toHaveLength(1);
  expect(writes()).toEqual([]);
 }finally{await h.stop()}
});
