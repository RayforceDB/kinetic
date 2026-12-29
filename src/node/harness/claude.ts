import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import type {JournalEntry} from '../../shared/bus';
import {isQuota,quotaReset} from './quota';
import type {Harness,Signal,Usage} from './types';
import {hookCommand} from './inbox';
import {addModel} from './ask';
import {verdictOf,type Verdict} from '../../shared/verdict';

// Models: system init names the session's model, every assistant message its own (a subagent may
// run on another), and the result's modelUsage has the tokens of each (checked against 2.1.347).
// Claude Code: `claude -p --output-format stream-json --verbose --dangerously-skip-permissions`,
// the prompt on stdin, the hub's MCP server from a per-run --mcp-config. Events: system init,
// assistant messages (text and tool_use blocks, usage per message), user messages (tool_result
// blocks), rate_limit_event, and a result with the final text, totals and cost; another system init,
// turn and result follow when a background job ends after it (task_notification, finalPicker).
// Room messages: --settings adds PostToolUse and Stop hooks that run the inbox hook (inbox.ts); its
// hookSpecificOutput.additionalContext reaches the model after the tool result, also in -p mode
// (checked against Claude Code 2.1.347). A subagent's tools run it too, with its agent_id in the hook's input, which the
// main agent's calls and its Stop lack (checked against 2.1.352). Claude Code ends the turn at the 9th Stop in a row that a
// hook blocks, and what that one printed is lost: CLAUDE_CODE_STOP_HOOK_BLOCK_CAP raises that. Each block shows at least
// one waiting message, so the turn still ends.
/** Usage from stream-json: per assistant message (deduplicated by message id), then the result's totals. */
export function usageTracker(){
 const byMessage=new Map<string,{i:number,o:number}>(),results={i:0,o:0};let total:Usage={input_tokens:0,output_tokens:0},last=JSON.stringify(total);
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
    // A result's usage is its own turns only: after a background job's notification the CLI runs
    // another turn and ends it with a second result (#100), so the results add up, each counted once.
    const u=e.usage as Record<string,unknown>|undefined;
    if(u&&typeof u==='object'){results.i+=inTokens(u);results.o+=outTokens(u)}
    total={...total,input_tokens:Math.max(total.input_tokens,results.i),output_tokens:Math.max(total.output_tokens,results.o)};
    if(typeof e.total_cost_usd==='number'&&Number.isFinite(e.total_cost_usd)&&e.total_cost_usd>=0)total={...total,cost_usd:e.total_cost_usd};
   }
   const now=JSON.stringify(total);if(now===last)return false;last=now;return true;
  },
  total:()=>({...total}),
 };
}
/** The models a stream-json run used, by tokens: per assistant message until the result's modelUsage says. */
export function modelTracker(){
 const byMessage=new Map<string,{model:string,n:number}>();let init:string|null=null,final:Record<string,number>|null=null;
 const n=(u:Record<string,unknown>|undefined,keys:string[])=>u?keys.reduce((s,k)=>s+(Number.isSafeInteger(u[k])&&(u[k] as number)>0?u[k] as number:0),0):0;
 return {
  see(e:JournalEntry){
   if(e.type==='system'&&e.subtype==='init'&&typeof e.model==='string')init=e.model;
   const msg=e.message as {id?:unknown,model?:unknown,usage?:Record<string,unknown>}|undefined;
   if(e.type==='assistant'&&typeof msg?.model==='string'&&msg.model!=='<synthetic>'){
    const key=typeof msg.id==='string'?msg.id:`#${byMessage.size}`;
    const t=n(msg.usage,['input_tokens','cache_creation_input_tokens','cache_read_input_tokens','output_tokens']);
    byMessage.set(key,{model:msg.model,n:Math.max(byMessage.get(key)?.n??0,t)});
   }
   if(e.type==='result'&&e.modelUsage&&typeof e.modelUsage==='object'){
    const m:Record<string,number>={};
    for(const [name,u] of Object.entries(e.modelUsage as Record<string,Record<string,unknown>>))
     addModel(m,name,n(u,['inputTokens','outputTokens','cacheReadInputTokens','cacheCreationInputTokens']));
    if(Object.keys(m).length)final=m;
   }
  },
  models():Record<string,number>{
   if(final)return {...final};
   const m:Record<string,number>={};
   for(const v of byMessage.values())addModel(m,v.model,v.n);
   if(!Object.keys(m).length&&init)addModel(m,init,0);
   return m;
  },
 };
}
// The lines the hub reads in a final message (agent-run.ts LINES, a role's own PATHS, ACCEPT and RECOMMEND),
// at the start of a line, Markdown emphasis or a list marker around the key allowed as verdictOf allows it.
export const hubLine=/^[\s>*_`-]*(?:VERDICT|SCOPE|RAN|CHECKED|PATHS|ACCEPT|FINDING|RECOMMEND)[*_`]*[ \t]*:/i;
const findingLine=/^[\s>*_`-]*FINDING[*_`]*[ \t]*:/i;
/** Whether a final message says anything the hub reads: a structured report, as against a plain reply. */
export const hasHubLines=(text:string)=>text.split('\n').some(l=>hubLine.test(l));
/**
 * The report with a later plain reply put in before its closing lines (the run of hub-read lines it
 * ends with, a FINDING's evidence lines included), so they stay its last lines: the verdict the hub
 * reads stays the last line, also when the output is cut to fit (agent-run.ts clip). A report with no
 * closing lines gets the reply at its end.
 */
