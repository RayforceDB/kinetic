import {farewell,pending,turnText,worth,type HubEvent} from './digest';
import type {Model,Start,Turn} from './model';

// The loop: the hub's events, gathered into one turn at a time. What was dealt with is a sequence number on disk, written only
// once its turn ended, so a stop at any moment loses no event: the next start is told them again.
export type State={seq?:number,session?:string,context?:number,again?:boolean};
export type LeadOptions={start:(s:Start)=>Model,system:()=>Promise<string>,load:()=>State,save:(s:State)=>void,
 status:(s:{state:'ok'|'unavailable',reason?:string,retry_at?:number|null})=>void,
 log?:(line:Record<string,unknown>)=>void,
 batchMs?:number,      // how long events that nobody waits on are gathered (a minute)
 questionMs?:number,   // the same where somebody waits (two seconds: a second message often follows)
 freshAt?:number,      // tokens of context past which the next turn starts a new session
 retryMs?:number,      // the first wait after a failure; doubled each time, half an hour at most
 maxEvents?:number,now?:()=>number};
const maxRetry=30*60_000;

export function lead(o:LeadOptions){
 const log=o.log??(()=>{}),now=o.now??Date.now,batchMs=o.batchMs??60_000,questionMs=o.questionMs??2000,maxEvents=o.maxEvents??200;
 let state=o.load(),queue:HubEvent[]=[],told=state.seq??0,due=Infinity,timer:ReturnType<typeof setTimeout>|undefined;
 let model:Model|null=null,running:Promise<void>|null=null,stopped=false,failures=0,blocked=0,down=false;
 const save=(s:Partial<State>)=>{state={...state,...s};o.save(state)};
 function plan(){
  clearTimeout(timer);
  if(stopped||running||due===Infinity)return;
  timer=setTimeout(()=>{running=run().catch(e=>{log({level:'error',error:String((e as Error)?.message??e).slice(0,300)});retry(null)}).finally(()=>{running=null;plan()})},Math.max(0,Math.max(due,blocked)-now()));
 }
 const drop=()=>{model?.close();model=null};
 function retry(until:number|null){
  drop();
  const wait=Math.min(maxRetry,(o.retryMs??60_000)*2**Math.min(failures++,10));
  // A limit that says when it ends is tried just after; one said to be long over is not trusted.
  blocked=until&&until>now()?until+5000:now()+wait;due=Math.min(due,blocked);
 }
 async function run(){
  const batch=queue.slice(0,maxEvents),last=batch.at(-1)?.seq??told,events=pending(batch);
  due=Infinity;
  const settle=()=>{
   queue=queue.slice(batch.length);
   save({seq:queue.length?last:Math.max(last,told),again:false});
   if(queue.some(e=>worth(e)!=='kept'))due=now();
  };
  if(!events.length)return settle();
  const fresh=!state.session;
  if(!model){
   const system=await o.system();
   if(stopped)return;
   model=o.start({system,...state.session?{resume:state.session}:{}});
  }
  const again=!!state.again;
  save({again:true});
  const t:Turn=await model.turn(turnText(events,{fresh,again}));
  if(stopped)return;
  log({level:t.outcome==='done'?'info':'warn',turn:t.outcome,events:events.length,through:last,calls:t.calls,context:t.context,...t.used?{used:t.used}:{},..."why" in t?{why:t.why}:{},text:t.text.slice(0,2000)});
  if(t.outcome==='done'||t.outcome==='cut'){
   failures=0;blocked=0;
   if(down){down=false;o.status({state:'ok'})}
   save({session:t.session??state.session,context:t.context});
   settle();
   if(t.context<=(o.freshAt??150_000))return;
   // Grown long: a last turn to keep what only this session knows (memory.ts on the hub), then the next one starts afresh.
   const bye=await model.turn(farewell);
   if(stopped)return;
   log({level:bye.outcome==='done'?'info':'warn',turn:'farewell',outcome:bye.outcome,calls:bye.calls,text:bye.text.slice(0,2000)});
   // At a limit the session waits for its last turn; anything else does not hold up the next one.
   if(bye.outcome==='limit'||bye.outcome==='signin')return;
   drop();
   return save({session:undefined,context:0});
  }
  // A session that cannot be taken up again (its file is gone, or it is too long) must not fail every turn.
  if(t.outcome==='failed'&&failures>=1)save({session:undefined,context:0});
  retry(t.outcome==='limit'?t.until:null);
  down=true;
  o.status({state:'unavailable',reason:t.outcome==='limit'?'usage limit':t.outcome==='signin'?'not signed in':'the model does not answer',retry_at:blocked});
 }
 return {
  event(e:HubEvent){
   if(stopped||e.seq<=told)return;
   told=e.seq;
   const w=worth(e);
   if(w===null){if(!queue.length&&!running&&e.seq-(state.seq??0)>=1000)save({seq:e.seq});return}
   // An answer says nothing without the notice it answers, which came before it.
   if(w==='kept'&&!queue.length)return;
   queue.push(e);
   if(w!=='kept'){due=Math.min(due,now()+(w==='now'?questionMs:batchMs));plan()}
  },
  /** The hub told everything up to seq. */
  caught(seq:number){told=Math.max(told,seq);if(!queue.length&&!running)save({seq:told})},
  /** The hub is back, and knows nothing of what was said before. */
  online(){if(down)o.status({state:'unavailable',retry_at:blocked})},
  since:()=>told||undefined,
  waiting:()=>queue.length,
  async stop(){stopped=true;clearTimeout(timer);drop();await running},
 };
}
