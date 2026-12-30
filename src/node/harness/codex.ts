import {existsSync,mkdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {isQuota,quotaReset} from './quota';
import {MCP_TOKEN_ENV,type Harness,type Signal,type Usage} from './types';
import {hookCommand} from './inbox';
import {addModel,ask} from './ask';
import {verdictLine,verdictOf,verdictsIn,type Verdict} from '../../shared/verdict';
import {hubLine} from './claude';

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
const findingLine=/^[\s>*_`-]*FINDING[*_`]*[ \t]*:/i;
type Decision={verdict:Verdict|null,note:string};
/**
 * The decision of a turn's final answers, each distinct item in order, before any text is left out as a repeat:
 * the last answer that gives a verdict decides, in either direction. One that gives none after an approval withholds
 * it; after a request for changes or a comment, that stands. One that approves and also gives another verdict asks
 * for changes when it gives that, and otherwise approves nothing. An answer's verdict is verdictOf's reading of it.
 */
function decide(answers:string[]):Decision{
 let d:Decision={verdict:null,note:''};
 for(const a of answers){
  if(!a.trim())continue;
  const own=verdictOf(a),all=verdictsIn(a);
  if(own==='approve'&&all.size>1){
   const v=all.has('changes')?'changes':null;
   d={verdict:v,note:`(An answer approves but also gives the verdict ${[...all].filter(x=>x!=='approve').join(' and ')}: ${v?'the request for changes stands':'the approval is withheld'}.)`};
  }else if(own!==null)d={verdict:own,note:''};
  else if(d.verdict==='approve')d={verdict:null,note:'(An earlier answer approved, a later one gave no verdict: the approval is withheld.)'};
 }
 return d;
}

/**
 * The report of a run whose agent gave several answers (agent_message items with phase final_answer or partial_answer,
 * #381).
 * The decision is taken from every answer first (decide); then each text is kept in order, once, without any verdict
 * line (verdictLine, as the hub reads one), and the report ends with one short VERDICT line, so agent-run.ts clip
 * keeps it as the last line and the hub and GitHub read that decision and no other. When nothing is decided because
 * an approval was withheld, a note saying so is the last line instead. A hub-read line (PATHS, ACCEPT, FINDING...)
 * that a later answer repeats is kept once, in the later answer, a FINDING with its evidence lines.
 * One answer is the report as it is.
 */
export function finalReport(answers:string[]):string{
 if(answers.length<=1)return answers[0]??'';
 const {verdict,note}=decide(answers);
 const seen=new Set<string>(),list:string[]=[];
 for(const a of answers)if(a.trim()&&!seen.has(a.trim())){seen.add(a.trim());list.push(a)}
 // One text that already reads as decided is the report as it is.
 if(list.length<=1&&!note&&verdictOf(list[0])===verdict&&verdictsIn(list[0]??'').size<=1)return list[0]??'';
 const later=new Set<string>();
 const parts=[...list].reverse().map(a=>{
  let evidence=false;
  const lines=a.split('\n').filter(l=>{
   if(verdictLine.test(l))return evidence=false;
   if(hubLine.test(l)){
    const again=later.has(l.trim());
    evidence=again&&findingLine.test(l);
    return !again;
   }
   if(!l.trim())evidence=false;
   return !evidence;
  });
  for(const l of lines)if(hubLine.test(l))later.add(l.trim());
  return lines.join('\n').replace(/\n{3,}/g,'\n\n').trim();
 }).reverse().filter(Boolean);
 const body=[...parts,...note?[note]:[]].join('\n\n');
 return verdict?`${body}${body?'\n':''}VERDICT: ${verdict}`:body;
}

export const codex:Harness={
 name:'codex',label:'Codex',bin:'codex',package:'@openai/codex',limit:'Codex usage limit',delivery:'hook',
 env:home=>({CODEX_HOME:home}),
 // `codex exec OPTIONS resume ID -` goes on with a thread kept under CODEX_HOME/sessions; --ephemeral keeps none.
 session:e=>e.type==='thread.started'&&typeof e.thread_id==='string'?e.thread_id:null,
 launch({bin,home,mcp,model,effort,hook,session,keep}){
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
  return {argv:[bin,'exec','--json','--color','never','--dangerously-bypass-approvals-and-sandbox','--skip-git-repo-check',...session||keep?[]:['--ephemeral'],...hook?['--dangerously-bypass-hook-trust']:[],...profile,...model?['-m',model]:[],...effort&&codex.efforts!.includes(effort)?['-c',`model_reasoning_effort=${toml(effort)}`]:[],...session?['resume',session]:[],'-'],
   env:(mcp?{[MCP_TOKEN_ENV]:mcp.token}:{}) as Record<string,string>};
 },
 parser(now){
  // The answers by item id, in order: final_answer, and partial_answer, which codex-cli 0.177 documents as stable
  // answer text that more output may follow (protocol MessagePhase::PartialAnswer), so a review given as a partial
  // answer and then acknowledged in a final one keeps both. A replayed item id keeps its first place (its text the
  // latest); the same text under a new id is a later answer. An agent_message without a phase (an older CLI) is
  // only the answer when no message says it is one, the last of them as before. Commentary is never the answer:
  // a turn with commentary alone has an empty report.
  let usage:Usage={input_tokens:0,output_tokens:0},last='',started=new Set<string>(),failed:string|null=null,ended=false,model:string|null=null;
  const finals=new Map<string,string>();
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
      if(type==='agent_message'&&typeof item.text==='string'){
       if(item.phase==='final_answer'||item.phase==='partial_answer')finals.set(id,item.text);
       else if(item.phase===undefined||item.phase===null)last=item.text;
      }
     }
    }
    if(e.type==='turn.completed'){
     const u=e.usage as Record<string,unknown>|undefined;
     if(u)usage={...usage,input_tokens:usage.input_tokens+n(u.input_tokens),output_tokens:usage.output_tokens+n(u.output_tokens)};
     ended=true;out.push({kind:'turn'},{kind:'final',text:finals.size?finalReport([...finals.values()]):last,error:false});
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
