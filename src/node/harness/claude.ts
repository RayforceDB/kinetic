import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import type {JournalEntry} from '../../shared/bus';
import {isQuota,quotaReset} from './quota';
import type {Harness,Signal,Usage} from './types';
import {hookCommand} from './inbox';

// Claude Code: `claude -p --output-format stream-json --verbose --dangerously-skip-permissions`,
// the prompt on stdin, the hub's MCP server from a per-run --mcp-config. Events: system init,
// assistant messages (text and tool_use blocks, usage per message), user messages (tool_result
// blocks), rate_limit_event, and one result with the final text, totals and cost.
// Room messages: --settings adds PostToolUse and Stop hooks that run the inbox hook (inbox.ts); its
// hookSpecificOutput.additionalContext reaches the model after the tool result, also in -p mode
// (checked against Claude Code 2.1.347).
/** Usage from stream-json: per assistant message (deduplicated by message id), then the result's totals. */
export function usageTracker(){
 const byMessage=new Map<string,{i:number,o:number}>();let total:Usage={input_tokens:0,output_tokens:0},last=JSON.stringify(total);
 const inTokens=(u:Record<string,unknown>)=>['input_tokens','cache_creation_input_tokens','cache_read_input_tokens'].reduce((n,k)=>n+(Number.isSafeInteger(u[k])?u[k] as number:0),0);
 const outTokens=(u:Record<string,unknown>)=>Number.isSafeInteger(u.output_tokens)?u.output_tokens as number:0;
 return {
  /** Takes one event; true when the totals changed. */
  see(e:JournalEntry):boolean{
   const msg=e.message as {id?:unknown,usage?:Record<string,unknown>}|undefined;
   if(e.type==='assistant'&&msg?.usage&&typeof msg.usage==='object'){
    const key=typeof msg.id==='string'?msg.id:`#${byMessage.size}`;
    const prev=byMessage.get(key),cur={i:inTokens(msg.usage),o:outTokens(msg.usage)};
    byMessage.set(key,{i:Math.max(prev?.i??0,cur.i),o:Math.max(prev?.o??0,cur.o)});
    let i=0,o=0;for(const v of byMessage.values()){i+=v.i;o+=v.o}
    total={...total,input_tokens:i,output_tokens:o};
   }
   if(e.type==='result'){
    const u=e.usage as Record<string,unknown>|undefined;
    if(u&&typeof u==='object')total={...total,input_tokens:Math.max(total.input_tokens,inTokens(u)),output_tokens:Math.max(total.output_tokens,outTokens(u))};
    if(typeof e.total_cost_usd==='number'&&Number.isFinite(e.total_cost_usd)&&e.total_cost_usd>=0)total={...total,cost_usd:e.total_cost_usd};
   }
   const now=JSON.stringify(total);if(now===last)return false;last=now;return true;
  },
  total:()=>({...total}),
 };
}
// A kinetic MCP tool, whatever separator the CLI puts in its name: mcp__kinetic__room_post.
const kinetic=(name:string)=>name.startsWith('mcp__kinetic__')?name.slice(14):undefined;

export const claude:Harness={
 name:'claude',label:'Claude Code',bin:'claude',limit:'Claude usage limit',delivery:'hook',
 env:home=>({CLAUDE_CONFIG_DIR:home,DISABLE_AUTOUPDATER:'1'}),
 launch({bin,kinetic:dir,mcp,hook,model}){
  const file=mcp?join(dir,'mcp.json'):null;
  if(file)writeFileSync(file,JSON.stringify({mcpServers:{kinetic:{type:'http',url:mcp!.url,headers:{Authorization:`Bearer ${mcp!.token}`}}}},null,1),{mode:0o600});
  const settings=hook?['--settings',JSON.stringify({hooks:{
   PostToolUse:[{matcher:'*',hooks:[{type:'command',command:hookCommand(hook,'PostToolUse')}]}],
   Stop:[{hooks:[{type:'command',command:hookCommand(hook,'Stop')}]}]}})]:[];
  return {argv:[bin,'-p','--output-format','stream-json','--verbose','--dangerously-skip-permissions',...file?['--mcp-config',file,'--strict-mcp-config']:[],...model?['--model',model]:[],...settings],env:{}};
 },
 parser(now){
  const usage=usageTracker();
  return {
   usage:usage.total,
   see(e){
    const out:Signal[]=[];
    const msg=e.message as {content?:unknown}|undefined,content=Array.isArray(msg?.content)?msg!.content as Record<string,unknown>[]:[];
    if(e.type==='assistant')for(const c of content)if(c.type==='tool_use'&&typeof c.name==='string')
     out.push({kind:'tool',...typeof c.id==='string'?{id:c.id}:{},name:c.name,kinetic:kinetic(c.name),input:(c.input&&typeof c.input==='object'?c.input:{}) as Record<string,unknown>});
    if(e.type==='user'){
     let results=false;
     for(const c of content)if(c.type==='tool_result'&&typeof c.tool_use_id==='string'){results=true;out.push({kind:'tool-result',id:c.tool_use_id,error:!!c.is_error})}
     if(results)out.push({kind:'turn'});
    }
    usage.see(e);
    const info=e.rate_limit_info as {status?:string,resetsAt?:number}|undefined;
    if(e.type==='rate_limit_event'&&info?.status==='rejected')out.push({kind:'quota',until:typeof info.resetsAt==='number'?(info.resetsAt<1e12?info.resetsAt*1000:info.resetsAt):0});
    if(e.type==='result'){
     const text=typeof e.result==='string'?e.result:'',error=!!e.is_error||e.subtype!=='success';
     out.push({kind:'final',text,error});
     if(error&&isQuota(text))out.push({kind:'quota',until:quotaReset(text,now())});
    }
    return out;
   },
  };
 },
 async status(bin,env){
  try{
   const p=Bun.spawn([bin,'auth','status','--json'],{env,stdin:'ignore',stdout:'pipe',stderr:'ignore'});
   const text=await new Response(p.stdout).text();await p.exited;
   return JSON.parse(text).loggedIn===true?'ready':'signed-out';
  }catch{return 'unknown'}
 },
 login:{argv:bin=>[bin,'auth','login'],help:['Claude prints a link: open it in your browser, approve, and paste the code back here.','It uses your Claude subscription (Pro or Max) or an Anthropic Console account.']},
};