export function withAddendum(report:string,addendum:string):string{
 const add=addendum.trim();
 if(!add)return report;
 const lines=report.trimEnd().split('\n');
 let start=-1,evidence=false;
 for(let i=0;i<lines.length;i++){
  const l=lines[i]!;
  if(hubLine.test(l)){if(start<0)start=i;evidence=findingLine.test(l)}
  else if(!l.trim())evidence=false;
  else if(!evidence)start=-1;
 }
 if(start<0)return `${report.trimEnd()}\n\n${add}`;
 const body=lines.slice(0,start).join('\n').trimEnd();
 return `${body?body+'\n\n':''}${add}\n\n${lines.slice(start).join('\n')}`;
}
// A verdict line as hasHubLines reads one; how strict each verdict is, a report that gives none (inconclusive)
// counted above comment, so that a later approval or comment does not settle it.
const verdictLine=/^[\s>*_`-]*VERDICT[*_`]*[ \t]*:/i;
const strictness=(v:Verdict|null)=>v==='changes'?3:v===null?2:v==='comment'?1:0;
/**
 * A late result (after a background job's notification) merged into the report: its text without its verdict
 * lines and without the hub-read lines the report already has, put in before the report's closing lines
 * (withAddendum), so the report's one verdict stays the last line. When the late result gave a less strict
 * verdict than the report's, a line says the two disagree and the report's stands: it fails closed.
 */
export function supplement(report:string,late:string):string{
 const has=new Set(report.split('\n').filter(l=>hubLine.test(l)).map(l=>l.trim()));
 const add=late.split('\n').filter(l=>!verdictLine.test(l)&&!(hubLine.test(l)&&has.has(l.trim()))).join('\n').replace(/\n{3,}/g,'\n\n');
 const was=verdictOf(report),now=verdictOf(late);
 const disagree=now!==null&&now!==was?`The two results disagree: a later result gave the verdict ${now}, this report ${was??'none'}. The report's stands, as the stricter.`:'';
 return withAddendum(report,[add.trim(),disagree].filter(Boolean).join('\n\n'));
}
/**
 * Which result is the run's answer. Each result is a final, the last one wins, except one case (#100, #219):
 * a background job the agent started finishes after its report, the CLI tells the agent
 * (system task_notification) and the agent answers again in a new result. That answer adds to the report
 * (supplement) rather than replacing it, unless it gives a stricter verdict than the report's (a correction:
 * it is a new report and replaces it); one that failed fails the run, as any failure does. A later
 * approval never relaxes a report that asked for changes or gave no verdict.
 */
