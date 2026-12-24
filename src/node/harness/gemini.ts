import {existsSync,mkdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {duration,isQuota,quotaReset} from './quota';
import {MCP_TOKEN_ENV,type Harness,type Signal,type Usage} from './types';
import {hookCommand} from './inbox';
import {addModel,ask} from './ask';

// Google Gemini CLI: `gemini -p '' --output-format stream-json --yolo --skip-trust`, the prompt on
// stdin (gemini puts stdin before the -p text). Checked against gemini-cli 0.73: events are init,
// message (role user, then assistant text with delta:true), tool_use {tool_name, tool_id,
// parameters}, tool_result {tool_id, status, output, error}, error {severity, message} and one
// result {status:'success'|'error', error?:{type,message}, stats:{input_tokens, output_tokens, ...}}.
// No cost is reported. Models: init names the one asked for ('auto' when none was), and the result's
// stats.models the ones that answered, with their tokens (checked against gemini-cli 0.73: a failed
// run lists the models it routed to with 0 tokens). GEMINI_CLI_HOME moves ~/.gemini under ~/.kinetic/gemini. The hub's MCP
// server goes in that user settings.json (headers expand $KINETIC_MCP_TOKEN from the environment,
// so the file is the same for every run); user-level MCP servers only load in a trusted folder,
// hence GEMINI_CLI_TRUST_WORKSPACE. MCP tools are named mcp_<server>_<tool>.
// Room messages: the same settings.json has an AfterTool hook running the inbox hook (inbox.ts), with
// hooksConfig.enabled; gemini appends its hookSpecificOutput.additionalContext to the tool result as
// <hook_context> (read in gemini-cli 0.73's source; not run against a signed-in gemini here). A subagent (invoke_agent)
// runs the hook too, with nothing in its input or environment that tells it from the main agent, whose calls alone are in
// the stream (gemini-cli 0.74.1, run against a mock API): the node holds the messages back until invoke_agent returned.
const dir=(home:string)=>join(home,'.gemini');
const n=(v:unknown)=>Number.isSafeInteger(v)&&(v as number)>0?v as number:0;
function settings(home:string):Record<string,any>{
 try{const s=JSON.parse(readFileSync(join(dir(home),'settings.json'),'utf8'));return s&&typeof s==='object'&&!Array.isArray(s)?s:{}}catch{return {}}
}
function save(home:string,s:Record<string,unknown>){
 mkdirSync(dir(home),{recursive:true,mode:0o700});
 const file=join(dir(home),'settings.json'),tmp=`${file}.${process.pid}.${Date.now()}`;
 writeFileSync(tmp,JSON.stringify(s,null,2)+'\n',{mode:0o600});renameSync(tmp,file);
}
/** Signs Gemini in with an API key: kept in ~/.kinetic/gemini/.gemini/.env, which gemini reads. */
export function geminiApiKey(home:string,key:string){
 if(!/^[A-Za-z0-9_-]{20,200}$/.test(key))throw Error('That does not look like a Gemini API key');
 mkdirSync(dir(home),{recursive:true,mode:0o700});
 writeFileSync(join(dir(home),'.env'),`GEMINI_API_KEY=${key}\n`,{mode:0o600});
 const s=settings(home);save(home,{...s,security:{...s.security,auth:{...s.security?.auth,selectedType:'gemini-api-key'}}});
}

export const gemini:Harness={
 name:'gemini',label:'Gemini CLI',bin:'gemini',package:'@google/gemini-cli',limit:'Gemini quota',delivery:'hook',
 env:home=>({GEMINI_CLI_HOME:home,GEMINI_CLI_TRUST_WORKSPACE:'true',NO_BROWSER:'true'}),
 launch({bin,home,mcp,model,hook}){
  const s=settings(home),servers={...s.mcpServers};
  if(mcp)servers.kinetic={httpUrl:mcp.url,headers:{Authorization:`Bearer $${MCP_TOKEN_ENV}`},trust:true};
  else delete servers.kinetic;
  const {AfterTool:_old,...hooks}={...s.hooks} as Record<string,unknown>,config={...s.hooksConfig};
  if(hook){hooks.AfterTool=[{matcher:'*',hooks:[{type:'command',name:'kinetic-inbox',command:hookCommand(hook,'AfterTool')}]}];config.enabled=true}
  const next={...s,mcpServers:servers,hooks,hooksConfig:config};
  if(JSON.stringify(next)!==JSON.stringify(s))save(home,next);
  return {argv:[bin,'-p','','--output-format','stream-json','--yolo','--skip-trust',...model?['-m',model]:[]],env:(mcp?{[MCP_TOKEN_ENV]:mcp.token}:{}) as Record<string,string>};
 },
 parser(now){
  let usage:Usage={input_tokens:0,output_tokens:0},text='',lastText='',error='',init:string|null=null,used:Record<string,number>={};
  return {
   usage:()=>({...usage}),
   models(){
    if(Object.keys(used).length)return {...used};
    const m:Record<string,number>={};if(init&&init!=='auto')addModel(m,init,usage.input_tokens+usage.output_tokens);return m;
   },
   see(e){
    const out:Signal[]=[];
    if(e.type==='init'&&typeof e.model==='string')init=e.model;
    if(e.type==='message'&&e.role==='assistant'&&typeof e.content==='string'){text+=e.content;if(text.trim())lastText=text}
    if(e.type==='tool_use'&&typeof e.tool_name==='string'){
     text='';
     out.push({kind:'tool',...typeof e.tool_id==='string'?{id:e.tool_id}:{},name:e.tool_name,
      ...e.tool_name.startsWith('mcp_kinetic_')?{kinetic:e.tool_name.slice(12)}:{},...e.tool_name==='invoke_agent'?{subagent:true}:{},input:(e.parameters&&typeof e.parameters==='object'?e.parameters:{}) as Record<string,unknown>});
    }
    if(e.type==='tool_result'&&typeof e.tool_id==='string')out.push({kind:'tool-result',id:e.tool_id,error:e.status==='error'},{kind:'turn'});
    if(e.type==='error'&&e.severity==='error'&&typeof e.message==='string')error=e.message;
    if(e.type==='result'){
     const st=e.stats as Record<string,unknown>|undefined;
     if(st)usage={...usage,input_tokens:Math.max(usage.input_tokens,n(st.input_tokens)),output_tokens:Math.max(usage.output_tokens,n(st.output_tokens))};
     if(st?.models&&typeof st.models==='object'){
      const m:Record<string,number>={};
      for(const [name,u] of Object.entries(st.models as Record<string,Record<string,unknown>>)){const t=n(u?.total_tokens)||n(u?.input_tokens)+n(u?.output_tokens);if(t)addModel(m,name,t)}
      if(Object.keys(m).length)used=m;
     }
     const err=e.error as {type?:unknown,message?:unknown}|undefined;
     if(e.status==='success')out.push({kind:'final',text:lastText.trim(),error:false});
     else{
      const msg=String(err?.message??error??'gemini failed')||'gemini failed';
      out.push({kind:'final',text:msg,error:true});
      if(/QuotaError$/.test(String(err?.type??''))||isQuota(msg)){
       const after=/reset after\s+([\d.hms ]+)/i.exec(msg);
       out.push({kind:'quota',until:after&&duration(after[1]!)?now().getTime()+duration(after[1]!):quotaReset(msg,now())});
      }
     }
    }
    return out;
   },
  };
 },
 async status(_bin,env,home){
  const g=dir(home),s=settings(home),type=s.security?.auth?.selectedType;
  if(env.GEMINI_API_KEY||process.env.GEMINI_API_KEY)return 'ready';
  if(existsSync(join(g,'.env'))&&/^GEMINI_API_KEY=\S/m.test(readFileSync(join(g,'.env'),'utf8')))return 'ready';
  if(type==='oauth-personal'&&existsSync(join(g,'oauth_creds.json')))return 'ready';
  return 'signed-out';
 },
 login:{argv:bin=>[bin],
  help:['Gemini opens its own screen: choose "Sign in with Google", open the link it prints, approve, and paste the',
   'authorization code back. When it shows its prompt, type /quit. (Or answer k to use a Gemini API key instead.)']},
 // As gemini models listed them (0.73); asked for when installed.
 models:{list:['auto','gemini-2.5-pro','gemini-3.5-flash','gemini-3.1-flash-lite'],
  async ask(bin,env){
   try{const d=JSON.parse(await ask([bin,'models','-o','json'],env));return (Array.isArray(d)?d:[]).map((m:any)=>m?.id).filter((x:unknown):x is string=>typeof x==='string').slice(0,12)}
   catch{return []}
  }},
 configuredModel(home){const m=settings(home).model;const name=typeof m==='string'?m:m?.name;return typeof name==='string'&&name&&name!=='auto'?name:null},
};
