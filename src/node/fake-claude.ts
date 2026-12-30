// A stand-in for `claude -p --output-format stream-json --verbose` in tests. It records how it was
// called, edits the workspace like an agent would, and prints events shaped like the real CLI's.
// FAKE_MODE (or FAKE_MODE_<AGENT> for one agent): edit (default) · slow (edits, then waits to be stopped) · quota · fail · approval · handoff
// · notify, notify-long, notify-correction, notify-error, notify-subtype, two-results (two results, see below)
// · late-same, late-same-long, late-relax, late-repeat (a review, then a late result with lines of its own, #219)
// · progress, progress-twice, check-inside (a review whose check runs in the background, #270)
// · review-long (a review report longer than the hub takes, ending in VERDICT: changes) · inbox (after its first tool, runs the PostToolUse hook from --settings until it prints a room message, and says what it heard)
// · room-read (calls room_read with a message waiting in its inbox, its hook run after each tool that succeeds; see below)
// · steps: FAKE_STEPS is a JSON list of turns, each {path: hex bytes, or {hex, repeat}} written exactly, a key '$ COMMAND' run with sh; before turn i>0 it waits
//   for the file FAKE_GO/i (its only other edit is README.md, without a turn); FAKE_HOLD=1 waits to be stopped after the last turn, else it finishes as edit does
// FAKE_SAY: lines added to edit's final message.
import {appendFileSync,existsSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
const mode=process.env.FAKE_MODE_CLAUDE??process.env.FAKE_MODE??'edit',log=process.env.FAKE_LOG;
const prompt=await new Response(Bun.stdin.stream()).text();
if(log)writeFileSync(join(log,`call-${Date.now()}-${process.pid}.json`),JSON.stringify({argv:process.argv.slice(2),prompt,cwd:process.cwd(),
 journal:existsSync('.kinetic/journal.jsonl')?readFileSync('.kinetic/journal.jsonl','utf8'):null,
 mcp:existsSync('.kinetic/mcp.json')?JSON.parse(readFileSync('.kinetic/mcp.json','utf8')):null,
 readme:existsSync('README.md')?readFileSync('README.md','utf8'):null}));
const session='0f6d1c1e-5a3b-4c55-9d1a-3f8f1b2c4d5e';
const out=(e:object)=>process.stdout.write(JSON.stringify({...e,session_id:session})+'\n');
// FAKE_GONE=1: a session to go on with is not there any more, as Claude Code 2.1.358 says it.
if(process.env.FAKE_GONE&&process.argv.includes('--resume')){
 process.stderr.write('No conversation found with session ID: '+session+'\n');
 out({type:'result',subtype:'error_during_execution',is_error:true,num_turns:0,total_cost_usd:0,usage:{input_tokens:0,output_tokens:0}});process.exit(1);
}
let msg=0;
const usage=(i:number,o:number)=>({input_tokens:i,cache_creation_input_tokens:100,cache_read_input_tokens:1000,output_tokens:o,service_tier:'standard'});
const assistant=(content:object[],u=usage(3,20))=>out({type:'assistant',message:{id:`msg_${++msg}`,type:'message',role:'assistant',model:'claude-fable-5',content,usage:u},parent_tool_use_id:null});
const toolResult=(id:string,text:string)=>out({type:'user',message:{role:'user',content:[{type:'tool_result',tool_use_id:id,content:text}]},parent_tool_use_id:null});
out({type:'system',subtype:'init',cwd:process.cwd(),tools:['Bash','Edit','Read','Write'],mcp_servers:[],model:'claude-fable-5',permissionMode:'bypassPermissions',apiKeySource:'none'});
if(mode==='fail'){process.stderr.write('something broke\n');process.exit(1)}
if(mode==='quota'){
 assistant([{type:'text',text:'Claude AI usage limit reached|1900000000'}]);
 out({type:'result',subtype:'success',is_error:true,result:'Claude AI usage limit reached|1900000000',total_cost_usd:0,usage:usage(0,0),num_turns:1});
 process.exit(1);
}
assistant([{type:'text',text:'Reading the journal and the code.'}]);
assistant([{type:'tool_use',id:'toolu_1',name:'Write',input:{file_path:'notes/new-file.txt',content:'new\n'}}]);
writeFileSync('README.md',(existsSync('README.md')?readFileSync('README.md','utf8'):'')+'edited by fake claude\n');
if(mode!=='steps'){Bun.spawnSync(['mkdir','-p','notes']);writeFileSync('notes/new-file.txt','new\n');
toolResult('toolu_1','File created');}
if(mode==='approval'){
 assistant([{type:'tool_use',id:'toolu_2',name:'mcp__kinetic__approval.request',input:{text:'May I delete the CI config?'}}]);
 appendFileSync('README.md','waiting\n');
 await new Promise(()=>{setInterval(()=>{},1000)});
}
if(mode==='handoff'){
 assistant([{type:'tool_use',id:'toolu_4',name:'mcp__kinetic__task.handoff',input:{to:'agent:t9',note:'needs Rust'}}]);
 toolResult('toolu_4','handed off to agent:t9');
 await new Promise(()=>{setInterval(()=>{},1000)}); // the node stops it
}
// listen: as inbox, but runs the hook after every step until the file FAKE_GO/end is there, and says all it heard.
if(mode==='inbox'||mode==='listen'){
 const argv=process.argv.slice(2),i=argv.indexOf('--settings');
 const command=JSON.parse(argv[i+1]!).hooks.PostToolUse[0].hooks[0].command as string;
 const step=()=>Bun.spawnSync(['sh','-c',command],{stdin:new Blob([JSON.stringify({hook_event_name:'PostToolUse',tool_name:'Write'})])}).stdout.toString().trim();
 const said=(heard:string)=>heard?JSON.parse(heard).hookSpecificOutput.additionalContext as string:'';
 let heard='',context='';
 // A hook may show what waits over several runs: at the end, until one shows nothing.
 if(mode==='listen')for(;;){
  const end=existsSync(join(process.env.FAKE_GO!,'end')),more=said(step());
  context+=more;
  if(end&&!more)break;
  if(!end)await Bun.sleep(25);
 }else{
  for(let n=0;n<400&&!heard;n++){
   heard=step();
   if(!heard)await Bun.sleep(25);
  }
  if(log)writeFileSync(join(log,`hook-${Date.now()}.out`),heard);
  context=said(heard);
 }
 assistant([{type:'tool_use',id:'toolu_5',name:'Read',input:{file_path:'README.md'}}]);
 toolResult('toolu_5','# demo');
 assistant([{type:'text',text:`Heard: ${context}`}],usage(5,40));
 out({type:'result',subtype:'success',is_error:false,result:`Heard: ${context}`,total_cost_usd:0.01,num_turns:3,usage:usage(5,40)});
 process.exit(0);
}
// One tool call while messages wait in the inbox (#294). FAKE_ROOM_READ is the call and its made-up answer, {name, input,
// result, error?}; without it the agent runs its hook until it is shown a cut message, then makes the call its pointer
// names, to the hub at FAKE_HUB with its own token. It waits for the file FAKE_GO/call before the call, FAKE_GO/result before
// its result and FAKE_GO/hook before what follows. In FAKE_LOG: shown-N.txt, what each hook run added; inbox.md, as it
// was when the pointer was shown; answer.json, the call and what it returned.
if(mode==='room-read'){
 const go=async(name:string)=>{while(!existsSync(join(process.env.FAKE_GO!,name)))await Bun.sleep(20)};
 const argv=process.argv.slice(2),hooks=JSON.parse(argv[argv.indexOf('--settings')+1]!).hooks;
 let runs=0;
 const hook=(event:'PostToolUse'|'Stop')=>{
  const text=Bun.spawnSync(['sh','-c',hooks[event][0].hooks[0].command],{stdin:new Blob(['{}'])}).stdout.toString().trim();
  if(!text)return '';
  const e=JSON.parse(text),shown=(event==='Stop'?e.reason:e.hookSpecificOutput.additionalContext) as string;
  writeFileSync(join(log!,`shown-${++runs}.txt`),shown);
  return shown;
 };
 let call:{name:string,input:Record<string,unknown>,result?:string,error?:boolean};
 if(process.env.FAKE_ROOM_READ)call=JSON.parse(process.env.FAKE_ROOM_READ);
 else{
  let shown='';
  while(!(shown=hook('PostToolUse')))await Bun.sleep(25);
  writeFileSync(join(log!,'inbox.md'),readFileSync('.kinetic/inbox.md'));
  const pointer=[...shown.matchAll(/^\[cut: .* room_read (\{.*\})\]$/gm)].at(-1)![1]!;
  call={name:'mcp__kinetic__room_read',input:JSON.parse(pointer.replace(/(\w+): /g,'"$1": '))};
 }
 await go('call');
 assistant([{type:'tool_use',id:'toolu_r',name:call.name,input:call.input}]);
 if(call.result===undefined){
  const {url,headers}=JSON.parse(readFileSync('.kinetic/mcp.json','utf8')).mcpServers.kinetic;
  const r=await fetch(process.env.FAKE_HUB+new URL(url).pathname,{method:'POST',headers:{...headers,'content-type':'application/json'},
   body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'room_read',arguments:call.input}})});
  const {result}=await r.json() as {result:{content:{text:string}[],isError?:boolean}};
  call={...call,result:result.content[0]!.text,error:!!result.isError};
 }
 writeFileSync(join(log!,'answer.json'),JSON.stringify(call));
 await go('result');
 out({type:'user',message:{role:'user',content:[{type:'tool_result',tool_use_id:'toolu_r',content:call.result,...call.error?{is_error:true}:{}}]},parent_tool_use_id:null});
 await go('hook');
 if(!call.error)hook('PostToolUse'); // Claude Code runs PostToolUse only after a tool that succeeded
 assistant([{type:'tool_use',id:'toolu_5',name:'Read',input:{file_path:'README.md'}}]);
 toolResult('toolu_5','# demo');
 hook('PostToolUse');hook('Stop');
}
if(mode==='review-long'){
 const report='The loop is wrong.\n'+'Details of the problem, line after line.\n'.repeat(10_000)+'VERDICT: changes\n';
 // Written whole before the exit: a pipe takes a line this long in parts.
 await Bun.write(Bun.stdout,JSON.stringify({type:'result',subtype:'success',is_error:false,result:report,total_cost_usd:0.01,num_turns:3,usage:usage(5,40),session_id:session})+'\n');
 process.exit(0);
}
// A background job that ends after the report (#100): result, task_notification, a new init and turn, another result.
// notify (a plain reply) · notify-long (the report longer than the hub takes) · notify-correction (a short report of its own)
// · notify-error (is_error) · notify-subtype (a non-success subtype) · two-results (no notification between them).
// Each result's usage is its own turn (212, then 117 output tokens); modelUsage and total_cost_usd are cumulative.
if(mode.startsWith('notify')||mode==='two-results'){
 const report=(mode==='notify-long'?'Integration plan.\n'+'Step and its evidence, line after line.\n'.repeat(10_000):'Integration plan: wire the parser into the runner.\nEvidence: replayed the stream, two finals.\n')+
  '\nFINDING: low src/a.ts:1 — a stale comment\nSeen at line 1.\n\nRAN: bun test, 12 pass 0 fail\nCHECKED: selection against the parser\nVERDICT: approve';
 const model=(o:number)=>({'claude-fable-5':{inputTokens:20,outputTokens:o,cacheReadInputTokens:2000,cacheCreationInputTokens:200}});
 assistant([{type:'tool_use',id:'toolu_6',name:'Bash',input:{command:'sleep 8',run_in_background:true}}],usage(1,5));
 toolResult('toolu_6','Command running in background with ID: b1');
 out({type:'system',subtype:'task_started',task_id:'b1',tool_use_id:'toolu_6'});
 assistant([{type:'text',text:'Report.'}],usage(2,7));
 const first={type:'result',subtype:'success',is_error:false,result:report,total_cost_usd:0.02,num_turns:2,usage:usage(10,212),modelUsage:model(212)};
 if(mode==='notify-long')await Bun.write(Bun.stdout,JSON.stringify({...first,session_id:session})+'\n');else out(first);
 if(mode!=='two-results'){
  out({type:'system',subtype:'task_updated',task_id:'b1'});
  out({type:'system',subtype:'task_notification',task_id:'b1',tool_use_id:'toolu_6',status:'completed',summary:'Background command "sleep 8" completed (exit code 0)'});
  out({type:'system',subtype:'background_tasks_changed'});
  out({type:'system',subtype:'init',cwd:process.cwd(),tools:['Bash'],mcp_servers:[],model:'claude-fable-5',permissionMode:'bypassPermissions',apiKeySource:'none'});
 }
 const late=mode==='notify-correction'?'Correction: the background check failed, the plan does not hold.\nRAN: sleep 8, exit 1\nVERDICT: changes'
  :mode==='two-results'?'Second answer.':'The background check finished and changed nothing: the report stands.';
 assistant([{type:'text',text:late}],usage(4,9));
 out({type:'result',subtype:mode==='notify-subtype'?'error_during_execution':'success',is_error:mode==='notify-error',result:mode==='notify-subtype'?'':late,total_cost_usd:0.03,num_turns:1,usage:usage(6,117),modelUsage:model(329)});
 process.exit(0);
}
// A review whose background job ends after it (#219): a detailed report with three findings and VERDICT: changes,
// a notification, then a late result that has lines of its own. late-same (a short note that repeats VERDICT: changes)
// · late-same-long (the same, the report longer than the hub takes) · late-relax (VERDICT: approve, less strict)
// · late-repeat (the late note repeats the report's closing lines). Intermediate messages and tool output carry SECRET-
// markers that the hub must never see in the output.
if(mode.startsWith('late-')){
 const body=(mode==='late-same-long'?'Details of the problem, line after line.\n'.repeat(10_000):'')+
  'Review of the scheduler change.\n\n1. src/a.ts:10 drops the lock before the write: two writers interleave.\n'+
  '2. src/b.ts:22 retries forever on a 403.\n3. src/c.ts:5 has no test for the empty queue.\n\nEvidence: bun test src/a.test.ts fails 2 of 9 on the head.\n';
 const closing='\nRAN: bun test, 2 fail 120 pass\nVERDICT: changes';
 const model=(o:number)=>({'claude-fable-5':{inputTokens:20,outputTokens:o,cacheReadInputTokens:2000,cacheCreationInputTokens:200}});
 assistant([{type:'text',text:'SECRET-intermediate: let me start a wait loop.'},{type:'tool_use',id:'toolu_7',name:'Bash',input:{command:'until grep -q done log; do sleep 1; done',run_in_background:true}}],usage(1,5));
 toolResult('toolu_7','SECRET-tool-output: Command running in background with ID: b2');
 out({type:'system',subtype:'task_started',task_id:'b2',tool_use_id:'toolu_7'});
 assistant([{type:'text',text:'SECRET-draft of the report.'}],usage(2,7));
 const first={type:'result',subtype:'success',is_error:false,result:body+closing,total_cost_usd:0.02,num_turns:2,usage:usage(10,212),modelUsage:model(212)};
 await Bun.write(Bun.stdout,JSON.stringify({...first,session_id:session})+'\n');
 out({type:'system',subtype:'task_notification',task_id:'b2',tool_use_id:'toolu_7',status:'failed',summary:'Background command failed (exit code 2)'});
 out({type:'system',subtype:'init',cwd:process.cwd(),tools:['Bash'],mcp_servers:[],model:'claude-fable-5',permissionMode:'bypassPermissions',apiKeySource:'none'});
 const note='The background job that just failed was only a wait loop polling the test log, which I had deleted. It changes nothing: the review above stands.';
 const late=mode==='late-relax'?`${note}\n\nCHECKED: the wait loop\nVERDICT: approve`
  :mode==='late-repeat'?`${note}\n\nRAN: bun test, 2 fail 120 pass\n**VERDICT: changes**`:`${note}\n\nVERDICT: changes`;
 assistant([{type:'text',text:'SECRET-late intermediate.'}],usage(3,8));
 assistant([{type:'text',text:late}],usage(4,9));
 out({type:'result',subtype:'success',is_error:false,result:late,total_cost_usd:0.03,num_turns:1,usage:usage(6,117),modelUsage:model(329)});
 process.exit(0);
}
// A review whose check runs in the background (#270). progress: the turn ends with a progress message while it runs, a
// notification, then the review with VERDICT: approve · progress-twice: two such progress messages before it
// · check-inside: the check is polled in the foreground and its notification comes within the turn, then the one review.
if(mode.startsWith('progress')||mode==='check-inside'){
 const review='Review of the parser change: every criterion holds.\n\nRAN: bun test, 122 pass 0 fail\nVERDICT: approve';
 const check=(n:number)=>{
  assistant([{type:'tool_use',id:`toolu_c${n}`,name:'Bash',input:{command:'bun test > log 2>&1',run_in_background:true}}],usage(1,5));
  toolResult(`toolu_c${n}`,`Command running in background with ID: c${n}`);
  out({type:'system',subtype:'task_started',task_id:`c${n}`,tool_use_id:`toolu_c${n}`});
 };
 const ended=(n:number)=>out({type:'system',subtype:'task_notification',task_id:`c${n}`,tool_use_id:`toolu_c${n}`,status:'completed',summary:'Background command "bun test" completed (exit code 0)'});
 const result=(text:string)=>{
  assistant([{type:'text',text}],usage(4,9));
  out({type:'result',subtype:'success',is_error:false,result:text,total_cost_usd:0.02,num_turns:2,usage:usage(6,117)});
 };
 if(mode==='check-inside'){
  check(1);
  assistant([{type:'tool_use',id:'toolu_p1',name:'Bash',input:{command:'timeout 60 sh -c "until test -s exit; do sleep 1; done"; cat exit'}}],usage(1,5));
  ended(1);
  toolResult('toolu_p1','0');
 }else for(let n=1;n<=(mode==='progress-twice'?2:1);n++){
  check(n);
  result(`Progress ${n}: the suite is running in the background; I'll finish the report when it completes.`);
  ended(n);
  out({type:'system',subtype:'init',cwd:process.cwd(),tools:['Bash'],mcp_servers:[],model:'claude-fable-5',permissionMode:'bypassPermissions',apiKeySource:'none'});
 }
 result(review);
 process.exit(0);
}
if(mode==='steps'){
 const steps=JSON.parse(process.env.FAKE_STEPS??'[]') as Record<string,string|{hex:string,repeat:number}>[];
 for(const [i,files] of steps.entries()){
  if(i)while(!existsSync(join(process.env.FAKE_GO!,String(i))))await Bun.sleep(20);
  for(const [path,v] of Object.entries(files)){
   if(path.startsWith('$ ')){const r=Bun.spawnSync(['sh','-ec',path.slice(2)]);if(r.exitCode)throw Error(r.stderr.toString());continue}
   const one=Buffer.from(typeof v==='string'?v:v.hex,'hex');
   writeFileSync(path,typeof v==='string'?one:Buffer.concat(Array(v.repeat).fill(one)));
  }
  assistant([{type:'tool_use',id:`toolu_s${i}`,name:'Write',input:{files:Object.keys(files)}}]);
  toolResult(`toolu_s${i}`,'written');
 }
 if(process.env.FAKE_HOLD)await new Promise(()=>{setInterval(()=>{},1000)});
}
if(mode==='slow'){
 assistant([{type:'tool_use',id:'toolu_3',name:'mcp__kinetic__room.post',input:{room:'#lobby',text:'working on it'}}]);
 toolResult('toolu_3','posted');
 await new Promise(()=>{setInterval(()=>{},1000)}); // until stopped
}
assistant([{type:'text',text:'Done: README updated and a note added.'}],usage(5,40));
out({type:'result',subtype:'success',is_error:false,result:`Done: README updated and a note added.${process.env.FAKE_SAY??''}`,total_cost_usd:0.0123,num_turns:3,
 usage:{input_tokens:11,cache_creation_input_tokens:300,cache_read_input_tokens:3000,output_tokens:80}});
