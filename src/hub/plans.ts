import {TransientItemRead} from './project-items';
import type {Requirement,Outcome} from './outcomes';
import {ci,gt,oneOf,type Rdb} from './rdb';
import type {Store} from './store';
import {GraphError,itemRef,parseRef,planRef,type Graph} from './graph';
import {createRoom,itemRoom} from './rooms';
import {LEAD_WIRE} from '../shared/bus';

// Planned steps (design/work-graph.md, Planned tasks): work the lead decides ahead, in the work graph.
// `item_plan` keeps an item_give for later, as the vertex plan:N, with `blocks` edges from what it waits
// for (items, tasks, other planned steps). The hub gives it itself, through item_give with all its checks,
// as soon as nothing open blocks it: "the fix for #12 after #10 merges", "docs once task:345 is done",
// "a review of #7 after the fix of #6". What waits for a planned step waits until the task it opened is
// done. A step that waits for a pull request waits for it to merge: one closed without merging lets
// nothing go, the step is kept refused and the lead is told. A step whose item closes is cancelled; one item_give refuses is kept, refused, with why, and the
// lead is told in the item's room. Only the frontier is planned: never chains made up to fill capacity.

export type Plan={id:number,repo:string,number:number,role:string,args:Record<string,unknown>,why:string,by:string,created_at:number,
 state:'planned'|'opened'|'cancelled'|'refused',task:number|null,ended_at:number|null,detail:string|null};
type Row=Omit<Plan,'args'>&{args:string};
const read=(r:Row):Plan=>({...r,args:JSON.parse(r.args)});

// What gives a planned step: item_give, as the lead that planned it (mcp.ts). The task it opened, or why not.
export type Give=(p:Plan)=>Promise<{task:number}|{refused:string}>;

