import {mkdirSync,mkdtempSync,rmSync,writeFileSync,copyFileSync,existsSync,appendFileSync} from 'node:fs';
import {join} from 'node:path';
import {limits,type JournalEntry,type TaskAssign,type YieldReason} from '../shared/bus';
import type {Method} from './outbox';

// One assignment, start to end: a fresh clone at the task's ref, the previous agent's patch and
// journal if there was one, then `claude -p` with every tool, in that directory. Its stream-json
// events go to the hub as they come (task.journal); after every turn that changed files the
// workspace goes too (task.checkpoint, a diff against the base commit that includes new files);
// the end is task.done, task.yield or task.fail. Nothing here touches the network but git and claude.
export type Send=(method:Method,params:{task:string,attempt:number}&Record<string,unknown>)=>void;
export type Phase='preparing'|'running'|'stopping';
export type Usage={input_tokens:number,output_tokens:number,cost_usd?:number};
// waiting: the agent asked a person to approve something (approval.request) and has no answer yet.
export type Progress={phase:Phase,events:number,lastTool?:string,checkpoints:number,room?:{tool:string,room?:string},usage:Usage,waiting:boolean,handoff?:string};
// A kinetic MCP tool, whatever separator the CLI puts in its name: mcp__kinetic__room.post.
const kineticTool=(name:string)=>name.startsWith('mcp__kinetic__')?name.slice(14):null;
const isApproval=(tool:string)=>/^approval[._]request$/.test(tool);
const isHandoff=(tool:string)=>/^task[._]handoff$/.test(tool);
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
// handed-off: the agent passed the task on (task.handoff); the hub released the attempt, so nothing more is sent for it.
export type RunEnd={outcome:'done'|'yielded'|'failed'|'cancelled'|'handed-off',reason:string,quota?:{until:number}};
export type Stop=YieldReason|'cancel'|'handoff';
export type RunOptions={
 work:string,claude:string,send:Send,
 gitBase?:string, // where repositories are cloned from: https://github.com, or a local path in tests
 env?:Record<string,string|undefined>,
 progress?:(p:Progress)=>void,
 room?:(tool:string,room?:string)=>void, // the agent used one of the hub's room tools
 quota?:(until:number)=>void, // the agent hit a usage limit; called before the yield is sent
 keep?:boolean, // keep the workspace afterwards, for debugging
 now?:()=>Date,
};
const KINETIC_DIR='.kinetic';
const FRAME=limits.frame-4096; // room for the JSON-RPC envelope
const ENTRY=256*1024,CUT=16*1024;

// One stream-json event, made small enough for a frame: long strings are cut, never dropped.
export function fitEntry(e:JournalEntry):JournalEntry{
 if(JSON.stringify(e).length<=ENTRY)return e;
 const cut=(v:unknown):unknown=>typeof v==='string'?(v.length>CUT?v.slice(0,CUT)+`…[${v.length-CUT} more characters cut]`:v)
  :Array.isArray(v)?v.map(cut):v&&typeof v==='object'?Object.fromEntries(Object.entries(v).map(([k,x])=>[k,cut(x)])):v;
 const small=cut(e) as JournalEntry;
 return JSON.stringify(small).length<=ENTRY?small:{type:'kinetic.cut',original:String(e.type??'event'),bytes:JSON.stringify(e).length};
}
// Batches of at most limits.entries events and about a frame's bytes.
export function batches(entries:JournalEntry[]):JournalEntry[][]{
 const out:JournalEntry[][]=[];let cur:JournalEntry[]=[],size=0;
 for(const e of entries.map(fitEntry)){
  const n=JSON.stringify(e).length+1;
  if(cur.length&&(cur.length>=limits.entries||size+n>FRAME*0.8)){out.push(cur);cur=[];size=0}
  cur.push(e);size+=n;
 }
 if(cur.length)out.push(cur);
 return out;
}
const bytes=(s:string)=>Buffer.byteLength(s,'utf8');
function clip(s:string,max:number){if(bytes(s)<=max)return s;let t=Buffer.from(s,'utf8').subarray(0,max-64).toString('utf8');return t.replace(/�$/,'')+'\n…[cut to fit]'}

