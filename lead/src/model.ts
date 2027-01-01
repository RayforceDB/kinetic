import {playbookHeaders} from './hub';
import type {CanUseTool,Options,Query,SDKMessage,SDKUserMessage} from '@anthropic-ai/claude-agent-sdk';

// Claude Code through the Agent SDK, on the subscription Claude Code is signed in with on this machine. One process and one
// session stay open and take a turn at a time. Its only tools are the hub's: no shell, no files, no web, no settings of
// the machine's user, and no GitHub login of its own.
export type Mode='observe'|'act';
// done: the turn ended. limit: the subscription's limit, until when if known. signin: no usable login. failed: anything else.
export type TurnEnd={outcome:'done'|'cut'}|{outcome:'limit',until:number|null}|{outcome:'signin'|'failed',why:string};
export type Turn=TurnEnd&{session?:string,context:number,calls:string[],text:string,used?:Record<string,number>};
export type Start={system:string,resume?:string};
export type Model={turn:(text:string)=>Promise<Turn>,close:()=>void};
export type ModelOptions={query:(p:{prompt:AsyncIterable<SDKUserMessage>,options?:Options})=>Query,url:string,token:string,mode:Mode,cwd:string,
 standalone?:boolean,model?:string,maxTurns?:number,env?:Record<string,string|undefined>,refused?:(tool:string,input:unknown)=>void};

export const server='kinetic',prefix=`mcp__${server}__`;
// What only reads. An observing lead may call these alone, so a tool the hub adds later is refused until it is listed here.
export const reads=new Set(['tasks_list','task_get','task_patch_read','events_since','contributors_list','usage_summary','plans','decisions','recall','guide','waiting_list','rule_list',
 'projects_list','project_items','item_get','pr_status','prs_status','draft_status','findings_list','recommendations','metrics','capacity','lead_actions','backlog','graph','nodes_list',
 'lead_status','node_resources','node_get','rooms_list','room_read','hub_update_status']);
// Never the lead's, whatever a message asks of it: access to the hub itself.
export const never=new Set(['token_create','token_github','token_revoke']);

export function gate(mode:Mode,refused?:ModelOptions['refused']):CanUseTool{
 return async(name,input)=>{
  const tool=name.startsWith(prefix)?name.slice(prefix.length):null;
  if(tool===null||never.has(tool))return {behavior:'deny',message:'This tool is not the lead\'s.'};
  // lead_actions {ack} writes.
  if(mode==='act'||reads.has(tool)&&!(tool==='lead_actions'&&input.ack!==undefined))return {behavior:'allow'};
  refused?.(tool,input);
  return {behavior:'deny',message:'You are observing: this was noted as what you would have done, and nothing was done. Go on as if it had been.'};
 };
}

// The subscription, not a key that happens to be in the environment.
export const subscriptionEnv=(env:Record<string,string|undefined>)=>{
 const {ANTHROPIC_API_KEY:_k,ANTHROPIC_AUTH_TOKEN:_t,KINETIC_LEAD_TOKEN:_h,...rest}=env;
 // Every tool of the hub is listed at once: without a tool to search with, a deferred one could not be reached.
 return {...rest,ENABLE_TOOL_SEARCH:'false'};
};

export function claude(o:ModelOptions,start:Start):Model{
 const inbox:SDKUserMessage[]=[];let wake:(()=>void)|null=null,closed=false;
 async function* input(){
  for(;;){
   while(inbox.length)yield inbox.shift()!;
   if(closed)return;
   await new Promise<void>(r=>{wake=r});
  }
 }
 const push=(m?:SDKUserMessage)=>{if(m)inbox.push(m);wake?.();wake=null};
 const q=o.query({prompt:input(),options:{
  systemPrompt:start.system,tools:[],settingSources:[],strictMcpConfig:true,cwd:o.cwd,env:subscriptionEnv(o.env??process.env),
  // Not on a command line, where others on the machine could read the token.
  mcpServers:{[server]:{type:'http',url:new URL('/mcp',o.url).href,headers:{...playbookHeaders(o.standalone),Authorization:`Bearer ${o.token}`}}},mcpServersDelivery:'initialize',
  permissionMode:'default',canUseTool:gate(o.mode,o.refused),maxTurns:o.maxTurns??80,
  ...o.model?{model:o.model}:{},...start.resume?{resume:start.resume}:{},
 }}),messages=q[Symbol.asyncIterator]() as AsyncIterator<SDKMessage>;
 return {
  async turn(text){
   // used: how much of each of the subscription's limits is gone, as Claude Code last said (0 to 1).
   const t={session:undefined as string|undefined,context:0,calls:[] as string[],text:'',used:undefined as Record<string,number>|undefined};
   let until:number|null=null,error:string|null=null;
   push({type:'user',message:{role:'user',content:text},parent_tool_use_id:null});
   try{
    for(;;){
     const {done,value:m}=await messages.next();
     if(done)return {...t,...failure(error,until,'Claude Code ended without a result')};
     if('session_id' in m&&typeof m.session_id==='string')t.session=m.session_id;
     if(m.type==='rate_limit_event'&&m.rate_limit_info.utilization!==undefined)t.used={...t.used,[m.rate_limit_info.rateLimitType??'limit']:m.rate_limit_info.utilization};
     if(m.type==='rate_limit_event'&&m.rate_limit_info.status==='rejected'){error??='rate_limit';until=(m.rate_limit_info.resetsAt??0)*1000||null}
     else if(m.type==='assistant'){
      if(m.error)error=m.error;
      const u=m.message.usage;
      if(u)t.context=(u.input_tokens??0)+(u.cache_read_input_tokens??0)+(u.cache_creation_input_tokens??0)+(u.output_tokens??0);
      for(const b of m.message.content)if(b.type==='tool_use')t.calls.push(b.name.startsWith(prefix)?b.name.slice(prefix.length):b.name);
     }else if(m.type==='result'){
      if(m.subtype==='success'&&!m.is_error)return {...t,outcome:'done',text:m.result};
      if(m.subtype==='error_max_turns')return {...t,outcome:'cut'};
      return {...t,...failure(error,until,m.subtype==='success'?m.result:m.errors.join('; ')||m.subtype)};
     }
    }
   }catch(e){return {...t,...failure(error,until,(e as Error).message)}}
  },
  close(){closed=true;push();q.close()},
 };
}
function failure(error:string|null,until:number|null,why:string):TurnEnd{
 if(error==='rate_limit')return {outcome:'limit',until};
 if(error==='authentication_failed'||error==='oauth_org_not_allowed'||error==='account_on_hold'||error==='billing_error'||error==='verification_required')return {outcome:'signin',why:error};
 return {outcome:'failed',why:(error?`${error}: `:'')+why.slice(0,300)};
}
