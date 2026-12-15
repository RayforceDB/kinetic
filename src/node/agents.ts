import type {Database} from 'bun:sqlite';
import {AGENT_NAMES,HARNESSES,isAgentName,type AgentName} from './harness';

// Which agent CLIs the contributor enabled, a model they chose for one, and an agent that ran out
// of quota (until a time, or until kinetic resume). One out of quota leaves the others working;
// the node offers no capacity only when none of the enabled ones can run.
const TABLE=`CREATE TABLE IF NOT EXISTS node_agents(name TEXT PRIMARY KEY,enabled INTEGER NOT NULL DEFAULT 0,quota_until INTEGER,model TEXT)`;
export type AgentChoice={name:AgentName,enabled:boolean,quotaUntil:number|null,model:string|null};
// quotaUntil: null when not blocked; 0 means blocked until the contributor resumes.

function table(db:Database){
 db.run(TABLE);
 // Before there was a choice, the node ran Claude Code, and a quota block was the node's.
 if(!db.query('SELECT 1 FROM node_agents LIMIT 1').get()){
  const legacy=db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='node_settings'").get()
   ?db.query('SELECT quota_until FROM node_settings WHERE id=1').get() as {quota_until:number|null}|null:null;
  db.run('INSERT OR IGNORE INTO node_agents(name,enabled,quota_until) VALUES(?,1,?)',['claude',legacy?.quota_until??null]);
 }
}
export function readAgents(db:Database):AgentChoice[]{
 table(db);
 const rows=new Map((db.query('SELECT name,enabled,quota_until,model FROM node_agents').all() as {name:string,enabled:number,quota_until:number|null,model:string|null}[])
  .filter(r=>isAgentName(r.name)).map(r=>[r.name as AgentName,r]));
 return AGENT_NAMES.map(name=>{const r=rows.get(name);return {name,enabled:!!r?.enabled,quotaUntil:r?.quota_until??null,model:r?.model??null}});
}
export const agentChoice=(db:Database,name:AgentName)=>readAgents(db).find(a=>a.name===name)!;
export function setAgent(db:Database,name:AgentName,change:Partial<Omit<AgentChoice,'name'>>):AgentChoice{
 if(change.model!==undefined&&change.model!==null&&!/^[A-Za-z0-9._:/@-]{1,120}$/.test(change.model))throw Error('A model is a name like gpt-5.5, gemini-3.1-pro or provider/model');
 db.run('PRAGMA busy_timeout=2000');
 db.transaction(()=>{
  const a={...agentChoice(db,name),...change};
  db.run('INSERT OR REPLACE INTO node_agents(name,enabled,quota_until,model) VALUES(?,?,?,?)',[name,+a.enabled,a.quotaUntil,a.model]);
 }).immediate();
 return agentChoice(db,name);
}
/** Lifts every quota block: the contributor knows best when their plans have room again. */
export function clearQuotas(db:Database){table(db);db.run('UPDATE node_agents SET quota_until=NULL')}
export const blocked=(a:AgentChoice,now:Date)=>a.quotaUntil!==null&&(a.quotaUntil===0||a.quotaUntil>now.getTime());
/** The enabled agents that may take work now, in the contributor's order. */
export const usable=(db:Database,now=new Date())=>readAgents(db).filter(a=>a.enabled&&!blocked(a,now)).map(a=>a.name);
export const parseAgentNames=(words:string[]):AgentName[]=>{
 const out:AgentName[]=[];
 for(const w of words){const n=w.toLowerCase().replace(/^claude-code$/,'claude').replace(/^gemini-cli$/,'gemini');if(!isAgentName(n))throw Error(`Unknown agent ${w}: choose from ${AGENT_NAMES.join(', ')}`);if(!out.includes(n))out.push(n)}
 return out;
};
export const label=(name:AgentName)=>HARNESSES[name].label;
