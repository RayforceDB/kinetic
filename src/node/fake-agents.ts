// Stand-ins for `codex exec --json`, `gemini --output-format stream-json` and `opencode run --format
// json` in tests (fake-claude.ts is Claude Code's). Each records how it was called, edits the
// workspace like an agent would, and prints events shaped like the real CLI's output (captured from
// codex-cli 0.177, gemini-cli 0.73 and opencode 1.19). The agent is argv[2]:
//   bun fake-agents.ts codex|gemini|opencode ARGS...
// FAKE_MODE (or FAKE_MODE_<AGENT> for one agent): edit (default) · slow (edits, then waits to be stopped) · quota · quota-bare (OpenCode: no reset time) · fail · approval · handoff
// · inbox (OpenCode: calls that name the inbox, a part of inbox.md, then all of it, each step once the file FAKE_GO/N is there)
// · subagent (Gemini: its AfterTool hook run as for a subagent's call, for invoke_agent and for a call after it, what each
//   printed in FAKE_LOG/hook.json; it waits for a message first)
// · finals (Codex: two final answers, the first replayed, commentary between; then finals-failed: the turn fails,
//   finals-exit: exits 1, finals-quota: a usage limit) · legacy (Codex: messages without a phase) · commentary (Codex: only commentary)
// FAKE_RETRY_AFTER: the retry-after header OpenCode's quota sends (default 3600).
import {appendFileSync,existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
const [agent='codex',...argv]=process.argv.slice(2);
const mode=process.env[`FAKE_MODE_${agent.toUpperCase()}`]??process.env.FAKE_MODE??'edit',log=process.env.FAKE_LOG;
const prompt=await new Response(Bun.stdin.stream()).text();
const read=(f:string)=>existsSync(f)?readFileSync(f,'utf8'):null;
const env=Object.fromEntries(['PWD','KINETIC_MCP_TOKEN','CODEX_HOME','GEMINI_CLI_HOME','GEMINI_CLI_TRUST_WORKSPACE','XDG_CONFIG_HOME','XDG_DATA_HOME','OPENCODE_CONFIG_CONTENT','CLAUDE_CONFIG_DIR','KINETIC_INBOX'].map(k=>[k,process.env[k]??null]));
if(log)writeFileSync(join(log,`call-${Date.now()}-${process.pid}.json`),JSON.stringify({agent,argv,prompt,cwd:process.cwd(),env,
 journal:read('.kinetic/journal.jsonl'),readme:read('README.md'),
 codexProfile:process.env.CODEX_HOME?read(join(process.env.CODEX_HOME,'kinetic.config.toml')):null,
 geminiSettings:process.env.GEMINI_CLI_HOME?JSON.parse(read(join(process.env.GEMINI_CLI_HOME,'.gemini','settings.json'))??'null'):null}));
const out=(e:object)=>process.stdout.write(JSON.stringify(e)+'\n');
const forever=()=>new Promise(()=>{setInterval(()=>{},1000)});
function edit(){
 writeFileSync('README.md',(read('README.md')??'')+`edited by fake ${agent}\n`);
 mkdirSync('notes',{recursive:true});writeFileSync('notes/new-file.txt','new\n');
}
const ts=()=>new Date().toISOString();
const until=async(f:()=>boolean)=>{while(!f())await Bun.sleep(20)};

if(agent==='codex'){
 out({type:'thread.started',thread_id:'01a27996-093d-7b42-9d7b-05170c5293cb'});
 out({type:'turn.started'});
 if(mode==='fail'){process.stderr.write('Error: something broke\n');process.exit(1)}
 if(mode==='quota'){
  out({type:'error',message:'Reconnecting... 1/5 (stream disconnected before completion: rate limit)'});
  const msg="You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 3:45 PM.";
  out({type:'error',message:msg});out({type:'turn.failed',error:{message:msg}});process.exit(1);
 }
 out({type:'item.completed',item:{id:'item_0',type:'agent_message',text:'Reading the journal and the code.',phase:'commentary'}});
 const cmd={id:'item_1',type:'command_execution',command:"/bin/bash -lc 'echo edited >> README.md'",aggregated_output:'',exit_code:null,status:'in_progress'};
 out({type:'item.started',item:cmd});edit();
 out({type:'item.completed',item:{...cmd,aggregated_output:'',exit_code:0,status:'completed'}});
 const mcp=(id:string,tool:string,args:object)=>{const it={id,type:'mcp_tool_call',server:'kinetic',tool,arguments:args,result:null,error:null,status:'in_progress'};out({type:'item.started',item:it});return it};
 if(mode==='approval'){mcp('item_2','approval_request',{text:'May I delete the CI config?'});appendFileSync('README.md','waiting\n');await forever()}
 if(mode==='handoff'){const it=mcp('item_3','task_handoff',{to:'agent:t9',note:'needs Rust'});out({type:'item.completed',item:{...it,result:{content:[{type:'text',text:'handed off to agent:t9'}],structured_content:null},status:'completed'}});await forever()}
 if(mode==='slow'){const it=mcp('item_4','room_post',{room:'#lobby',text:'working on it'});out({type:'item.completed',item:{...it,result:{content:[{type:'text',text:'posted'}],structured_content:null},status:'completed'}});await forever()}
 if(mode.startsWith('finals')){
  // As one turn of codex-cli 0.177 gave them in a review (#381): a report, commentary, a correction; an item is replayed.
  const say=(id:string,phase:string,text:string)=>out({type:'item.completed',item:{id,type:'agent_message',text,phase}});
  // FAKE_PHASE_A: the first answer's phase (partial_answer, say).
  const phaseA=process.env.FAKE_PHASE_A??'final_answer';
  say('item_6',phaseA,process.env.FAKE_FINAL_A??'A first answer.\nVERDICT: changes');
  say('item_7','commentary','Checking the empty filter again.');
  say('item_6',phaseA,process.env.FAKE_FINAL_A??'A first answer.\nVERDICT: changes');
  say('item_8','final_answer',process.env.FAKE_FINAL_B??'A second answer.\nVERDICT: changes');
  if(mode==='finals-failed'){out({type:'turn.failed',error:{message:'stream disconnected before completion'}});process.exit(1)}
  if(mode==='finals-quota'){
   const msg="You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 3:45 PM.";
   out({type:'error',message:msg});out({type:'turn.failed',error:{message:msg}});process.exit(1);
  }
 }else if(mode==='legacy'){
  out({type:'item.completed',item:{id:'item_6',type:'agent_message',text:'An older answer.'}});
  out({type:'item.completed',item:{id:'item_7',type:'agent_message',text:'Done, as an older CLI says it.'}});
 }else if(mode!=='commentary')out({type:'item.completed',item:{id:'item_5',type:'agent_message',text:'Done: README updated and a note added.',phase:'final_answer'}});
 out({type:'turn.completed',usage:{input_tokens:36972,cached_input_tokens:33981,cache_write_input_tokens:0,output_tokens:149,reasoning_output_tokens:0}});
 process.exit(mode==='finals-exit'?1:0);
}

if(agent==='gemini'){
 out({type:'init',timestamp:ts(),session_id:'41d78231-5632-4c64-911b-3a7b589db516',model:'auto'});
 out({type:'message',timestamp:ts(),role:'user',content:prompt});
 const stats=(i:number,o:number)=>({total_tokens:i+o,input_tokens:i,output_tokens:o,cached:0,input:i,duration_ms:1200,tool_calls:1,models:{'gemini-3.1-pro':{total_tokens:i+o,input_tokens:i,output_tokens:o,cached:0,input:i}}});
 if(mode==='fail'){process.stderr.write('something broke\n');process.exit(1)}
 if(mode==='quota'){
  out({type:'result',timestamp:ts(),status:'error',error:{type:'TerminalQuotaError',message:'You have exhausted your capacity on this model. Your quota will reset after 2h30m0s.'},stats:stats(0,0)});
  process.exit(1);
 }
 out({type:'message',timestamp:ts(),role:'assistant',content:'Reading the journal ',delta:true});
 out({type:'message',timestamp:ts(),role:'assistant',content:'and the code.',delta:true});
 out({type:'tool_use',timestamp:ts(),tool_name:'run_shell_command',tool_id:'run_shell_command-1',parameters:{command:'echo edited >> README.md'}});edit();
 out({type:'tool_result',timestamp:ts(),tool_id:'run_shell_command-1',status:'success',output:''});
 const call=(id:string,tool:string,parameters:object)=>out({type:'tool_use',timestamp:ts(),tool_name:`mcp_kinetic_${tool}`,tool_id:id,parameters});
 if(mode==='approval'){call('mcp_kinetic_approval_request-2','approval_request',{text:'May I delete the CI config?'});appendFileSync('README.md','waiting\n');await forever()}
 if(mode==='handoff'){call('mcp_kinetic_task_handoff-3','task_handoff',{to:'agent:t9',note:'needs Rust'});out({type:'tool_result',timestamp:ts(),tool_id:'mcp_kinetic_task_handoff-3',status:'success',output:'handed off'});await forever()}
 if(mode==='subagent'){
  const command=JSON.parse(read(join(process.env.GEMINI_CLI_HOME!,'.gemini','settings.json'))!).hooks.AfterTool[0].hooks[0].command as string,printed:string[]=[];
  // As gemini-cli 0.74.1 calls it: nothing in the input tells a subagent's call from the main agent's.
  const hook=(tool_name:string)=>printed.push(Bun.spawnSync(['sh','-c',command],{stdin:new Blob([JSON.stringify({session_id:'41d78231',transcript_path:'/t.jsonl',cwd:process.cwd(),hook_event_name:'AfterTool',timestamp:ts(),tool_name,tool_input:{},tool_response:{llmContent:'ok'}})])}).stdout.toString());
  const use=(tool_name:string,id:string)=>out({type:'tool_use',timestamp:ts(),tool_name,tool_id:id,parameters:{}}),result=(id:string)=>out({type:'tool_result',timestamp:ts(),tool_id:id,status:'success',output:'ok'});
  await until(()=>!!read('.kinetic/inbox.md'));
  use('invoke_agent','a1');
  await until(()=>existsSync('.kinetic/inbox/subagent')); // the subagent's first call comes a model request later
  hook('list_directory');hook('invoke_agent');result('a1');
  await until(()=>!existsSync('.kinetic/inbox/subagent')&&!!read('.kinetic/inbox.md')?.includes('message #42 '));
  use('list_directory','l1');hook('list_directory');result('l1');
  writeFileSync(join(log!,'hook.json'),JSON.stringify(printed));
 }
 if(mode==='slow'){call('mcp_kinetic_room_post-4','room_post',{room:'#lobby',text:'working on it'});out({type:'tool_result',timestamp:ts(),tool_id:'mcp_kinetic_room_post-4',status:'success',output:'posted'});await forever()}
 out({type:'message',timestamp:ts(),role:'assistant',content:'Done: README updated ',delta:true});
 out({type:'message',timestamp:ts(),role:'assistant',content:'and a note added.',delta:true});
 out({type:'result',timestamp:ts(),status:'success',stats:stats(5400,120)});
 process.exit(0);
}

// opencode
const session='ses_d86680fddffe2mmkis86BCDFv3',now=()=>Date.now();
const step=(id:string)=>out({type:'step_start',timestamp:now(),sessionID:session,part:{id:`prt_s${id}`,messageID:`msg_${id}`,sessionID:session,snapshot:'444a8fa',type:'step-start'}});
const finish=(id:string,reason:string,t:{input:number,output:number,reasoning:number,read:number},cost:number)=>out({type:'step_finish',timestamp:now(),sessionID:session,
 part:{id:`prt_f${id}`,reason,snapshot:'db5ed39',messageID:`msg_${id}`,sessionID:session,type:'step-finish',tokens:{total:t.input+t.output+t.reasoning+t.read,input:t.input,output:t.output,reasoning:t.reasoning,cache:{write:0,read:t.read}},cost}});
const tool=(id:string,name:string,input:object,output:string,status='completed')=>out({type:'tool_use',timestamp:now(),sessionID:session,
 part:{type:'tool',tool:name,callID:`call_${id}`,state:{status,input,output,metadata:{truncated:false},title:'',time:{start:now(),end:now()}},id:`prt_t${id}`,sessionID:session,messageID:`msg_${id}`}});
if(mode==='fail'){process.stderr.write('something broke\n');process.exit(1)}
if(mode==='quota'||mode==='quota-bare'){ // quota-bare: no retry-after, so no reset time
 step('1');
 out({type:'error',timestamp:now(),sessionID:session,error:{name:'APIError',data:{message:'Rate limit exceeded: you have used your quota for this period.',statusCode:429,isRetryable:false,
  responseHeaders:{...mode==='quota'?{'retry-after':process.env.FAKE_RETRY_AFTER??'3600'}:{},'content-type':'application/json'}}}});
 process.exit(0); // opencode exits 0 after an error
}
step('1');
tool('1','bash',{command:'echo edited >> README.md'},'(no output)');edit();
finish('1','tool-calls',{input:18651,output:44,reasoning:67,read:1792},0.0021);
step('2');
if(mode==='approval'){appendFileSync('README.md','waiting\n');await forever()} // opencode reports a tool once it finished
if(mode==='handoff'){tool('2','kinetic_task_handoff',{to:'agent:t9',note:'needs Rust'},'handed off to agent:t9');await forever()}
if(mode==='inbox'){
 const go=(n:number)=>until(()=>existsSync(join(process.env.FAKE_GO!,String(n)))),file={filePath:join(process.cwd(),'.kinetic/inbox.md')};
 // OpenCode's read numbers the lines.
 const numbered=(s:string)=>`<path>${file.filePath}</path>\n<type>file</type>\n<content>\n${s.split('\n').map((l,i)=>`${i+1}: ${l}`).join('\n')}\n</content>`;
 await go(1);
 const text=read('.kinetic/inbox.md')!;
 tool('i1','bash',{command:'ls .kinetic/inbox/new'},'000000000000041.txt\n000000000000042.txt\n');
 tool('i2','read',file,text,'error');
 tool('i3','write',{filePath:'notes/n.txt',content:`${text}see .kinetic/inbox.md`},'Wrote file successfully.');
 tool('i4','read',{...file,limit:1},numbered(text.split('\n')[0]!));
 await go(2);
 tool('i5','read',file,numbered(text)); // as it was before a message that came since
 await go(3);
 tool('i6','bash',{command:'cat .kinetic/inbox.md'},read('.kinetic/inbox.md')!);
}
if(mode==='slow'){tool('3','kinetic_room_post',{room:'#lobby',text:'working on it'},'posted');await forever()}
out({type:'text',timestamp:now(),sessionID:session,part:{id:'prt_x',messageID:'msg_2',sessionID:session,type:'text',text:'Done: README updated and a note added.',time:{start:now(),end:now()}}});
finish('2','stop',{input:209,output:3,reasoning:1,read:20480},0.0004);