export function plans(store:Store,kg:Graph,give:Give,log:(line:Record<string,unknown>)=>void=()=>{}){
 const {db}=store;
 // Graph events can arrive in bursts. Like auto-fill, wait ten minutes between failed attempts;
 // never schedule a poll. A restart is itself a fresh opportunity to give.
 const retryAt=new Map<number,number>();
 const get=(id:number)=>{const r=db.get<Row>('plan',{id});return r?read(r):null};

 function list(o:{repo?:string,number?:number,state?:Plan['state']|'all'}={}):(Plan&{ref:string,waits_for:string[],outcomes:Outcome[]})[]{
  return db.find<Row>('plan',{...o.repo?{repo:ci(o.repo)}:{},...o.number!==undefined?{number:o.number}:{},...o.state&&o.state!=='all'?{state:o.state}:{}},{order:'id'})
   .map(read).map(p=>{
    const outcomes=dependencies(p);
    return {...p,ref:planRef(p.id),outcomes,waits_for:[...new Set(outcomes.filter(x=>x.status!=='satisfied').map(x=>x.path[0]))]};
   });
 }

 /** Plans a step: kept, with a blocks edge from each thing it waits for; given at once if nothing blocks it. */
 function plan(o:{repo:string,number:number,role:string,args:Record<string,unknown>,why:string,by:string,after:(string|{ref:string,condition:Requirement,base?:string})[]}):Plan{
  const why=o.why.trim().slice(0,500);
  if(!why)throw new GraphError('why: in a sentence, what this step answers');
  const after=o.after.map(a=>{if(typeof a!=='string'&&(!a||typeof a.ref!=='string'||!a.condition))throw new GraphError('Give a ref and condition');
   const r=parseRef(typeof a==='string'?a:a.ref);if(!r)throw new GraphError(`${a} is not an item (owner/repo#12), a task (task:345) or a planned step (plan:7)`);return r});
  if(after.length>20)throw new GraphError('A step waits for at most 20 things');
  if(new Set(after).size!==after.length&&o.after.some(a=>typeof a!=='string'))throw new GraphError('Duplicate prerequisite');
  const self=itemRef(o.repo,o.number);
  if(after.includes(self))throw new GraphError('A step on an item does not wait for its own item (it would never close): wait for a task or another step on it');
  const id=store.write(emit=>{
   const {id}=db.insert('plan',{repo:o.repo,number:o.number,role:o.role,args:JSON.stringify(o.args),why,by:o.by,created_at:store.now(),state:'planned'});
   emit('plan.created',planRef(id),{plan:id,repo:o.repo,number:o.number,role:o.role,why,by:o.by,after},false);
   // A crash cannot leave a plan without its prerequisites.
   after.forEach((from,i)=>{
    const a=o.after[i]!;
    kg.link({from,to:planRef(id),kind:'blocks',why:`plan:${id} (${o.role} on ${o.repo}#${o.number}) waits for it`,by:o.by,
     ...typeof a==='string'?{}:{condition:a.condition,base:a.base}});
   });
   return id;
  });
  kick();
  return get(id)!;
 }

 function cancelNow(id:number,why:string,by:string){
  return store.write(emit=>{
   const n=db.update('plan',{id,state:oneOf(['planned','refused'])},{state:'cancelled',ended_at:store.now(),detail:why.slice(0,500)});
   if(n)emit('plan.cancelled',planRef(id),{plan:id,why,by},false);
   return n>0;
  });
 }

 /** Cancels a step not given yet; false if it was given or ended already. */
 function cancel(ref:string,why:string,by:string):boolean{
  const r=parseRef(ref);const id=r?.startsWith('plan:')?Number(r.slice(5)):NaN;
  if(!Number.isSafeInteger(id)||!get(id))throw new GraphError(`No planned step ${ref}`);
  return cancelNow(id,why,by);
 }

 function opened(p:Plan,task:number){
  store.write(emit=>{
   if(!db.update('plan',{id:p.id,state:'planned'},{state:'opened',task,ended_at:store.now(),detail:null}))throw new GraphError('Plan no longer pending');
   emit('plan.opened',planRef(p.id),{plan:p.id,task,repo:p.repo,number:p.number,role:p.role},false);
  });
 }
 // Recheck after asynchronous GitHub reads and commit task and receipt together.
 const dependencies=(p:Plan)=>kg.dependencies(planRef(p.id));
 function closed(p:Plan){
  const item=db.get<{state:string}>('item',{repo:ci(p.repo),number:p.number},{cols:['state']});
  return item&&item.state!=='open'?`${p.repo}#${p.number} is ${item.state}`:null;
 }
 function check(p:Plan){
  const reason=closed(p);
  if(reason)throw new GraphError(reason);
  if(!db.exists('plan',{id:p.id,state:'planned'})||dependencies(p).some(x=>x.status!=='satisfied'))throw new GraphError('Plan no longer ready');
 }
 function handoff<T extends {id:number}>(p:Plan,open:()=>T):T{
  return store.write(()=>{check(p);const task=open();opened(p,task.id);return task});
 }

 // Gives every planned step nothing open blocks, one at a time.
 let chain=Promise.resolve(),again=false,running=false;
 async function advance(){
  for(const p of db.find<Row>('plan',{state:'planned'},{order:'id'}).map(read)){
   if(!db.exists('plan',{id:p.id,state:'planned'}))continue;
   const reason=closed(p);
   if(reason){cancelNow(p.id,reason,'hub');continue}
   const checks=dependencies(p);
   if(checks.some(x=>x.status==='unknown'||x.status==='pending'))continue;
   const failures=checks.filter(x=>x.status==='terminal_unsatisfied');
   let r:{task:number}|{refused:string};
   if(failures.length)r={refused:failures.map(x=>x.path[0]+' '+x.reason).join('; ')};
   else if((retryAt.get(p.id)??0)>store.now())continue;
   else try{r=await give(p)}catch(e){
    if(e instanceof TransientItemRead){
     const at=store.now()+10*60_000;
     const detail=`${e.message}. Will retry on the next work graph event after ${new Date(at).toISOString()}.`;
     store.write(emit=>{
      if(!db.update('plan',{id:p.id,state:'planned'},{detail}))return;
      retryAt.set(p.id,at);
      if(p.detail)return; // Notify the lead once, even across restarts.
      const room=itemRoom(p.repo,p.number);
      createRoom(emit,store,room,false);
      emit('room.message',room,{from:{kind:LEAD_WIRE,name:'hub'},kind:'note',mentions:['lead'],for:LEAD_WIRE,
       text:`@lead The planned step plan:${p.id} (${p.role} on ${p.repo}#${p.number}) is delayed by a GitHub read failure. Check plans for retry details.`},false);
     });
     continue;
    }
    r={refused:String((e as Error)?.message??e).slice(0,500)};
   }
   store.write(emit=>{
    if(!db.exists('plan',{id:p.id,state:'planned'}))return;
    const reason=closed(p);
    if(reason){cancelNow(p.id,reason,'hub');return}
    if(!failures.length&&dependencies(p).some(x=>x.status!=='satisfied'))return;
    if('task' in r){
     opened(p,r.task);
    }else{
     db.update('plan',{id:p.id},{state:'refused',ended_at:store.now(),detail:r.refused});
     emit('plan.refused',planRef(p.id),{plan:p.id,why:r.refused},false);
     // The target room may not see the prerequisites. Keep diagnostics in the lead tools.
     const room=itemRoom(p.repo,p.number);
     createRoom(emit,store,room,false);
     emit('room.message',room,{from:{kind:LEAD_WIRE,name:'hub'},kind:'note',mentions:['lead'],for:LEAD_WIRE,
      text:`@lead The planned step plan:${p.id} (${p.role} on ${p.repo}#${p.number}) was refused. Check plans (state: all) for details.\nWhat waits for it waits until you cancel it (plan_cancel); planning it again (item_plan) does not let it go. To replace it, plan the new step and link it (blocks) to what waits before you cancel this one.`},false);
    }
   });
   if(get(p.id)?.state==='cancelled')continue;
   log({level:'info',job:'plans',plan:p.id,...('task' in r)?{task:r.task}:{refused:r.refused}});
  }
 }
 function kick(){
  if(running){again=true;return}
  running=true;
  chain=chain.then(async()=>{do{again=false;await advance()}while(again)}).catch(e=>log({level:'warn',job:'plans',error:String((e as Error)?.message??e).slice(0,300)})).finally(()=>{running=false;if(again)kick()});
 }
 // What may let a step go: work ending, an item closing, an edge going, a step itself.
 store.listen(e=>{
  if(e.type==='plan.cancelled'||e.type==='plan.opened'||e.type==='plan.refused')retryAt.delete(Number(e.data?.plan));
  if(e.type==='task.superseded'){
   // A step's task replaced by a newer one (a new head): the step follows it.
   const by=Number(e.data?.by);
   if(Number.isSafeInteger(by))for(const p of db.find<{id:number}>('plan',{task:Number(e.subject)},{cols:['id']}))store.write(()=>{db.update('plan',{id:p.id},{task:by})});
  }
  if(/^(task\.(done|cancelled|abandoned|failed|superseded|released|stale|reopened)|graph\.(observed|linked)|item\.(closed|updated|reviewed|opened)|result\.merged|graph\.unlinked|plan\.(cancelled|opened))$/.test(e.type))kick();
 });

 return {plan,cancel,list,get,handoff,check,
  /** Gives what is ready now (at start, and after what may have let a step go). */
  kick,
  /** Waits for the giving under way (tests). */
  idle:()=>chain,
  /** Open planned steps on an item, for the backlog (backlog.ts: it accounts for the item as planned). */
  plannedOn:(repo:string,number:number)=>db.find<Row>('plan',{repo:ci(repo),number,state:'planned'},{order:'id'}).map(read),
 };
}
export type Plans=ReturnType<typeof plans>;
type Step=Pick<Plan,'repo'|'number'|'id'|'role'|'state'|'created_at'|'ended_at'>;
// A replacement (even one later cancelled) or subsequent work answers the refusal.
export function unresolvedRefusal(db:Rdb,p:Step){
 const key={repo:ci(p.repo),number:p.number,role:p.role};
 return p.state==='refused'&&!db.exists('plan',{...key,id:gt(p.id)})&&
  !db.exists('task',{...key,parent:null,created_at:gt(p.ended_at??p.created_at)});
}
// Only unresolved conditional refusals keep the backlog from auto-filling unrelated work.
export function plannedSteps(db:Rdb){
 const gated=new Set(db.find<{dst:string,requirement:string|null}>('edge',{kind:'blocks'},{cols:['dst','requirement']}).filter(e=>e.requirement).map(e=>e.dst));
 return db.find<Step>('plan',{state:oneOf(['planned','refused'])},{cols:['repo','number','id','role','state','created_at','ended_at']})
  .filter(p=>p.state==='planned'||gated.has(planRef(p.id))&&unresolvedRefusal(db,p));
}

// Automatic work can touch both sides of a published draft. Check both at opening time.
export function workHeld(db:Rdb,kg:Graph,repo:string,...numbers:number[]){
 return numbers.some(number=>db.exists('item',{repo:ci(repo),number,state:'closed'})||kg.heldBy(repo,number).length>0)||
  plannedSteps(db).some(p=>p.repo.toLowerCase()===repo.toLowerCase()&&numbers.includes(p.number));
}
