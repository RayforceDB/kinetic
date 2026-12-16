import type {Database} from 'bun:sqlite';
import {AGENT_NAMES,HARNESSES,isAgentName,type AgentName} from './harness';
import {isEffort,isTier,type Effort,type Tier} from '../shared/bus';
import {capConflict} from './run-plan';

// Which agent CLIs the contributor enabled, a model and an effort they chose for one, and an agent that ran out
// of quota (until a time; 0, until kinetic resume, is left from older nodes). One out of quota leaves the others working;
// the node offers no capacity only when none of the enabled ones can run.
const TABLE=`CREATE TABLE IF NOT EXISTS node_agents(name TEXT PRIMARY KEY,enabled INTEGER NOT NULL DEFAULT 0,quota_until INTEGER,model TEXT)`;
// off: the contributor turned it off themselves, so a later sign-in does not turn it back on.
// model, effort: what the contributor chose for its runs; null leaves it to the CLI's own default (no option passed).
// maxTier, maxEffort: the contributor's ceilings for it (kinetic agents cap): it runs no task above that
// model tier or effort, a role's or its own (run-plan.ts); null, none.
export type AgentChoice={name:AgentName,enabled:boolean,quotaUntil:number|null,model:string|null,effort:Effort|null,off:boolean,maxTier:Tier|null,maxEffort:Effort|null};
// quotaUntil: null when not blocked; 0 means blocked until the contributor resumes (older nodes wrote it
// for a limit without a reset time; quotaBlock gives one a bounded rest instead).

