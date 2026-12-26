import {notNull,type Rdb} from './rdb';
import {AGENT_NAMES,HARNESSES,isAgentName,type AgentName} from './harness';
import {isEffort,isTier,limits as bus,type Effort,type Tier} from '../shared/bus';
import {capConflict} from './run-plan';

// Which agent CLIs the contributor enabled, a model and an effort they chose for one, and an agent that ran out
// of quota (until a time; 0, until kinetic resume, is left from older nodes). One out of quota leaves the others working;
// the node offers no capacity only when none of the enabled ones can run.
// One row per agent in node_agents (tables.ts).
// off: the contributor turned it off themselves, so a later sign-in does not turn it back on.
// model, effort: what the contributor chose for its runs; null leaves it to the CLI's own default (no option passed).
// maxTier, maxEffort: the contributor's ceilings for it (kinetic agents cap): it runs no task above that
// model tier or effort, a role's or its own (run-plan.ts); null, none.
// atOnce: how many tasks this agent may run at once (kinetic limits agents NAME N), within the node's
// own limit of agents at once; null, no limit of its own: it shares the node's.
export type AgentChoice={name:AgentName,enabled:boolean,quotaUntil:number|null,model:string|null,effort:Effort|null,off:boolean,maxTier:Tier|null,maxEffort:Effort|null,atOnce:number|null};
// quotaUntil: null when not blocked; 0 means blocked until the contributor resumes (older nodes wrote it
// for a limit without a reset time; quotaBlock gives one a bounded rest instead).

function table(db:Rdb){
 // off, effort (#81) and the ceilings (#84) came later: off (0) and none on databases from before.
 // An effort this node does not know (written by a newer one) reads as unset.
 // Before there was a choice, the node ran Claude Code, and a quota block was the node's.
 if(!db.exists('node_agents',{})){
  const legacy=db.get<{quota_until:number|null}>('node_settings',{id:1},{cols:['quota_until']});
  db.insert('node_agents',{name:'claude',enabled:1,quota_until:legacy?.quota_until??null},{or:'ignore'});
 }
}
export function readAgents(db:Rdb):AgentChoice[]{
 table(db);
 const rows=new Map(db.find<{name:string,enabled:number,quota_until:unknown,model:string|null,effort:unknown,off:number,max_tier:unknown,max_effort:unknown,at_once:unknown}>('node_agents',{},{cols:['name','enabled','quota_until','model','effort','off','max_tier','max_effort','at_once']})
  .filter(r=>isAgentName(r.name)).map(r=>[r.name as AgentName,r]));
 return AGENT_NAMES.map(name=>{const r=rows.get(name);return {name,enabled:!!r?.enabled,quotaUntil:storedQuota(r?.quota_until),model:r?.model??null,effort:isEffort(r?.effort)?r.effort:null,off:!!r?.off,
  // A ceiling the node does not know (written by a newer one) is the lowest there is, never none.
  maxTier:r?.max_tier==null?null:isTier(r.max_tier)?r.max_tier:'fast',maxEffort:r?.max_effort==null?null:isEffort(r.max_effort)?r.max_effort:'low',
  // Its own limit of tasks at once: anything but a whole number from 1 up reads as none.
  atOnce:storedAtOnce(r?.at_once)}});
}
export const agentChoice=(db:Rdb,name:AgentName)=>readAgents(db).find(a=>a.name===name)!;
export function setAgent(db:Rdb,name:AgentName,change:Partial<Omit<AgentChoice,'name'>>):AgentChoice{
 if(change.atOnce!==undefined&&change.atOnce!==null&&!validAtOnce(change.atOnce))throw Error(`Choose a number from 1 to ${MAX_AGENTS}, or any`);
 if(change.model!==undefined&&change.model!==null&&!/^[A-Za-z0-9._:/@\[\]-]{1,120}$/.test(change.model))throw Error('A model is a name like gpt-5.5, gemini-3.1-pro or provider/model');
 if(change.effort!==undefined&&change.effort!==null)checkEffort(name,change.effort);
 db.tx(()=>{
  const a={...agentChoice(db,name),...change};
  // Turning it on clears a turn-off; turning it off is only a turn-off when the caller says so.
  if(change.enabled===true&&change.off===undefined)a.off=false;
  // A default above a ceiling, or a ceiling the agent's CLI cannot keep to, is refused (run-plan.ts).
  if(['model','effort','maxTier','maxEffort'].some(k=>k in change)){const why=capConflict(a);if(why)throw Error(why)}
  db.insert('node_agents',{name,enabled:+a.enabled,quota_until:a.quotaUntil,model:a.model,effort:a.effort,off:+a.off,max_tier:a.maxTier,max_effort:a.maxEffort,at_once:a.atOnce},{or:'replace'});
 });
 return agentChoice(db,name);
}
/** Throws unless the agent's CLI takes this effort level: one it would ignore is refused, not stored as if it applied. */
export function checkEffort(name:AgentName,effort:unknown):asserts effort is Effort{
 const h=HARNESSES[name];
 if(!h.efforts?.length)throw Error(`${h.label} has no effort option: it runs at its own setting`);
 if(!isEffort(effort)||!h.efforts.includes(effort))throw Error(`An effort for ${h.label} is one of ${h.efforts.join(', ')}, or default`);
}
/** Lifts every quota block: the contributor knows best when their plans have room again. */
export function clearQuotas(db:Rdb){table(db);db.update('node_agents',{},{quota_until:null})}
export const blocked=(a:AgentChoice,now:Date)=>a.quotaUntil!==null&&(a.quotaUntil===0||a.quotaUntil>now.getTime());
/** How long an agent rests after a usage limit that gives no usable reset time (none, one already past, or a malformed one). */
export const QUOTA_FALLBACK=30*60_000;
/** The longest an agent rests on one usage limit: a reset reported further ahead (a weekly limit is the longest seen) rests this long, then it tries again. */
export const QUOTA_MAX=7*86_400_000;
/**
 * The reset an agent reported, as a whole epoch ms no further than QUOTA_MAX ahead; 0 when it gave
 * none to use: none, already past, or not a finite number (NaN, 1e999 from JSON, a runaway duration).
 */