// What Claude Code says when the account is out of quota. Overload is not quota: it passes.
const QUOTA=/usage limit|limit reached|hit your limit|rate.?limit|out of (?:extra )?usage|credit balance is too low|quota/i;
/** When a quota message says the limit resets, as epoch ms; 0 when it does not say. */
export function quotaReset(text:string,now=new Date()):number{
 const epoch=/\|(\d{10,13})\b/.exec(text);
 if(epoch){const n=Number(epoch[1]);return n<1e12?n*1000:n}
 const at=/resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i.exec(text);
 if(at){
  let h=Number(at[1]);const m=Number(at[2]??0),ap=at[3]?.toLowerCase();
  if(ap==='pm'&&h<12)h+=12;if(ap==='am'&&h===12)h=0;
  if(h>23||m>59)return 0;
  const d=new Date(now.getFullYear(),now.getMonth(),now.getDate(),h,m);
  if(d.getTime()<=now.getTime())d.setDate(d.getDate()+1);
  return d.getTime();
 }
 return 0;
}
export const isQuota=(text:string)=>QUOTA.test(text);

/** The prompt: the role, the task, and how to continue when another agent started it. */
export function buildPrompt(a:TaskAssign):string{
 const what=a.kind==='pr'?'pull request':'issue',url=`https://github.com/${a.repo}/${a.kind==='pr'?'pull':'issues'}/${a.number}`;
 const lines=[a.role.prompt.trim(),'','---',
  `Task: ${what} #${a.number} in ${a.repo}: ${a.title}`,`Link: ${url}`,
  `The repository is checked out in the current directory at ${a.ref}${a.base?` (base ${a.base})`:''}.`];
 if(a.body?.trim())lines.push('',`The ${what}'s description:`,a.body.trim());
 if(a.journal.length||a.patch)lines.push('','Another agent was working on this task and stopped before it finished. '+
  `Its full journal is in ${KINETIC_DIR}/journal.jsonl (one event per line: its messages, tool calls, results and any room messages)`+
  (a.patch?' and its changes are already applied to this checkout':'')+'. Read the journal first, then continue from where it stopped. Do not start over.');
 if(a.mcp)lines.push('',[
  `You can ask other agents, the brain and people for advice in rooms (#task/${a.task}, #${a.repo}, #lobby) with the kinetic MCP tools (rooms_list, room_read, room_post, room_ask); leave a task_note with anything the next agent should know.`,
  'Mention @brain or a person (@LOGIN) when you need advice; other agents only see messages that mention them (@agent:TASK) or are in their own task thread.',
  'Before risky or irreversible actions (deleting large amounts of code, changing CI, touching secrets or credentials) call approval_request {text} and wait for the decision.',
  'You may split off independent parts with task_spawn {role, title, prompt} (the prompt must stand on its own) and collect their results with task_await.',
  "If the task needs different expertise or you cannot finish it, pass it on with task_handoff: to 'queue' with a note for whoever takes it, or to an @agent:TASK that agreed in a room.",
  'Agree in a room first before involving a specific agent.'].join(' '));
 lines.push('','Work in this directory. Do not push and do not open pull requests yourself: the changes you leave in the working tree '+
  'are collected and proposed as a pull request, and your final message is posted on the '+what+'. End with that final message.');
 return lines.join('\n');
}

