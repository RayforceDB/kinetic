import {farewell,pending,turnText,worth,type HubEvent} from './digest';
import type {Model,Start,Turn} from './model';

// The loop: the hub's events, gathered into one turn at a time. What was dealt with is a sequence number on disk, written only
// once its turn ended, so a stop at any moment loses no event: the next start is told them again.
export type State={seq?:number,session?:string,context?:number,again?:boolean,standalone?:true};
export type LeadOptions={start:(s:Start)=>Model,system:()=>Promise<string>,
 // The hub's version: another one than the session was opened with may have other tools and another playbook.
 version?:()=>Promise<string|undefined>,
 // A session was opened, and when: the hub shows it, and knows by it that a restart asked for is done.
 started?:(s:{at:number,hub?:string,standalone?:true,resumed?:boolean})=>void,load:()=>State,save:(s:State)=>void,
 status:(s:{state:'ok'|'unavailable',reason?:string,retry_at?:number|null})=>void,
 // The messages somebody waits on that the turn now deals with; none once it is over. The hub shows an answer being prepared.
 answering?:(messages:number[])=>void,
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
 // opened: the hub's version the session was opened with. look: the hub was away since. reopen: a restart was asked for.
 // ready: do so with no event to deal with too, so that it is done when it is said to be. since: what started told. cut: ends the turn under way.
 let opened:string|undefined,look=false,reopen=false,ready=false,since:{at:number,hub?:string,standalone?:true,resumed?:boolean}|null=null,cut:(()=>void)|null=null;
 const save=(s:Partial<State>)=>{state={...state,...s};o.save(state)};
 function plan(){
  clearTimeout(timer);
  if(stopped||running)return;
  if(due===Infinity){
   if(!(ready||reopen)||blocked>now())return;
   ready=false;
   // What fails here is tried again by the next turn.
   running=session().then(()=>{},e=>{reopen=false;log({level:'warn',session:String((e as Error)?.message??e).slice(0,300)})}).finally(()=>{running=null;plan()});
   return;
  }
  timer=setTimeout(()=>{running=run().catch(e=>{log({level:'error',error:String((e as Error)?.message??e).slice(0,300)});retry(null)}).finally(()=>{running=null;plan()})},Math.max(0,Math.max(due,blocked)-now()));
 }
 const drop=()=>{model?.close();model=null;reopen=false};
 // One turn, or null where a restart cut it: a session that hangs may never end it by itself.
 async function turn(m:Model,text:string):Promise<Turn|null>{
  const gone=new Promise<null>(r=>{cut=()=>r(null)});
  try{return await Promise.race([m.turn(text),gone])}finally{cut=null}
 }
 function retry(until:number|null){
  drop();
  const wait=Math.min(maxRetry,(o.retryMs??60_000)*2**Math.min(failures++,10));
  // A limit that says when it ends is tried just after; one said to be long over is not trusted.
  blocked=until&&until>now()?until+5000:now()+wait;due=Math.min(due,blocked);
 }
 /** A session open that has what the hub has now; false when stopped meanwhile. */
 function version(){return state.standalone?o.version?.():o.version?.().catch(()=>undefined)}
 async function session():Promise<boolean>{
  if(model&&look){
   // Not told: the session goes on, and it is asked again before the next turn.
   const v=await version();
   if(stopped)return false;
   if(v!==undefined){look=false;if(v!==opened){log({level:'info',reopened:`the hub went from ${opened??'an unknown version'} to ${v}`});drop()}}
  }
  if(reopen)drop();
  if(model)return true;
  look=false;
  const [system,v]=await Promise.all([o.system(),version()]);
  if(stopped)return false;
  opened=v;reopen=false;
  model=o.start({system,...state.session?{resume:state.session}:{}});
  since={at:now(),...state.standalone?{standalone:true as const,resumed:!!state.session}:{},...v!==undefined?{hub:v}:{}};o.started?.(since);
  return true;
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
  if(!await session())return;
  const again=!!state.again;
  save({again:true});
  const asked=events.filter(e=>e.type==='room.message'&&worth(e)==='now').map(e=>e.seq);
  if(asked.length)o.answering?.(asked);
  const t=await turn(model!,turnText(events,{fresh,again,standalone:state.standalone})).finally(()=>{if(asked.length)o.answering?.([])});
  if(stopped)return;
  // Its events are still in the queue: the new session is told them, and that they were begun.
  if(!t){log({level:'warn',turn:'restarted',events:events.length});drop();due=now();return}
  log({level:t.outcome==='done'?'info':'warn',turn:t.outcome,events:events.length,through:last,calls:t.calls,context:t.context,...t.used?{used:t.used}:{},..."why" in t?{why:t.why}:{},text:t.text.slice(0,2000)});
  if(t.outcome==='done'||t.outcome==='cut'){
   failures=0;blocked=0;
   if(down){down=false;o.status({state:'ok'})}
   save({session:t.session??state.session,context:t.context});
   settle();
   if(t.context<=(o.freshAt??150_000))return;
   // Grown long: a last turn to keep what only this session knows (memory.ts on the hub), then the next one starts afresh.
   const bye=await turn(model!,farewell);
   if(stopped||!bye)return;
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
 // The session opens again with the next turn, in the same conversation; a wait after a failure ends too.
 function restart(at:boolean){
  log({level:'info',restart:at?'now':'after the turn'});
  failures=0;blocked=0;
  reopen=ready=true;if(at)cut?.();
  if(queue.length)due=now();
  plan();
 }
 return {
  event(e:HubEvent){
   if(stopped||e.seq<=told)return;
   told=e.seq;
   if(e.type==='lead.restart')restart((e.data as {now?:unknown}|null)?.now===true);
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
  online(){look=ready=true;if(since)o.started?.(since);plan();if(down)o.status({state:'unavailable',retry_at:blocked})},
  since:()=>told||state.seq,
  waiting:()=>queue.length,
  async stop(){stopped=true;clearTimeout(timer);drop();await running},
 };
}
