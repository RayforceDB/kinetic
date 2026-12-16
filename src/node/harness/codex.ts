import {existsSync,mkdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {isQuota,quotaReset} from './quota';
import {MCP_TOKEN_ENV,type Harness,type Signal,type Usage} from './types';
import {hookCommand} from './inbox';
import {addModel,ask} from './ask';

// OpenAI Codex CLI: `codex exec --json --dangerously-bypass-approvals-and-sandbox -`, the prompt on
// stdin. Checked against codex-cli 0.177: events are thread.started, turn.started, item.started /
// item.updated / item.completed (agent_message, reasoning, command_execution, file_change,
// mcp_tool_call, web_search, todo_list, error), turn.completed {usage}, turn.failed {error} and
// error {message} ("Reconnecting... n/5" while it retries). No cost is reported.
// Its events do not name the model (checked against codex-cli 0.177.1): a model field on any event is
// taken when a later version adds one; otherwise the runner falls back to the chosen model, or the
// model in $CODEX_HOME/config.toml. `codex debug models` lists the models the account offers.
// The hub's MCP server goes in a profile, $CODEX_HOME/kinetic.config.toml, layered with `-p kinetic`;
// its bearer token is read from an environment variable, so the file is the same for every run.
// Room messages: $CODEX_HOME/hooks.json runs the inbox hook (inbox.ts) on PostToolUse and Stop; its
// additionalContext reaches the model after the tool's output (checked against codex-cli 0.177.1).
// The file is the same for every run (the hook finds the run's inbox from the environment), and
// --dangerously-bypass-hook-trust runs it without the interactive trust prompt.
const toml=(s:string)=>JSON.stringify(s); // a TOML basic string is a JSON string for these values
const n=(v:unknown)=>Number.isSafeInteger(v)&&(v as number)>0?v as number:0;
const TOOL:Record<string,string>={command_execution:'shell',file_change:'edit',web_search:'web_search',mcp_tool_call:'mcp'};

export const codex:Harness={
 name:'codex',label:'Codex',bin:'codex',package:'@openai/codex',limit:'Codex usage limit',delivery:'hook',
 env:home=>({CODEX_HOME:home}),
 launch({bin,home,mcp,model,effort,hook}){
  let profile:string[]=[];
  if(hook){
   mkdirSync(home,{recursive:true,mode:0o700});
   const hooks=JSON.stringify({hooks:{PostToolUse:[{matcher:'*',hooks:[{type:'command',command:hookCommand(hook,'PostToolUse')}]}],
    Stop:[{hooks:[{type:'command',command:hookCommand(hook,'Stop')}]}]}},null,1)+'\n';
   const file=join(home,'hooks.json');
   if(!existsSync(file)||readFileSync(file,'utf8')!==hooks){const tmp=`${file}.${process.pid}.${Date.now()}`;writeFileSync(tmp,hooks,{mode:0o600});renameSync(tmp,file)}
  }
  if(mcp){
   mkdirSync(home,{recursive:true,mode:0o700});
   const file=join(home,'kinetic.config.toml'),tmp=`${file}.${process.pid}.${Date.now()}`;
   writeFileSync(tmp,`# Written by Kinetic for every run: the hub's MCP server. The token comes from ${MCP_TOKEN_ENV}.\n[mcp_servers.kinetic]\nurl = ${toml(mcp.url)}\nbearer_token_env_var = ${toml(MCP_TOKEN_ENV)}\n`,{mode:0o600});
   renameSync(tmp,file);
   profile=['-p','kinetic'];
  }
  return {argv:[bin,'exec','--json','--color','never','--dangerously-bypass-approvals-and-sandbox','--skip-git-repo-check','--ephemeral',...hook?['--dangerously-bypass-hook-trust']:[],...profile,...model?['-m',model]:[],...effort&&codex.efforts!.includes(effort)?['-c',`model_reasoning_effort=${toml(effort)}`]:[],'-'],
   env:(mcp?{[MCP_TOKEN_ENV]:mcp.token}:{}) as Record<string,string>};
 },
 parser(now){
  let usage:Usage={input_tokens:0,output_tokens:0},last='',started=new Set<string>(),failed:string|null=null,ended=false,model:string|null=null;
  return {
   usage:()=>({...usage}),
   models(){const m:Record<string,number>={};if(model)addModel(m,model,usage.input_tokens+usage.output_tokens);return m},
   see(e){
    const out:Signal[]=[];
    if(typeof e.model==='string')model=e.model;
    const item=e.item as Record<string,unknown>|undefined;
    if((e.type==='item.started'||e.type==='item.completed')&&item&&typeof item.id==='string'){
     const type=String(item.type),id=item.id;
     if(type in TOOL&&!started.has(id)){
      started.add(id);
      const mcpTool=type==='mcp_tool_call'?String(item.tool??''):'';
      out.push({kind:'tool',id,name:mcpTool?`mcp__${item.server}__${mcpTool}`:TOOL[type]!,...item.server==='kinetic'&&mcpTool?{kinetic:mcpTool}:{},
       input:type==='mcp_tool_call'?(item.arguments&&typeof item.arguments==='object'?item.arguments:{}) as Record<string,unknown>:type==='command_execution'?{command:item.command}:{}});
     }
     if(e.type==='item.completed'){
      if(type in TOOL){out.push({kind:'tool-result',id,error:item.status==='failed'||(item.error!==null&&item.error!==undefined)||(n(item.exit_code)>0)});out.push({kind:'turn'})}
      if(type==='agent_message'&&typeof item.text==='string')last=item.text;
     }
    }
    if(e.type==='turn.completed'){
     const u=e.usage as Record<string,unknown>|undefined;
     if(u)usage={...usage,input_tokens:usage.input_tokens+n(u.input_tokens),output_tokens:usage.output_tokens+n(u.output_tokens)};
     ended=true;out.push({kind:'turn'},{kind:'final',text:last,error:false});
    }
    if(e.type==='turn.failed'){
     const msg=String((e.error as {message?:unknown}|undefined)?.message??failed??'turn failed');
     ended=true;out.push({kind:'final',text:msg,error:true});
     if(isQuota(msg))out.push({kind:'quota',until:quotaReset(msg,now())});
    }
    // Retries announce themselves; only the last error counts, and only if the turn did not end.
    if(e.type==='error'&&typeof e.message==='string'&&!/^Reconnecting\b/.test(e.message))failed=e.message;
    return out;
   },
   end(){
    if(ended||failed===null)return [];
    const out:Signal[]=[{kind:'final',text:failed,error:true}];
    if(isQuota(failed))out.push({kind:'quota',until:quotaReset(failed,now())});
    return out;
   },
  };
 },
 async status(bin,env){
  try{const p=Bun.spawn([bin,'login','status'],{env,stdin:'ignore',stdout:'ignore',stderr:'ignore'});return await p.exited===0?'ready':'signed-out'}
  catch{return 'unknown'}
 },
 login:{argv:bin=>[bin,'login','--device-auth'],
  help:['Codex prints a link and a code: open the link on any device, sign in with ChatGPT and enter the code.',
   'It uses your ChatGPT plan (Plus, Pro, Business). With an API key instead: printenv OPENAI_API_KEY | codex login --with-api-key']},
 // As codex debug models listed them for a ChatGPT account (December 2026); asked for when signed in.
 models:{list:['gpt-6.3-astra','gpt-6.2-astra','gpt-6.2-sol','gpt-6.1-terra','gpt-6-luna'],
  async ask(bin,env){
   try{
    const d=JSON.parse(await ask([bin,'debug','models'],env));
    return (Array.isArray(d?.models)?d.models:[]).filter((m:any)=>typeof m?.slug==='string'&&m.visibility!=='hide')
     .sort((a:any,b:any)=>(a.priority??99)-(b.priority??99)).map((m:any)=>m.slug as string).slice(0,12);
   }catch{return []}
  }},
 // Reasoning effort: the model_reasoning_effort config key, as `-c` (codex exec --help documents that override). Codex
 // 0.178 knows minimal, low, medium, high, xhigh, max and ultra; a model that does not offer the level refuses the run.
 efforts:['low','medium','high','xhigh','max'],
 // model_reasoning_effort unset: medium.
 defaultEffort:'medium',
 configuredModel(home){
  // Its top-level model, before the first [table].
  try{return /^\s*model\s*=\s*"([^"]{1,120})"/m.exec(readFileSync(join(home,'config.toml'),'utf8').split(/^\s*\[/m)[0]!)?.[1]??null}catch{return null}
 },
};