function table(db:Database){
 db.run(TABLE);
 // The off column came later: added on first use to databases from before.
 if(!db.query("SELECT 1 FROM pragma_table_info('node_agents') WHERE name='off'").get())db.run('ALTER TABLE node_agents ADD COLUMN off INTEGER NOT NULL DEFAULT 0');
 // So did effort (#81). A value this node does not know (written by a newer one) reads as unset.
 if(!db.query("SELECT 1 FROM pragma_table_info('node_agents') WHERE name='effort'").get())db.run('ALTER TABLE node_agents ADD COLUMN effort TEXT');
 // So did the ceilings (#84): none on databases from before.
 if(!db.query("SELECT 1 FROM pragma_table_info('node_agents') WHERE name='max_tier'").get())db.run('ALTER TABLE node_agents ADD COLUMN max_tier TEXT');
 if(!db.query("SELECT 1 FROM pragma_table_info('node_agents') WHERE name='max_effort'").get())db.run('ALTER TABLE node_agents ADD COLUMN max_effort TEXT');
 // Before there was a choice, the node ran Claude Code, and a quota block was the node's.
 if(!db.query('SELECT 1 FROM node_agents LIMIT 1').get()){
  const legacy=db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='node_settings'").get()
   ?db.query('SELECT quota_until FROM node_settings WHERE id=1').get() as {quota_until:number|null}|null:null;
  db.run('INSERT OR IGNORE INTO node_agents(name,enabled,quota_until) VALUES(?,1,?)',['claude',legacy?.quota_until??null]);
 }
}
export function readAgents(db:Database):AgentChoice[]{
 table(db);
 const rows=new Map((db.query('SELECT name,enabled,quota_until,model,effort,off,max_tier,max_effort FROM node_agents').all() as {name:string,enabled:number,quota_until:unknown,model:string|null,effort:unknown,off:number,max_tier:unknown,max_effort:unknown}[])
  .filter(r=>isAgentName(r.name)).map(r=>[r.name as AgentName,r]));
 return AGENT_NAMES.map(name=>{const r=rows.get(name);return {name,enabled:!!r?.enabled,quotaUntil:storedQuota(r?.quota_until),model:r?.model??null,effort:isEffort(r?.effort)?r.effort:null,off:!!r?.off,
  // A ceiling the node does not know (written by a newer one) is the lowest there is, never none.
  maxTier:r?.max_tier==null?null:isTier(r.max_tier)?r.max_tier:'fast',maxEffort:r?.max_effort==null?null:isEffort(r.max_effort)?r.max_effort:'low'}});
}
export const agentChoice=(db:Database,name:AgentName)=>readAgents(db).find(a=>a.name===name)!;
export function setAgent(db:Database,name:AgentName,change:Partial<Omit<AgentChoice,'name'>>):AgentChoice{
 if(change.model!==undefined&&change.model!==null&&!/^[A-Za-z0-9._:/@\[\]-]{1,120}$/.test(change.model))throw Error('A model is a name like gpt-5.5, gemini-3.1-pro or provider/model');
 if(change.effort!==undefined&&change.effort!==null)checkEffort(name,change.effort);
 db.run('PRAGMA busy_timeout=2000');
 db.transaction(()=>{
  const a={...agentChoice(db,name),...change};
  // Turning it on clears a turn-off; turning it off is only a turn-off when the caller says so.
  if(change.enabled===true&&change.off===undefined)a.off=false;
  // A default above a ceiling, or a ceiling the agent's CLI cannot keep to, is refused (run-plan.ts).
  if(['model','effort','maxTier','maxEffort'].some(k=>k in change)){const why=capConflict(a);if(why)throw Error(why)}
  db.run('INSERT OR REPLACE INTO node_agents(name,enabled,quota_until,model,effort,off,max_tier,max_effort) VALUES(?,?,?,?,?,?,?,?)',[name,+a.enabled,a.quotaUntil,a.model,a.effort,+a.off,a.maxTier,a.maxEffort]);
 }).immediate();
 return agentChoice(db,name);
}
/** Throws unless the agent's CLI takes this effort level: one it would ignore is refused, not stored as if it applied. */
export function checkEffort(name:AgentName,effort:unknown):asserts effort is Effort{
 const h=HARNESSES[name];
 if(!h.efforts?.length)throw Error(`${h.label} has no effort option: it runs at its own setting`);
 if(!isEffort(effort)||!h.efforts.includes(effort))throw Error(`An effort for ${h.label} is one of ${h.efforts.join(', ')}, or default`);
}
/** Lifts every quota block: the contributor knows best when their plans have room again. */
export function clearQuotas(db:Database){table(db);db.run('UPDATE node_agents SET quota_until=NULL')}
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
export function boundQuotas(db:Database,now:Date){
 table(db);
 const t=now.getTime();
 const rows=db.query('SELECT name,quota_until AS q FROM node_agents WHERE quota_until IS NOT NULL').all() as {name:string,q:unknown}[];
 for(const {name,q} of rows){
  const v=storedQuota(q),fixed=v===null?null:v===0?t+QUOTA_FALLBACK:typeof q==='number'&&q>t+QUOTA_MAX?t+QUOTA_MAX:v;
  if(fixed!==q)db.run('UPDATE node_agents SET quota_until=? WHERE name=?',[fixed,name]);
 }
}
/** The enabled agents that may take work now, in the contributor's order. */
export const usable=(db:Database,now=new Date())=>readAgents(db).filter(a=>a.enabled&&!blocked(a,now)).map(a=>a.name);
export const parseAgentNames=(words:string[]):AgentName[]=>{
 const out:AgentName[]=[];
 for(const w of words){const n=w.toLowerCase().replace(/^claude-code$/,'claude').replace(/^gemini-cli$/,'gemini');if(!isAgentName(n))throw Error(`Unknown agent ${w}: choose from ${AGENT_NAMES.join(', ')}`);if(!out.includes(n))out.push(n)}
 return out;
};
/**
 * After a sign-in that worked: the agent goes on, unless the contributor turned it off themselves.
 * Returns whether it is on now.
 */
export function signedIn(db:Database,name:AgentName):boolean{
 const a=agentChoice(db,name);
 if(a.enabled)return true;
 if(a.off)return false;
 setAgent(db,name,{enabled:true});
 return true;
}
export const label=(name:AgentName)=>HARNESSES[name].label;
