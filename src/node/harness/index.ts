import {mkdirSync} from 'node:fs';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
import {claude} from './claude';
import {codex} from './codex';
import {gemini} from './gemini';
import {opencode} from './opencode';
import {makeCache,toolchainEnv} from '../toolchain';
import {AGENT_NAMES,type AgentName,type AuthState,type Effort,type Harness} from './types';
export * from './types';

export const HARNESSES:Record<AgentName,Harness>={claude,codex,gemini,opencode};
export const harness=(name:AgentName)=>HARNESSES[name];
/** The effort a run of this agent gets on its command line: the one asked for when its CLI takes it, else null (unset, or no such option). */
export const appliedEffort=(name:AgentName,effort:Effort|null|undefined):Effort|null=>effort&&HARNESSES[name].efforts?.includes(effort)?effort:null;
/** ~/.kinetic, or KINETIC_STATE in the environment. */
export const stateDir=(env:Record<string,string|undefined>=process.env)=>env.KINETIC_STATE||join(env.HOME||homedir(),'.kinetic');
/** Where an agent keeps its config and login: ~/.kinetic/NAME. */
export const agentHome=(name:AgentName,state=stateDir())=>join(state,name);
/** Where agents installed on demand live: ~/.kinetic/tools (a Bun global install prefix), bin/ inside. */
export const toolsDir=(state=stateDir())=>join(state,'tools');
/** The command for an agent: KINETIC_CODEX=/path overrides; otherwise its name on PATH or in ~/.kinetic/tools/bin. */
export function agentBin(name:AgentName,env:Record<string,string|undefined>=process.env,state=stateDir(env)):string|null{
 const own=env[`KINETIC_${name.toUpperCase()}`];
 if(own)return Bun.which(own)??own;
 return Bun.which(HARNESSES[name].bin,{PATH:`${join(toolsDir(state),'bin')}:${env.PATH??''}`});
}
/**
 * The environment an agent runs with: ours, with the tool caches and user-space toolchains in
 * ~/.kinetic/cache (toolchain.ts), then where it keeps its state, then the caller's.
 */
export function agentEnv(name:AgentName,state=stateDir(),extra:Record<string,string|undefined>={}):Record<string,string>{
 // Its home must exist before the CLI runs: Codex refuses a CODEX_HOME that is missing.
 try{mkdirSync(agentHome(name,state),{recursive:true,mode:0o700})}catch{} // a test may keep a file there
 makeCache(state);
 const base={...process.env,...toolchainEnv(state,process.env.PATH??'')};
 return Object.fromEntries(Object.entries({...base,...HARNESSES[name].env(agentHome(name,state)),...extra}).filter(([,v])=>v!==undefined)) as Record<string,string>;
}
export async function authStatus(name:AgentName,state=stateDir(),env:Record<string,string|undefined>=process.env):Promise<AuthState>{
 const bin=agentBin(name,env,state);
 if(!bin)return 'missing';
 return HARNESSES[name].status(bin,agentEnv(name,state),agentHome(name,state));
}
/**
 * Installs an agent's CLI into ~/.kinetic/tools with Bun (no Node.js needed to install; the CLIs
 * run on Bun's Node.js compatibility, which the image puts on PATH as `node`). It persists across
 * containers and images, so it happens once, when the contributor enables the agent.
 */
export async function install(name:AgentName,state=stateDir(),o:{bun?:string,log?:(s:string)=>void,version?:string}={}):Promise<{ok:boolean,output:string}>{
 const h=HARNESSES[name];
 if(!h.package)return {ok:!!agentBin(name,process.env,state),output:`${h.label} comes with the Kinetic image`};
 const bun=o.bun??process.execPath;
 const p=Bun.spawn([bun,'add','--global',`${h.package}@${o.version??'latest'}`],{env:{...process.env,BUN_INSTALL:toolsDir(state),BUN_INSTALL_BIN:join(toolsDir(state),'bin'),BUN_INSTALL_CACHE_DIR:join(tmpdir(),'kinetic-bun-cache')},stdin:'ignore',stdout:'pipe',stderr:'pipe'});
 const [out,err,code]=await Promise.all([new Response(p.stdout).text(),new Response(p.stderr).text(),p.exited]);
 const output=(out+err).trim();
 o.log?.(output);
 return {ok:code===0&&!!agentBin(name,process.env,state),output};
}
export async function version(name:AgentName,state=stateDir()):Promise<string|null>{
 const bin=agentBin(name,process.env,state);if(!bin)return null;
 try{
  const p=Bun.spawn([bin,'--version'],{env:agentEnv(name,state),stdin:'ignore',stdout:'pipe',stderr:'ignore'});
  const t=setTimeout(()=>p.kill(),20000);
  const text=(await new Response(p.stdout).text()).trim();await p.exited;clearTimeout(t);
  return text.split('\n').at(-1)?.replace(/^[a-z-]+ /i,'').replace(/ \(.*\)$/,'').slice(0,40)||null;
 }catch{return null}
}
/** The models an agent's CLI lists for its account, or [] when it cannot say (then the harness's own list is the hint). */
export async function listModels(name:AgentName,state=stateDir()):Promise<string[]>{
 const h=HARNESSES[name],bin=agentBin(name,process.env,state);
 if(!bin||!h.models.ask)return [];
 try{return await h.models.ask(bin,agentEnv(name,state))}catch{return []}
}
export {AGENT_NAMES};