export function finalPicker(){
 let report:string|null=null,notified=false;
 return {
  see(e:JournalEntry):{text:string,error:boolean}|null{
   if(e.type==='system'&&e.subtype==='task_notification'){notified=true;return null}
   if(e.type!=='result')return null;
   const text=typeof e.result==='string'?e.result:'',error=!!e.is_error||e.subtype!=='success';
   const late=notified&&report!==null&&!error;
   notified=false;
   if(error){report=null;return {text,error}}
   const now=verdictOf(text),stricter=now!==null&&strictness(now)>strictness(verdictOf(report));
   report=late&&!stricter?supplement(report!,text):text;
   return {text:report,error:false};
  },
 };
}
// A kinetic MCP tool, whatever separator the CLI puts in its name: mcp__kinetic__room_post.
const kinetic=(name:string)=>name.startsWith('mcp__kinetic__')?name.slice(14):undefined;

export const claude:Harness={
 name:'claude',label:'Claude Code',bin:'claude',limit:'Claude usage limit',delivery:'hook',
 env:home=>({CLAUDE_CONFIG_DIR:home,DISABLE_AUTOUPDATER:'1'}),
 // `--resume ID` goes on with a session kept under CLAUDE_CONFIG_DIR/projects/<working directory>: only from the same path.
 session:e=>e.type==='system'&&e.subtype==='init'&&typeof e.session_id==='string'?e.session_id:null,
 launch({bin,kinetic:dir,mcp,hook,model,effort,session}){
  const file=mcp?join(dir,'mcp.json'):null;
  if(file)writeFileSync(file,JSON.stringify({mcpServers:{kinetic:{type:'http',url:mcp!.url,headers:{Authorization:`Bearer ${mcp!.token}`}}}},null,1),{mode:0o600});
  const settings=hook?['--settings',JSON.stringify({hooks:{
   PostToolUse:[{matcher:'*',hooks:[{type:'command',command:hookCommand(hook,'PostToolUse')}]}],
   Stop:[{hooks:[{type:'command',command:hookCommand(hook,'Stop')}]}]}})]:[];
  return {argv:[bin,'-p','--output-format','stream-json','--verbose','--dangerously-skip-permissions',...session?['--resume',session]:[],...file?['--mcp-config',file,'--strict-mcp-config']:[],...model?['--model',model]:[],...effort&&claude.efforts!.includes(effort)?['--effort',effort]:[],...settings],env:(hook?{CLAUDE_CODE_STOP_HOOK_BLOCK_CAP:'1000'}:{}) as Record<string,string>};
 },
 parser(now){
  const usage=usageTracker(),models=modelTracker(),pick=finalPicker();
  return {
   usage:usage.total,models:models.models,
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
    usage.see(e);models.see(e);
    const info=e.rate_limit_info as {status?:string,resetsAt?:number}|undefined;
    if(e.type==='rate_limit_event'&&info?.status==='rejected')out.push({kind:'quota',until:typeof info.resetsAt==='number'?(info.resetsAt<1e12?info.resetsAt*1000:info.resetsAt):0});
    const f=pick.see(e);
    if(f){
     out.push({kind:'final',...f});
     if(f.error&&isQuota(f.text))out.push({kind:'quota',until:quotaReset(f.text,now())});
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
 // Claude Code's own aliases (claude --help: "an alias for the latest model"); a full name like claude-opus-5-5 works too.
 models:{list:['fable','opus','sonnet','haiku']},
 // claude --help: "--effort <level>  Effort level for the current session (low, medium, high, xhigh, max)" (checked
 // against 2.1.345). Its own config's effortLevel is not read in -p mode (#81), so the option is the way.
 efforts:['low','medium','high','xhigh','max'],
 // Unset, -p runs at medium (output_config.effort in its requests, 2.1.345; #81).
 defaultEffort:'medium',
 configuredModel(home){
  // The model in Kinetic's own Claude Code config (~/.kinetic/claude/settings.json), which -p mode follows. Not
  // ~/.claude/settings.json on the contributor's computer: that one does not reach the container.
  try{const m=JSON.parse(readFileSync(join(home,'settings.json'),'utf8'))?.model;return typeof m==='string'&&m?m:null}catch{return null}
 },
 // A role's tiers as Claude Code's aliases for the latest model of each family (#84); a model the
 // contributor named is of the family its name says (fable is above opus).
 tiers:{fast:'haiku',standard:'sonnet',strong:'opus'},
 tierOf:model=>/haiku/i.test(model)?'fast':/sonnet/i.test(model)?'standard':/opus|fable/i.test(model)?'strong':null,
};