type Proc={kill:(s?:number|NodeJS.Signals)=>void,exited:Promise<number>};
export function runAgent(a:TaskAssign,o:RunOptions){
 const env={...process.env,...o.env,GIT_TERMINAL_PROMPT:'0'} as Record<string,string>;
 const p:Progress={phase:'preparing',events:0,checkpoints:0,usage:{input_tokens:0,output_tokens:0},waiting:false};
 const usage=usageTracker(),approvals=new Set<string>();let usageDirty=false;
 const tell=()=>o.progress?.({...p});
 let stopping:Stop|null=null,handoffs=new Map<string,string>(),child:Proc|null=null,claude:Proc|null=null,finalizing=false,killer:ReturnType<typeof setTimeout>|undefined;
 let jn=0,cn=0,lastPatch:string|null=null,quota:number|null=null,final:{text:string,error:boolean}|null=null,stderr='';
 const id={task:a.task,attempt:a.attempt};
 mkdirSync(o.work,{recursive:true});
 const dir=mkdtempSync(join(o.work,`${a.repo.replace('/','-')}-${a.number}-`));
 async function run(cmd:string[],input?:string,extra:Record<string,string>={}){
  if(stopping&&!finalizing)throw new Stopped();
  const proc=Bun.spawn(cmd,{cwd:dir,env:{...env,...extra},stdin:input===undefined?'ignore':new Blob([input]),stdout:'pipe',stderr:'pipe'});
  child=proc;
  const [out,err,code]=await Promise.all([new Response(proc.stdout).text(),new Response(proc.stderr).text(),proc.exited]);
  child=null;
  if(stopping&&!finalizing)throw new Stopped();
  return {out,err,code};
 }
 const git=(args:string[],input?:string,extra?:Record<string,string>)=>run(['git',...args],input,extra);
 async function must(args:string[],what:string,input?:string){
  const r=await git(args,input);
  if(r.code)throw new Failed(`${what}: ${r.err.trim().split('\n').slice(-3).join(' ').slice(0,400)||'git exited '+r.code}`);
  return r.out.trim();
 }
 let base='';
 async function prepare(){
  const url=`${(o.gitBase??'https://github.com').replace(/\/$/,'')}/${a.repo}${o.gitBase&&!/^https?:/.test(o.gitBase)?'':'.git'}`;
  await must(['clone','--quiet',url,'.'],`could not clone ${a.repo}`);
  if(a.kind==='pr')await git(['fetch','--quiet','origin',`+refs/pull/${a.number}/head:refs/kinetic/pull`]);
  let sha='';
  for(const c of [a.ref,`origin/${a.ref}`]){const r=await git(['rev-parse','--verify','--quiet',`${c}^{commit}`]);if(!r.code){sha=r.out.trim();break}}
  if(!sha&&!(await git(['fetch','--quiet','origin',a.ref])).code)sha=await must(['rev-parse','FETCH_HEAD^{commit}'],'could not resolve the fetched ref');
  if(!sha)throw new Failed(`could not find ${a.ref} in ${a.repo}`);
  await must(['checkout','--quiet','--detach',sha],`could not check out ${a.ref}`);
  base=sha;
  appendFileSync(join(dir,'.git','info','exclude'),`\n/${KINETIC_DIR}/\n`);
  mkdirSync(join(dir,KINETIC_DIR),{recursive:true});
  if(a.patch){
   writeFileSync(join(dir,KINETIC_DIR,'previous.patch'),a.patch);
   const r=await git(['apply','--3way','--whitespace=nowarn',join(KINETIC_DIR,'previous.patch')]);
   if(r.code)throw new Failed(`could not apply the previous agent's changes to ${a.ref}: ${r.err.trim().split('\n').slice(-3).join(' ').slice(0,400)}`);
   await git(['reset','--quiet']);
   lastPatch=null;
  }
  writeFileSync(join(dir,KINETIC_DIR,'journal.jsonl'),a.journal.map(e=>JSON.stringify(e)).join('\n')+(a.journal.length?'\n':''));
 }
 /** The workspace against the base commit: tracked changes, commits the agent made and new files. */
 async function diff():Promise<string>{
  const index=join(dir,'.git','kinetic-index');
  if(existsSync(join(dir,'.git','index')))copyFileSync(join(dir,'.git','index'),index);else rmSync(index,{force:true});
  const extra={GIT_INDEX_FILE:index};
  const add=await git(['add','-A','--','.'],undefined,extra);if(add.code)throw new Failed(`could not read the workspace: ${add.err.trim().slice(0,200)}`);
  const r=await git(['diff','--cached','--binary','--no-color','--no-ext-diff','--no-renames',base],undefined,extra);
  if(r.code)throw new Failed(`could not diff the workspace: ${r.err.trim().slice(0,200)}`);
  return r.out;
 }
 // Checkpoints run one at a time; a turn that ends while one runs asks for one more after it.
 let chain=Promise.resolve(),again=false,busy=false;
 function checkpoint(){
  if(busy){again=true;return chain}
  busy=true;
  chain=chain.then(async()=>{
   do{again=false;
    try{
     const patch=await diff();
     if(patch===(lastPatch??''))continue;
     if(bytes(JSON.stringify({...id,n:cn+1,patch}))>FRAME){journal([{type:'kinetic.note',text:'workspace too large for a checkpoint'}]);continue}
     lastPatch=patch;o.send('task.checkpoint',{...id,n:++cn,patch});p.checkpoints++;tell();
    }catch(e){if(!(e instanceof Stopped))journal([{type:'kinetic.note',text:`checkpoint failed: ${(e as Error).message}`}])}
   }while(again&&(!stopping||finalizing));
  }).finally(()=>{busy=false});
  return chain;
 }
 function journal(entries:JournalEntry[]){
  for(const b of batches(entries))o.send('task.journal',{...id,n:++jn,entries:b});
  // Usage goes with the batch that changed it, cumulative, so the last one the hub has is the total.
  if(usageDirty){usageDirty=false;o.send('task.usage',{...id,...usage.total()})}
 }
 function seen(e:JournalEntry){
  p.events++;
  const msg=e.message as {content?:unknown}|undefined,content=Array.isArray(msg?.content)?msg!.content as Record<string,unknown>[]:[];
  if(e.type==='assistant')for(const c of content)if(c.type==='tool_use'&&typeof c.name==='string'){
   p.lastTool=c.name;
   const tool=kineticTool(c.name);
   // Passing the task on: the workspace goes to the hub now, so the next agent gets it as it is.
   if(tool&&isHandoff(tool)&&typeof c.id==='string'){const to=(c.input as {to?:unknown}|undefined)?.to;handoffs.set(c.id,typeof to==='string'?to:'queue');void checkpoint()}
   if(tool){const input=c.input as {room?:unknown}|undefined,room=typeof input?.room==='string'?input.room:undefined;p.room={tool,...room?{room}:{}};o.room?.(tool,room)}
   if(tool&&isApproval(tool)&&typeof c.id==='string'){approvals.add(c.id);p.waiting=true}
  }
  if(e.type==='user')for(const c of content)if(c.type==='tool_result'&&typeof c.tool_use_id==='string'){
   if(approvals.delete(c.tool_use_id))p.waiting=approvals.size>0;
   const to=handoffs.get(c.tool_use_id);handoffs.delete(c.tool_use_id);
   // The hub accepted the handoff and released the attempt: this agent is done with the task.
   if(to!==undefined&&!c.is_error){p.handoff=to;stop('handoff')}
  }
  if(e.type==='user'&&content.some(c=>c.type==='tool_result'))void checkpoint();
  if(usage.see(e)){p.usage=usage.total();usageDirty=true}
  const info=e.rate_limit_info as {status?:string,resetsAt?:number}|undefined;
  if(e.type==='rate_limit_event'&&info?.status==='rejected'){quota=typeof info.resetsAt==='number'?(info.resetsAt<1e12?info.resetsAt*1000:info.resetsAt):0;o.quota?.(quota)}
  if(e.type==='result'){
   const text=typeof e.result==='string'?e.result:'';
   final={text,error:!!e.is_error||e.subtype!=='success'};
   if(final.error&&isQuota(text)){quota=quotaReset(text,o.now?.()??new Date());o.quota?.(quota)}
  }
  tell();
 }
 async function agent(){
  const mcp=a.mcp?join(dir,KINETIC_DIR,'mcp.json'):null;
  if(mcp)writeFileSync(mcp,JSON.stringify({mcpServers:{kinetic:{type:'http',url:a.mcp!.url,headers:{Authorization:`Bearer ${a.mcp!.token}`}}}},null,1),{mode:0o600});
  const cmd=[o.claude,'-p','--output-format','stream-json','--verbose','--dangerously-skip-permissions',...mcp?['--mcp-config',mcp,'--strict-mcp-config']:[]];
  if(stopping)throw new Stopped();
  const proc=Bun.spawn(cmd,{cwd:dir,env,stdin:new Blob([buildPrompt(a)]),stdout:'pipe',stderr:'pipe'});
  claude=proc;p.phase='running';tell();
  const errs=(async()=>{for await(const c of proc.stderr as ReadableStream<Uint8Array>){stderr=(stderr+Buffer.from(c).toString()).slice(-4096)}})();
  let rest='';const dec=new TextDecoder();
  for await(const chunk of proc.stdout as ReadableStream<Uint8Array>){
   rest+=dec.decode(chunk,{stream:true});
   const lines=rest.split('\n');rest=lines.pop()!;
   const entries:JournalEntry[]=[];
   for(const line of lines){
    if(!line.trim())continue;
    let e:unknown;try{e=JSON.parse(line)}catch{e={type:'kinetic.output',text:line}}
    if(!e||typeof e!=='object'||Array.isArray(e))e={type:'kinetic.output',text:String(line)};
    entries.push(e as JournalEntry);seen(e as JournalEntry);
   }
   if(entries.length)journal(entries);
  }
  if(rest.trim()){let e:JournalEntry;try{e=JSON.parse(rest)}catch{e={type:'kinetic.output',text:rest}}seen(e);journal([e])}
  const code=await proc.exited;await errs;claude=null;clearTimeout(killer);
  return code;
 }
 async function finish(why:Exclude<RunEnd['outcome'],'done'|'cancelled'>,reason:string,yieldReason?:YieldReason):Promise<RunEnd>{
  if(base){await chain;await checkpoint().catch(()=>{})}
  if(why==='yielded')o.send('task.yield',{...id,reason:yieldReason!});
  else o.send('task.fail',{...id,reason:clip(reason,4000)});
  return {outcome:why,reason,...yieldReason==='quota'?{quota:{until:quota??0}}:{}};
 }
 const end=(async():Promise<RunEnd>=>{
  try{
   try{await prepare()}catch(e){
    if(e instanceof Stopped)return await stopped();
    return await finish('failed',e instanceof Failed?e.message:`could not prepare the workspace: ${(e as Error).message}`);
   }
   let code:number;
   try{code=await agent()}catch(e){
    if(e instanceof Stopped)return await stopped();
    return await finish('failed',`could not start claude: ${(e as Error).message}`);
   }
   if(stopping)return await stopped();
   if(quota!==null)return await finish('yielded','Claude usage limit reached','quota');
   const f=final as {text:string,error:boolean}|null;
   if(!f||f.error||code!==0)return await finish('failed',f?.text?`claude: ${f.text}`:`claude exited with ${code}${stderr.trim()?`: ${stderr.trim().split('\n').slice(-3).join(' ')}`:''}`);
   await chain;
   let patch:string;
   try{patch=await diff()}catch(e){return await finish('failed',(e as Error).message)}
   const done={...id,output:clip(f.text,limits.output),patch,usage:usage.total()};
   if(bytes(JSON.stringify(done))>FRAME)return await finish('failed','the final changes are too large to send to the hub');
   o.send('task.done',done);
   return {outcome:'done',reason:''};
  }finally{
   clearTimeout(killer);
   if(!o.keep)try{rmSync(dir,{recursive:true,force:true})}catch{}
  }
 })();
 // A stop that comes while git or claude runs ends that process; the work done so far goes back.
 async function stopped():Promise<RunEnd>{
  const why=stopping!;
  if(why==='cancel')return {outcome:'cancelled',reason:'cancelled by the hub'};
  // The last state of the workspace goes first, so the next agent starts from exactly here.
  if(base){finalizing=true;await chain;await checkpoint().catch(()=>{})}
  if(why==='handoff')return {outcome:'handed-off',reason:p.handoff??'queue'};
  o.send('task.yield',{...id,reason:why});
  return {outcome:'yielded',reason:why};
 }
 return {
  dir,end,
  progress:()=>({...p}),
  stop,
 };
 /** Hands the attempt back (a yield reason), drops it (cancel: the hub took it already), or ends it after a handoff. */
 function stop(why:Stop,to?:string){
   if(why==='handoff'&&to&&!p.handoff)p.handoff=to;
   if(stopping)return;
   stopping=why;p.phase='stopping';tell();
   if(!base)child?.kill('SIGTERM'); // a clone can take long; a diff cannot
   const c=claude;if(!c)return;
   c.kill('SIGTERM');killer=setTimeout(()=>c.kill('SIGKILL'),5000);
 }
}
class Stopped extends Error{}
class Failed extends Error{}
export type AgentRun=ReturnType<typeof runAgent>;