export function usableReset(until:number,now:Date):number{
 const t=now.getTime();
 if(typeof until!=='number'||!Number.isFinite(until)||until<=t)return 0;
 return Math.min(Math.ceil(until),t+QUOTA_MAX);
}
/**
 * The block after a usage limit (epoch ms, a safe integer), or null to keep the one there. `until`
 * is the reset the agent reported (0: none), taken through usableReset. A block that has ended counts
 * as none, so a later limit blocks again; one in force only moves to a later reported reset; a block
 * until kinetic resume stays.
 */
export function quotaBlock(a:AgentChoice,until:number,now:Date):number|null{
 const reset=usableReset(until,now),at=reset||now.getTime()+QUOTA_FALLBACK;
 if(!blocked(a,now))return at;
 return a.quotaUntil!==0&&reset>a.quotaUntil!?reset:null;
}
// A stored block as the node uses it: a whole, non-negative number of ms (0: until kinetic resume), or null.
// Anything else in the column (text, NaN, a negative) is no block; a fraction rounds up; infinity is cut to the
// last time a Date can hold (a safe integer) here, and to QUOTA_MAX from the start by boundQuotas, so ready's
// agents_detail[].until stays valid and status (--json's ISO until, the text's local time) can show it.
const LAST_TIME=8_640_000_000_000_000;
function storedQuota(v:unknown):number|null{
 if(typeof v!=='number'||!(v>=0))return null;
 return Math.min(Math.ceil(v),LAST_TIME);
}
/**
 * At start: a block until kinetic resume, which older nodes wrote for a limit without a reset time,
 * rests QUOTA_FALLBACK from now instead; one further ahead than QUOTA_MAX (older nodes kept any reset
 * they were told) rests QUOTA_MAX; a fraction rounds up and a value that is no time is dropped.
 */
export function boundQuotas(db:Rdb,now:Date){
 table(db);
 const t=now.getTime();
 const rows=db.find<{name:string,quota_until:unknown}>('node_agents',{quota_until:notNull},{cols:['name','quota_until']});
 for(const {name,quota_until:q} of rows){
  const v=storedQuota(q),fixed=v===null?null:v===0?t+QUOTA_FALLBACK:typeof q==='number'&&q>t+QUOTA_MAX?t+QUOTA_MAX:v;
  if(fixed!==q)db.update('node_agents',{name},{quota_until:fixed});
 }
}
/** The enabled agents that may take work now, in the contributor's order. */
export const usable=(db:Rdb,now=new Date())=>readAgents(db).filter(a=>a.enabled&&!blocked(a,now)).map(a=>a.name);
export const parseAgentNames=(words:string[]):AgentName[]=>{
 const out:AgentName[]=[];
 for(const w of words){const n=w.toLowerCase().replace(/^claude-code$/,'claude').replace(/^gemini-cli$/,'gemini');if(!isAgentName(n))throw Error(`Unknown agent ${w}: choose from ${AGENT_NAMES.join(', ')}`);if(!out.includes(n))out.push(n)}
 return out;
};
/**
 * After a sign-in that worked: the agent goes on, unless the contributor turned it off themselves.
 * Returns whether it is on now.
 */
export function signedIn(db:Rdb,name:AgentName):boolean{
 const a=agentChoice(db,name);
 if(a.enabled)return true;
 if(a.off)return false;
 setAgent(db,name,{enabled:true});
 return true;
}
export const label=(name:AgentName)=>HARNESSES[name].label;

// An agent's own limit of tasks at once: from 1 to the most a node runs (settings.ts MAX_AGENTS).
const MAX_AGENTS=bus.agents;
const validAtOnce=(n:unknown):n is number=>Number.isInteger(n)&&(n as number)>=1&&(n as number)<=MAX_AGENTS;
const storedAtOnce=(v:unknown):number|null=>validAtOnce(v)?v:null;
/** "6" or "any" (no limit of its own), as kinetic limits agents NAME takes it. */
export function parseAtOnce(t:string):number|null{
 if(t==='any')return null;
 const n=Number(t);
 if(!/^\d{1,2}$/.test(t)||!validAtOnce(n))throw Error(`Choose a number from 1 to ${MAX_AGENTS}, or any`);
 return n;
}
/** How many tasks an agent may run at once now: its own limit within the node's, or the node's. */
export const agentLimit=(a:{atOnce:number|null},total:number)=>Math.min(total,a.atOnce??total);
/** Whether an agent that runs `running` tasks may take one more under its own limit. */
export const hasRoom=(a:{atOnce:number|null},running:number)=>a.atOnce===null||running<a.atOnce;
