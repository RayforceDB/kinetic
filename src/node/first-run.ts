import type {Database} from 'bun:sqlite';
import {paired} from './pair';
import type {AgentName} from './harness';

// What the guided first run remembers: which steps were answered, in the node database, so running
// kinetic again picks up where it stopped (kinetic setup asks everything again). The steps
// themselves (sign in with GitHub, choose and sign in agents, projects, limits, how it runs) are
// setup.ts, drawn by setup-view.ts. Roles are not chosen here: the hub sends one with every task.
export type Step='github'|'agent'|'projects'|'limits'|'start';
export type Outcome='background'|'foreground'|'incomplete'|'stopped';
// Who makes each agent and what it signs in with, for the contributor choosing.
export const ABOUT:Record<AgentName,string>={
 claude:'Anthropic · a Claude Pro or Max plan, or an Anthropic API key',
 codex:'OpenAI · a ChatGPT plan (Plus, Pro, Business), or an OpenAI API key',
 gemini:'Google · a Google account (free tier included), or a Gemini API key',
 opencode:'open source · any provider: OpenCode Zen, Anthropic, OpenAI, GitHub Copilot, OpenRouter, ...',
};
const TABLE='CREATE TABLE IF NOT EXISTS node_setup(step TEXT PRIMARY KEY,at INTEGER NOT NULL)';
const answered=(db:Database,step:Step)=>{db.run(TABLE);return !!db.query('SELECT 1 FROM node_setup WHERE step=?').get(step)};
export const answer=(db:Database,step:Step)=>{db.run(TABLE);db.run('INSERT OR REPLACE INTO node_setup VALUES(?,?)',[step,Date.now()])};
/** Steps not done yet. The agents' sign-ins are checked live, so they are not listed here. */
export function remaining(db:Database):Step[]{
 const out:Step[]=[];
 if(!paired(db))out.push('github');
 for(const s of ['agent','projects','limits','start'] as const)if(!answered(db,s))out.push(s);
 return out;
}
const TODO:Record<Step,string>={github:'sign in with GitHub',agent:'choose and sign in your agents',projects:'choose projects',limits:'choose limits',start:'choose how it runs'};
export const explain=(steps:Step[])=>['Kinetic is not set up yet. Run kinetic in a terminal to finish setup:',...steps.map(s=>`  · ${TODO[s]}`)].join('\n');
// Line input in a cooked terminal (kinetic agents login asks Gemini's question with it). Input is paused between questions, so a login CLI
// started in between owns the terminal. close() hands stdin back, for the dashboard.
export function lineReader(input:NodeJS.ReadStream,out:{write(s:string):unknown}){
 let buf='',ended=false,want:((s:string|null)=>void)|null=null;
 const flush=()=>{
  if(!want)return;
  const i=buf.indexOf('\n');if(i<0&&!ended)return;
  const w=want;want=null;input.pause();
  if(i<0)return w(null);
  const line=buf.slice(0,i).replace(/\r$/,'');buf=buf.slice(i+1);w(line);
 };
 const data=(b:Buffer|string)=>{buf+=b.toString();flush()},end=()=>{ended=true;flush()};
 input.on('data',data);input.on('end',end);
 return {ask(q:string){out.write(q);return new Promise<string|null>(r=>{want=r;input.resume();flush()})},
  close(){input.off('data',data);input.off('end',end);input.pause()}};
}
