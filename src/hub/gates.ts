import {graph,holdRef,parseRef,type Ref} from './graph';
import type {Outcome} from './outcomes';
import {draftOfPull,liveDraft} from './drafts';
import {ci} from './rdb';
import {leadNotesRoom} from './rooms';
import {LEAD_WIRE} from '../shared/bus';
import type {Emit,Store} from './store';

// A hold as a gate of the work graph (design/work-graph.md; HUB.md, Holding a merge). What it waits for is edges to it
// (`until` of pr_hold and draft_hold), not words to be guessed at: a task that succeeds, an issue that closes, a pull request that
// merges, this one's checks, a time. Each is judged by the graph (graph.ts, outcomes.ts). When all are met the hub releases the
// hold itself and tells the lead; when one can no longer be met the lead decides (lead-actions.ts, hold-failed).

export const UNTIL_MOST=20;
type Held={repo:string,number:number,by:string,by_kind:string,why:string,at:number};
type By={by:string,by_kind:'lead'|'advisor'|'operator'|'maintainer'};
export class GateError extends Error{}

/** What a hold on repo#number may wait for, as written: owner/repo#12, #12, task:345, checks, or a time (ISO 8601). */
export function untilRefs(store:Store,repo:string,number:number,until:unknown):Ref[]{
 const {db}=store;
 if(!Array.isArray(until)||!until.length||until.length>UNTIL_MOST)throw new GateError(`until is a list of 1 to ${UNTIL_MOST}: owner/repo#12, task:345, checks, or a time (2027-01-31T12:00Z)`);
 const d=liveDraft(db,repo,number)??draftOfPull(db,repo,number),pull=Number(/\/pull\/(\d+)$/.exec(d?.pull_url??'')?.[1]);
 const own=new Set([number,...d?[d.number,pull]:[]]);
 return [...new Set(until.map(u=>{
  const s=String(u??'').trim();
  if(s==='checks'){
   const isPull=db.get<{kind:string}>('item',{repo:ci(repo),number},{cols:['kind']})?.kind==='pr',on=isPull?number:pull;
   if(!Number.isSafeInteger(on))throw new GateError(`checks: ${repo}#${number} has no pull request yet whose checks could pass`);
   return `checks:${repo.toLowerCase()}#${on}`;
  }
  const at=/^\d{4}-\d\d-\d\dT/.test(s)?Date.parse(s):NaN;
  if(Number.isFinite(at)){
   if(at<=store.now()||at>store.now()+90*86400_000)throw new GateError(`until: ${s} is not within the next 90 days`);
   return `time:${new Date(at).toISOString()}`;
  }
  const ref=parseRef(/^#\d+$/.test(s)?repo+s:s),item=ref&&/^item:(.*)#(\d+)$/.exec(ref),task=ref&&/^task:(\d+)$/.exec(ref);
  if(!ref||!item&&!task)throw new GateError(`until: ${s.slice(0,80)||'nothing'} is no owner/repo#12, task:345, checks or time`);
  if(item&&item[1]===repo.toLowerCase()&&own.has(Number(item[2])))throw new GateError(`until: ${repo}#${item[2]} is what the hold is on`);
  if(item&&!db.exists('item',{repo:ci(item[1]!),number:Number(item[2])}))throw new GateError(`until: the hub does not know ${item[1]}#${item[2]}, so it would never hear that it closed`);
  if(task&&!db.exists('task',{id:Number(task[1])}))throw new GateError(`until: there is no task ${task[1]}`);
  return ref;
 }))];
}

/** Puts the edges of a hold just given in place of those of the one before (in its write). */
export function setUntil(store:Store,h:{repo:string,number:number,why:string,by:string,at:number},refs:Ref[]){
 const dst=holdRef(h.repo,h.number);
 store.db.delete('edge',{dst});
 for(const src of refs)store.db.upsert('edge',{src,dst,kind:'blocks',why:h.why.slice(0,500),by:h.by,at:h.at,requirement:src.startsWith('task:')?'task_success':null,expected_base:null});
}

const plain=(r:string)=>r.replace(/^item:/,'').replace(/^checks:(.*)$/,'the checks of $1').replace(/^time:/,'').replace(/^task:/,'task ');
/** What a hold waits for, and how each stands; empty when it says so only in words. */
export const conditionsOf=(store:Store,repo:string,number:number):Outcome[]=>graph(store).outcomes(holdRef(repo,number));
export const conditionText=(o:Outcome)=>`${plain(o.path[0])}: ${o.reason}`;

/** Releases the holds whose every condition is met, as soon as an event meets the last one. */
export function gates(store:Store,o:{release:(repo:string,number:number,who:By,o:{draft?:boolean,met?:string})=>unknown,log?:(line:Record<string,unknown>)=>void}){
 const {db}=store,log=o.log??(()=>{});
 let stopped=false,queued=false,timer:ReturnType<typeof setTimeout>|undefined;
 const holds=()=>{const with_=new Set(db.find<{dst:string}>('edge',{kind:'blocks'},{cols:['dst']}).map(e=>e.dst).filter(d=>d.startsWith('hold:')));
  return with_.size?db.find<Held>('pr_hold',{}).filter(h=>with_.has(holdRef(h.repo,h.number))):[]};
 function look(){
  queued=false;if(stopped)return;
  let next=Infinity;
  for(const h of holds()){
   const cs=conditionsOf(store,h.repo,h.number);
   for(const c of cs)if(c.status==='pending'&&c.path[0].startsWith('time:'))next=Math.min(next,Date.parse(c.path[0].slice(5)));
   if(!cs.length||cs.some(c=>c.status!=='satisfied'))continue;
   const met=cs.map(conditionText).join('; '),repo=db.get<{full_name:string}>('projects',{full_name:ci(h.repo)},{cols:['full_name']})?.full_name??h.repo;
   // On an issue it holds the draft it has or gets (draft_hold).
   const draft=db.get<{kind:string}>('item',{repo:ci(h.repo),number:h.number},{cols:['kind']})?.kind!=='pr';
   try{
    o.release(repo,h.number,{by:h.by,by_kind:h.by_kind as By['by_kind']},{...draft?{draft}:{},met});
    store.write((emit:Emit)=>{
     const room=h.by_kind==='lead'?leadNotesRoom(emit,store,repo):null;
     if(room)emit('room.message',room,{from:{kind:LEAD_WIRE,name:'hub'},kind:'note',mentions:['lead'],for:LEAD_WIRE,gate:holdRef(h.repo,h.number),
      text:`@lead ${repo}#${h.number}: your hold is released, all it waited for is done (${met}). ${draft?'The hub publishes the draft if it is ready.':'Merge it if it is ready, or say what else it needs.'} You held it for: ${h.why}`},false);
    });
   }catch(e){log({level:'warn',job:'gates',repo:h.repo,number:h.number,error:String((e as Error)?.message??e).slice(0,200)})}
  }
  if(timer)clearTimeout(timer);
  if(next<Infinity){timer=setTimeout(look,Math.min(Math.max(next-store.now(),0)+50,3600_000));timer.unref()}
 }
 const soon=()=>{if(queued||stopped)return;queued=true;queueMicrotask(look)};
 const off=store.listen(e=>{if(/^(task\.(done|stale|cancelled|abandoned|superseded|reopened)|item\.|pr\.(status|held)|draft\.held)/.test(e.type))soon()});
 soon();
 return {look,stop(){stopped=true;off();if(timer)clearTimeout(timer)}};
}
