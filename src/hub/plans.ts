import {ci,oneOf,type Rdb} from './rdb';
import type {Store} from './store';
import {GraphError,itemOf,itemRef,parseRef,planRef,type Graph} from './graph';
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
 const get=(id:number)=>{const r=db.get<Row>('plan',{id});return r?read(r):null};

 function list(o:{repo?:string,number?:number,state?:Plan['state']|'all'}={}):(Plan&{ref:string,waits_for:string[]})[]{
  const holders=kg.holders();
  return db.find<Row>('plan',{...o.repo?{repo:ci(o.repo)}:{},...o.number!==undefined?{number:o.number}:{},...o.state&&o.state!=='all'?{state:o.state}:{}},{order:'id'})
   .map(read).map(p=>({...p,ref:planRef(p.id),waits_for:holders.get(planRef(p.id))??[]}));
 }

 /** Plans a step: kept, with a blocks edge from each thing it waits for; given at once if nothing blocks it. */
 function plan(o:{repo:string,number:number,role:string,args:Record<string,unknown>,why:string,by:string,after:string[]}):Plan{
  const why=o.why.trim().slice(0,500);
  if(!why)throw new GraphError('why: in a sentence, what this step answers');
  const after=o.after.map(a=>{const r=parseRef(a);if(!r)throw new GraphError(`${a} is not an item (owner/repo#12), a task (task:345) or a planned step (plan:7)`);return r});
  if(after.length>20)throw new GraphError('A step waits for at most 20 things');
  const self=itemRef(o.repo,o.number);
  if(after.includes(self))throw new GraphError('A step on an item does not wait for its own item (it would never close): wait for a task or another step on it');
  const id=store.write(emit=>{
   const {id}=db.insert('plan',{repo:o.repo,number:o.number,role:o.role,args:JSON.stringify(o.args),why,by:o.by,created_at:store.now(),state:'planned'});
   emit('plan.created',planRef(id),{plan:id,repo:o.repo,number:o.number,role:o.role,why,by:o.by,after},false);
   return id;
  });
  // Each edge through the graph's link, which refuses a cycle; a refused one takes the step back.
  try{for(const a of after)kg.link({from:a,to:planRef(id),kind:'blocks',why:`plan:${id} (${o.role} on ${o.repo}#${o.number}) waits for it`,by:o.by})}
  catch(e){cancelNow(id,`not planned: ${(e as Error).message}`,o.by);throw e}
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

 // Gives every planned step nothing open blocks, one at a time.
 let chain=Promise.resolve(),again=false,running=false;
 async function advance(){
  const ready=list({state:'planned'}).filter(p=>!p.waits_for.length);
  for(const p of ready){
   const item=db.get<{state:string}>('item',{repo:ci(p.repo),number:p.number},{cols:['state']});
   if(item&&item.state!=='open'){cancelNow(p.id,`${p.repo}#${p.number} is ${item.state}`,'hub');continue}
   // "After #10 merges": a pull request it waited for that closed without merging lets it go nowhere.
   const unmerged=db.find<{src:string}>('edge',{dst:planRef(p.id),kind:'blocks'},{cols:['src']}).flatMap(x=>{
    const i=itemOf(x.src);if(!i)return [];
    const pr=db.get<{kind:string,state:string,merged:number}>('item',{repo:ci(i.repo),number:i.number},{cols:['kind','state','merged']});
    return pr&&pr.kind==='pr'&&pr.state!=='open'&&!pr.merged?[x.src]:[];
   });
   let r:{task:number}|{refused:string};
   if(unmerged.length)r={refused:`${unmerged.join(', ')} closed without merging, and the step waited for ${unmerged.length===1?'it':'them'} to merge`};
   else try{r=await give(p)}catch(e){r={refused:String((e as Error)?.message??e).slice(0,500)}}
   store.write(emit=>{
    if(!db.exists('plan',{id:p.id,state:'planned'}))return;
    if('task' in r){
     db.update('plan',{id:p.id},{state:'opened',task:r.task,ended_at:store.now()});
     emit('plan.opened',planRef(p.id),{plan:p.id,task:r.task,repo:p.repo,number:p.number,role:p.role},false);
    }else{
     db.update('plan',{id:p.id},{state:'refused',ended_at:store.now(),detail:r.refused});
     emit('plan.refused',planRef(p.id),{plan:p.id,why:r.refused},false);
     // The lead hears it where the item's work is talked about: it plans again or cancels.
     const room=itemRoom(p.repo,p.number);
     createRoom(emit,store,room,false);
     emit('room.message',room,{from:{kind:LEAD_WIRE,name:'hub'},kind:'note',mentions:['lead'],for:LEAD_WIRE,
      text:`@lead The planned step plan:${p.id} (${p.role} on ${p.repo}#${p.number}) is ready, but giving it was refused: ${r.refused}\nPlan it again (item_plan) or cancel it (plan_cancel).`},false);
    }
   });
   log({level:'info',job:'plans',plan:p.id,...('task' in r)?{task:r.task}:{refused:r.refused}});
  }
 }
 function kick(){
  if(running){again=true;return}
  running=true;
  chain=chain.then(async()=>{do{again=false;await advance()}while(again)}).catch(e=>log({level:'warn',job:'plans',error:String((e as Error)?.message??e).slice(0,300)})).finally(()=>{running=false});
 }
 // What may let a step go: work ending, an item closing, an edge going, a step itself.
 store.listen(e=>{
  if(e.type==='task.superseded'){
   // A step's task replaced by a newer one (a new head): the step follows it.
   const by=Number(e.data?.by);
   if(Number.isSafeInteger(by))for(const p of db.find<{id:number}>('plan',{task:Number(e.subject)},{cols:['id']}))store.write(()=>{db.update('plan',{id:p.id},{task:by})});
  }
  if(/^(task\.(done|cancelled|abandoned|failed|superseded|released)|item\.closed|result\.merged|graph\.unlinked|plan\.(cancelled|opened))$/.test(e.type))kick();
 });

 return {plan,cancel,list,get,
  /** Gives what is ready now (at start, and after what may have let a step go). */
  kick,
  /** Waits for the giving under way (tests). */
  idle:()=>chain,
  /** Open planned steps on an item, for the backlog (backlog.ts: it accounts for the item as planned). */
  plannedOn:(repo:string,number:number)=>db.find<Row>('plan',{repo:ci(repo),number,state:'planned'},{order:'id'}).map(read),
 };
}
export type Plans=ReturnType<typeof plans>;
export const plannedSteps=(db:Rdb)=>db.find<{repo:string,number:number,id:number,role:string}>('plan',{state:'planned'},{cols:['repo','number','id','role']});
