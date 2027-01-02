import {ci,type Rdb} from './rdb';
import type {Edge} from './graph';
import {inEffect} from './shipped';

export type Requirement='task_success'|'pr_merged';
export type Outcome={path:[string,string,...string[]],condition:Requirement|'closure'|'plan_merge',base?:string,
 status:'unknown'|'pending'|'satisfied'|'terminal_unsatisfied',reason:string,evidence:Record<string,unknown>};

// One coherent observation, never a base taken from an earlier head or a merged flag inherited
// from another event, save a proven merge into the same base (below).
// GitHub time, not delivery time, orders observations.
type Observation={at:number|null,state:string|null,merged:boolean|null,base:string|null,conflict?:boolean};
export function observePR(previous:string|null,pr:Record<string,any>,at:number|null,headAt:number|null){
 const old:Observation|null=previous?JSON.parse(previous):null;
 const watermark=Math.max(old?.at??0,headAt??0);
 const t=at&&Number.isFinite(at)?at:null;
 if(t!==null&&t<watermark)return previous;
 // Review payloads carry merged_at but no merged flag: merged_at set, or null, is the event's own answer.
 const merged=typeof pr.merged==='boolean'?pr.merged:typeof pr.merged_at==='string'&&pr.merged_at?true:pr.merged_at===null?false:null;
 const base=typeof pr.base?.ref==='string'&&pr.base.ref?pr.base.ref:null;
 const next:Observation={at:t,state:pr.state??null,merged,base};
 if(pr.merged===undefined&&pr.merged_at===undefined&&next.state==='closed'&&base&&
    old?.state==='closed'&&!old.conflict&&old.merged===true&&old.base===base)next.merged=true;
 if(!t||old?.at===t&&JSON.stringify(old)!==JSON.stringify(next)){
  return JSON.stringify({at:watermark||null,state:null,merged:null,base:null,conflict:true});
 }
 return JSON.stringify(next);
}

export function outcome(db:Pick<Rdb,'get'>,e:Edge,item:{repo:string,number:number}|null,plan:boolean,{now=0,hold=false}:{now?:number,hold?:boolean}={}):Outcome{
 const path:Outcome['path']=[e.from,e.to];
 const row=item?db.get('item',{repo:ci(item.repo),number:item.number},{cols:['kind','state','merged','pr_observation']}):null;
 const condition=e.condition??(plan&&row?.kind==='pr'?'plan_merge':'closure');
 const result=(status:Outcome['status'],reason:string,evidence:Outcome['evidence']={}):Outcome=>
  ({path,condition,...e.base?{base:e.base}:{},status,reason,evidence});
 if(e.from.startsWith('time:')){const at=Date.parse(e.from.slice(5));return result(at<=now?'satisfied':'pending',at<=now?'the time has come':'not yet',{at})}
 // The checks of a pull request at its head, as the hub last read them (prs.ts).
 const on=/^checks:(.+)#(\d+)$/.exec(e.from);
 if(on){
  const row=db.get<{status:string}>('pr_state',{repo:ci(on[1]!),number:Number(on[2])},{cols:['status']}),s=row?JSON.parse(row.status) as {head:string|null,blockers:string[],checks?:string}:null;
  const it=db.get<{head:string|null,state:string}>('item',{repo:ci(on[1]!),number:Number(on[2])},{cols:['head','state']});
  if(it?.state==='closed')return result('terminal_unsatisfied','its pull request is closed',{});
  if(!s?.head||it?.head&&it.head!==s.head)return result('unknown','not read at this head yet',{head:it?.head??null});
  const red=s.blockers.includes('checks-failing'),wait=s.blockers.includes('checks-pending');
  // No blocker is not enough: right after a push GitHub has no check yet to name.
  return result(!red&&!wait&&s.checks==='success'?'satisfied':'pending',red?'failing':wait?'running':s.checks==='success'?'passed':'no check has finished at this head',{head:s.head});
 }
 if(condition==='pr_merged'){
  if(!item||!e.base)return result('unknown','missing PR or intended base');
  if(row&&row.kind!=='pr')return result('terminal_unsatisfied','not a pull request',{kind:row.kind});
  const obs:Observation|null=row?.pr_observation?JSON.parse(row.pr_observation):null;
  if(!obs?.at||obs.conflict||obs.state!==row?.state||obs.state==='open'&&obs.merged===true)return result('unknown','missing or conflicting PR observation',obs??{});
  if(obs.state==='open')return result('pending','pull request open',obs);
  if(obs.state!=='closed'||typeof obs.merged!=='boolean'||(row?.merged===1)!==obs.merged)return result('unknown','missing merge evidence',obs);
  if(!obs.merged)return result('terminal_unsatisfied','closed without merging',obs);
  if(!obs.base)return result('unknown','missing merged base',obs);
  return obs.base===e.base?result('satisfied','merged into intended base',obs):result('terminal_unsatisfied',`merged into ${obs.base}, expected ${e.base}`,obs);
 }
 if(e.condition!==undefined&&e.condition!=='task_success')return result('unknown','unsupported condition');
 if(item){
  if(condition==='task_success'||!row)return result('unknown','missing prerequisite');
  const evidence={kind:row.kind,state:row.state,...row.kind==='pr'?{merged:row.merged===1}:{}};
  if(row.state==='open')return result('pending',hold?'open':'item open',evidence);
  if(hold&&row.kind!=='pr'&&!inEffect(item.repo,item.number))return result('pending','closed, but this hub does not run a release with it yet',evidence);
  if(row.state!=='closed')return result('unknown','unknown item state',evidence);
  if(condition==='plan_merge'&&row.merged!==1)return result('terminal_unsatisfied','closed without merging',evidence);
  return result('satisfied',condition==='plan_merge'?'merged':'item closed',evidence);
 }
 const direct=e.from.startsWith('task:');
 const step=direct?null:db.get('plan',{id:Number(e.from.slice(5))},{cols:['state','task']});
 if(!direct){
  if(!step||condition!=='closure')return result('unknown','missing prerequisite plan');
  if(step.state==='cancelled')return result('satisfied','plan cancelled',step);
  if(step.state!=='opened'||!step.task)return result('pending',`plan ${step.state}`,step);
 }
 const id=direct?Number(e.from.slice(5)):step!.task;
 const task=db.get('task',{id},{cols:['id','state','stale_at','ended_at','failures','verdict']});
 if(!task)return result('unknown','missing task');
 if(['open','assigned','waiting'].includes(task.state))return result('pending',`task ${task.state}`,task);
 if(task.state==='done'&&hold&&task.verdict==='changes')return result('terminal_unsatisfied','it asked for changes',task);
 if(task.state==='done')return condition==='task_success'&&task.stale_at!=null?
  result('terminal_unsatisfied','task result stale',task):result('satisfied','task done',task);
 if(!['cancelled','abandoned','superseded','failed'].includes(task.state))return result('unknown','unknown task state',task);
 return result(!direct?'pending':condition==='task_success'?'terminal_unsatisfied':'satisfied',`task ${task.state}`,task);
}
