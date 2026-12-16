import {test,expect,afterAll,describe} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {check} from '../shared/bus';
import {HARNESSES,type AgentName} from './harness';
import {runAgent} from './agent-run';
import {fixtureRepo,fakeAgents,assignment} from './fixtures';
import {describeChoice,modelPicker,modelKey,modelsAsked,modelRows,modelLines,type ModelPicker} from './model-picker';
import {Setup,type SetupIO} from './setup';
import {renderSetup} from './setup-view';
import {agentChoice,readAgents,setAgent} from './agents';
import {styles} from './theme';
import {decode,type Key} from './keys';

// Choosing each agent's model, and seeing which model actually ran: the parsers read it from each
// CLI's stream (fixtures captured from the real CLIs), the runner falls back to the chosen model.

const root=mkdtempSync(join(tmpdir(),'kinetic-models-'));
afterAll(()=>rmSync(root,{recursive:true,force:true}));
const plain=(f:string)=>f.replace(/\x1b\[[0-9;]*m/g,'');
const lines=(text:string)=>text.trim().split('\n').map(l=>JSON.parse(l));
const parse=(agent:AgentName,events:Record<string,unknown>[])=>{const p=HARNESSES[agent].parser(()=>new Date());for(const e of events)p.see(e);p.end?.();return {models:p.models(),usage:p.usage()}};

describe('each CLI\'s stream names the model it ran on, where it does', ()=>{
 // claude 2.1.347: claude -p --output-format stream-json --verbose --model haiku (fields trimmed).
 const claudeRun=lines(`
{"type":"system","subtype":"init","cwd":"/w","session_id":"6db01a2e-5517-445f-af65-78c435b935b5","model":"claude-haiku-5-5","permissionMode":"default","apiKeySource":"none"}
{"type":"assistant","message":{"model":"claude-haiku-5-5","id":"msg_011Ci3zdExKQE9g4qEntkREs","type":"message","role":"assistant","content":[{"type":"text","text":"ok"}],"usage":{"input_tokens":2,"cache_creation_input_tokens":23036,"cache_read_input_tokens":11924,"output_tokens":4,"service_tier":"standard"}},"session_id":"6db01a2e-5517-445f-af65-78c435b935b5"}
{"type":"result","subtype":"success","is_error":false,"result":"ok","session_id":"6db01a2e-5517-445f-af65-78c435b935b5","total_cost_usd":0.004728640000000001,"usage":{"input_tokens":2,"cache_creation_input_tokens":23036,"cache_read_input_tokens":11924,"output_tokens":4},"modelUsage":{"claude-haiku-5-5":{"inputTokens":2,"outputTokens":4,"cacheReadInputTokens":11924,"cacheCreationInputTokens":23036,"webSearchRequests":0,"costUSD":0.004728640000000001,"contextWindow":1000000,"maxOutputTokens":128000,"canonicalModel":"claude-haiku-5-5","provider":"firstParty"}}}`);
 test('Claude Code: per assistant message while it runs, then the result\'s modelUsage',()=>{
  expect(parse('claude',claudeRun).models).toEqual({'claude-haiku-5-5':34966});
  // Before the result: the messages so far; before any message: the init's model.
  expect(parse('claude',claudeRun.slice(0,2)).models).toEqual({'claude-haiku-5-5':34966});
  expect(parse('claude',claudeRun.slice(0,1)).models).toEqual({'claude-haiku-5-5':0});
  // A subagent on another model: both, by their tokens; the same message seen twice counts once.
  const sub={type:'assistant',message:{model:'claude-haiku-5-5',id:'msg_sub',content:[],usage:{input_tokens:100,output_tokens:20}},parent_tool_use_id:'toolu_1'};
  const main={type:'assistant',message:{model:'claude-opus-5-5',id:'msg_main',content:[],usage:{input_tokens:1000,output_tokens:200}}};
  expect(parse('claude',[claudeRun[0]!,main,sub,sub]).models).toEqual({'claude-opus-5-5':1200,'claude-haiku-5-5':120});
 });
 test('Gemini CLI: the models in the result\'s stats, else the one it was asked for (not auto)',()=>{
  // gemini-cli 0.73 with a key it refused: it names the models it routed to, with no tokens.
  const refused=lines(`
{"type":"init","timestamp":"2026-12-15T18:36:32.308Z","session_id":"ff29a70e-9b71-4aaf-a3b3-435befd5190b","model":"auto"}
{"type":"message","timestamp":"2026-12-15T18:36:32.308Z","role":"user","content":"hi\\n"}
{"type":"result","timestamp":"2026-12-15T18:36:32.807Z","status":"error","error":{"type":"Error","message":"[API Error: API key not valid. Please pass a valid API key.]"},"stats":{"total_tokens":0,"input_tokens":0,"output_tokens":0,"cached":0,"input":0,"duration_ms":0,"tool_calls":0,"models":{"gemini-3.5-flash-lite":{"total_tokens":0,"input_tokens":0,"output_tokens":0,"cached":0,"input":0},"gemini-3.1-pro-preview-customtools":{"total_tokens":0,"input_tokens":0,"output_tokens":0,"cached":0,"input":0}}}}`);
  expect(parse('gemini',refused).models).toEqual({});
  const ok=[refused[0]!,{type:'result',status:'success',stats:{total_tokens:5520,input_tokens:5400,output_tokens:120,models:{'gemini-3.5-flash-lite':{total_tokens:320,input_tokens:300,output_tokens:20},'gemini-3.1-pro':{total_tokens:5200,input_tokens:5100,output_tokens:100}}}}];
  expect(parse('gemini',ok).models).toEqual({'gemini-3.5-flash-lite':320,'gemini-3.1-pro':5200});
  expect(parse('gemini',[{type:'init',model:'gemini-2.5-pro'},{type:'result',status:'success',stats:{input_tokens:10,output_tokens:5}}]).models).toEqual({'gemini-2.5-pro':15});
 });
 test('Codex and OpenCode do not say: nothing from the stream (the runner falls back)',()=>{
  // codex-cli 0.177.1: codex exec --json -m gpt-6-luna.
  const codex=lines(`
{"type":"thread.started","thread_id":"01a27afd-5f89-7b43-9d87-5cfbfea1e5e2"}
{"type":"turn.started"}
{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"ok","phase":"final_answer"}}
{"type":"turn.completed","usage":{"input_tokens":14932,"cached_input_tokens":9472,"cache_write_input_tokens":0,"output_tokens":5,"reasoning_output_tokens":0}}`);
  expect(parse('codex',codex).models).toEqual({});
  // ... and takes a model field when a later version adds one.
  expect(parse('codex',[{type:'thread.started',thread_id:'x',model:'gpt-6-luna'},...codex.slice(1)]).models).toEqual({'gpt-6-luna':14937});
  // opencode 1.19.6: opencode run --format json -m opencode/big-pickle.
  const opencode=lines(`
{"type":"step_start","timestamp":1797359807655,"sessionID":"ses_d8501dfcfffe7gzJ0Kx1pRKQ4c","part":{"id":"prt_27afe2ca3001yRWWx8z3yAFkV6","messageID":"msg_27afe21a6001BLQvMxqGVSCxAZ","sessionID":"ses_d8501dfcfffe7gzJ0Kx1pRKQ4c","snapshot":"54da9f09b98d267a5fcd1b8bd4640d27a7aa4dd1","type":"step-start"}}
{"type":"text","timestamp":1797359808310,"sessionID":"ses_d8501dfcfffe7gzJ0Kx1pRKQ4c","part":{"id":"prt_27afe2f33001XpUOa5biIdbjKX","messageID":"msg_27afe21a6001BLQvMxqGVSCxAZ","sessionID":"ses_d8501dfcfffe7gzJ0Kx1pRKQ4c","type":"text","text":"ok","time":{"start":1797359808307,"end":1797359808308}}}
{"type":"step_finish","timestamp":1797359808324,"sessionID":"ses_d8501dfcfffe7gzJ0Kx1pRKQ4c","part":{"id":"prt_27afe2f41001C8TZYG02m3PY2g","reason":"stop","snapshot":"d6d56d682737733ae5f4b4208291248205880943","messageID":"msg_27afe21a6001BLQvMxqGVSCxAZ","sessionID":"ses_d8501dfcfffe7gzJ0Kx1pRKQ4c","type":"step-finish","tokens":{"total":18785,"input":12613,"output":12,"reasoning":16,"cache":{"write":0,"read":6144}},"cost":0}}`);
  expect(parse('opencode',opencode).models).toEqual({});
  const named={...opencode[2]!,part:{...(opencode[2] as any).part,providerID:'opencode',modelID:'big-pickle'}};
  expect(parse('opencode',[...opencode.slice(0,2),named]).models).toEqual({'opencode/big-pickle':18785});
 });
});

describe('the runner reports the models with the usage',()=>{
 const {gitBase}=fixtureRepo(root);
 const bins=fakeAgents(root);
 const run=async(agent:AgentName,state:string,model?:string)=>{
  const sent:{method:string,params:any}[]=[];
  const r=runAgent(assignment(),{work:join(root,'work'),agent,bin:bins[agent],state,gitBase,model,env:{FAKE_MODE:'edit'},send:(method,params)=>{sent.push({method,params})}});
  await r.end;
  const usage=sent.filter(s=>s.method==='task.usage').map(s=>s.params);
  for(const u of usage)expect(check['task.usage'](u)).not.toBeNull();
  return {usage:usage.at(-1),done:sent.find(s=>s.method==='task.done')!.params,progress:r.progress()};
 };
 test('what the stream says wins over the model chosen',async()=>{
  const r=await run('gemini',join(root,'s1'),'gemini-2.5-pro');
  expect(r.usage.models).toEqual({'gemini-3.1-pro':5520});
  expect(r.done.usage.models).toEqual({'gemini-3.1-pro':5520});
  expect(r.progress.models).toEqual({'gemini-3.1-pro':5520});
 });
 test('a CLI that does not say: the model chosen, else the model in its own config, else none',async()=>{
  expect((await run('codex',join(root,'s2'),'gpt-6-luna')).usage.models).toEqual({'gpt-6-luna':36972+149});
  const state=join(root,'s3');mkdirSync(join(state,'codex'),{recursive:true});
  writeFileSync(join(state,'codex','config.toml'),'model = "gpt-6.2-sol"\nmodel_reasoning_effort = "high"\n\n[profiles.fast]\nmodel = "gpt-6-luna"\n');
  expect((await run('codex',state)).usage.models).toEqual({'gpt-6.2-sol':36972+149});
  const none=await run('opencode',join(root,'s4'));
  expect(none.usage.models).toBeUndefined();expect(none.progress.models).toEqual({});
 });
});

describe('choosing a model',()=>{
 const S=styles('none');
 const keys=(p:ModelPicker,s:string)=>{let r:ReturnType<typeof modelKey>={p};for(const k of decode(s)){r=modelKey(r.p,k);if(r.action)break}return r};
 test('Default, the harness\'s suggestions, then Other; the current choice is focused',()=>{
  const p=modelPicker('claude',null);
  expect(modelRows(p).map(r=>r.kind==='model'?r.name:r.kind)).toEqual(['default','fable','opus','sonnet','haiku','other']);
  expect(p.focus).toBe(0);
  expect(keys(p,'\x1b[B\x1b[B\r')).toMatchObject({action:'done',model:'opus'});
  expect(keys(p,'\r')).toMatchObject({action:'done',model:null});
  expect(keys(p,'\x1b')).toMatchObject({action:'cancel'});
  // A name chosen before that is not suggested stays on the list, focused.
  const custom=modelPicker('claude','claude-opus-5-5[1m]');
  expect(modelRows(custom)[custom.focus]).toEqual({kind:'model',name:'claude-opus-5-5[1m]'});
 });
 test('Other: any name the CLI accepts, typed; a bad one says why',()=>{
  const p=modelPicker('opencode',null);
  let r=keys(p,'\x1b[F\r');
  expect(r.p.typing).toBe(true);
  r=keys(r.p,'anthropic/claude-opus-5-5\r');
  expect(r).toMatchObject({action:'done',model:'anthropic/claude-opus-5-5'});
  r=keys(keys(p,'\x1b[F\r').p,'\r');
  expect(r.action).toBeUndefined();expect(r.p.error).toContain('Type a model name');
  // Spaces are not typed at all; Esc goes back to the list.
  r=keys(keys(p,'\x1b[F\r').p,'a b');expect(r.p.text).toBe('ab');
  expect(keys(r.p,'\x1b').p.typing).toBe(false);
 });
 test('the CLI\'s own list replaces the suggestions and keeps the focus on the same model',()=>{
  let p=modelPicker('codex','gpt-6-luna',true);
  expect(p.asking).toBe(true);
  p=modelsAsked(p,['gpt-6.3-astra','gpt-6-luna','gpt-6-sol']);
  expect(p.options).toEqual(['gpt-6.3-astra','gpt-6-luna','gpt-6-sol']);
  expect(modelRows(p)[p.focus]).toEqual({kind:'model',name:'gpt-6-luna'});
  // An empty answer (not signed in, an old CLI) keeps the suggestions.
  expect(modelsAsked(modelPicker('codex',null,true),[]).options).toEqual(HARNESSES.codex.models.list);
  const text=modelLines(p,60,12,S).map(l=>l.map(s=>s[1]).join('')).join('\n');
  for(const s of ['Now gpt-6-luna','as codex lists them','Default','gpt-6.3-astra','Other…','Any model the CLI accepts works'])expect(text).toContain(s);
 });
 test('every harness suggests names the node and the hub accept',()=>{
  for(const h of Object.values(HARNESSES)){
   expect(h.models.list.length).toBeGreaterThan(0);
   for(const m of h.models.list)expect(check['task.usage']({task:'t',attempt:1,input_tokens:0,output_tokens:0,models:{[m]:1}})).not.toBeNull();
  }
 });
});

test('setup: M on an agent\'s card chooses its model, saved at once; the CLI\'s list replaces the suggestions',async()=>{
 const db=new Database(':memory:');
 const asked:string[]=[];
 const io:SetupIO={status:async()=>'ready',install:async()=>true,login:async()=>true,apiKey:async()=>{},pair:async()=>{},projects:async()=>[],
  models:async n=>{asked.push(n);return n==='codex'?['gpt-6.3-astra','gpt-6-luna']:[]}};
 const s=new Setup(db,io,{hub:'https://hub'});await s.settle();
 const press=async(k:string|Key)=>{for(const x of typeof k==='string'?decode(k):[k])s.key(x);await s.settle()};
 await press('\r');await press('\r');
 // GitHub is not paired here: go straight to the agents step.
 (s as any).go('agents');
 expect(s.state.screen).toBe('agents');
 // Claude: M, down twice (fable, opus), Enter.
 await press('m');
 expect(s.state.models?.agent).toBe('claude');
 await press('\x1b[B\x1b[B\r');
 expect(s.state.models).toBeUndefined();
 expect(readAgents(db).find(a=>a.name==='claude')!.model).toBe('opus');
 expect(s.state.toast?.text).toContain('Claude Code runs on opus');
 // Codex: its CLI lists its models; Other takes any name.
 await press('\x1b[C');await press('m');
 expect(asked).toContain('codex');
 expect(s.state.models?.options).toEqual(['gpt-6.3-astra','gpt-6-luna']);
 const screen=plain(renderSetup(s.state,100,32,styles('none')));
 for(const x of ['Codex · model','Default','gpt-6.3-astra','Other…','Enter use it'])expect(screen).toContain(x);
 await press('\x1b[F\r');await press('gpt-7-preview\r');
 expect(readAgents(db).find(a=>a.name==='codex')!.model).toBe('gpt-7-preview');
 // Back to Default: the CLI decides.
 await press('m');await press('\x1b[H\r');
 expect(readAgents(db).find(a=>a.name==='codex')!.model).toBeNull();
 // The card shows the choice.
 expect(plain(renderSetup(s.state,140,44,styles('none')))).toContain('model opus');
 setAgent(db,'claude',{model:null});
});

test('the picker\'s effort: ←→ over Default and the CLI\'s levels, kept with the model; none for a CLI without the option',()=>{
 const k=(p:ModelPicker,s:string)=>{let r:ReturnType<typeof modelKey>={p};for(const x of decode(s)){r=modelKey(r.p,x);if(r.action)break}return r};
 const p=modelPicker('claude',null,false,'high');
 expect(p.effort).toBe('high');expect(p.efforts).toEqual(['low','medium','high','xhigh','max']);
 expect(k(p,'\x1b[C\x1b[C\x1b[C').p.effort).toBe('max'); // stops at the highest
 expect(k(p,'\x1b[D\x1b[D\x1b[D\x1b[D').p.effort).toBeNull(); // below the lowest: Default
 // Enter on a model, on Default and on Other each return the effort with it.
 expect(k(p,'\x1b[D\x1b[B\r')).toMatchObject({action:'done',model:'fable',effort:'medium'});
 expect(k(p,'\x1b[H\r')).toMatchObject({action:'done',model:null,effort:'high'});
 expect(k(p,'\x1b[F\rmy-model\r')).toMatchObject({action:'done',model:'my-model',effort:'high'});
 expect(k(p,'\x1b[C\x1b')).toMatchObject({action:'cancel'});
 const lines=(q:ModelPicker)=>modelLines(q,100,20,styles('none')).map(l=>l.map(s=>s[1]).join('')).join('\n');
 expect(lines(p)).toContain('Effort ‹ high ›');
 expect(lines(modelPicker('claude',null))).toContain('Effort ‹ Default ›');
 // Gemini CLI has none: ←→ change nothing, and the picker says so.
 const g=modelPicker('gemini',null,false,'high');
 expect(g.effort).toBeNull();expect(g.efforts).toEqual([]);
 expect(k(g,'\x1b[C').p.effort).toBeNull();
 expect(lines(g)).toContain('Gemini CLI has no effort option');
 expect(describeChoice(null,null)).toBe('default');
 expect(describeChoice('opus','high')).toBe('opus · high');
 expect(describeChoice(null,'low')).toBe('default · effort low');
});

test('setup: ←→ in an agent\'s model picker choose its effort, saved with the model and shown on its card',async()=>{
 const db=new Database(':memory:');
 const io:SetupIO={status:async()=>'ready',install:async()=>true,login:async()=>true,apiKey:async()=>{},pair:async()=>{},projects:async()=>[],models:async()=>[]};
 const s=new Setup(db,io,{hub:'https://hub'});await s.settle();
 const press=async(k:string|Key)=>{for(const x of typeof k==='string'?decode(k):[k])s.key(x);await s.settle()};
 (s as any).go('agents');
 // Claude: M, → three times (low, medium, high), Enter on Default: the model stays the CLI's, the effort is high.
 await press('m');await press('\x1b[C\x1b[C\x1b[C');
 expect(plain(renderSetup(s.state,100,32,styles('none')))).toContain('Effort ‹ high ›');
 await press('\r');
 expect(agentChoice(db,'claude')).toMatchObject({model:null,effort:'high'});
 expect(s.state.toast?.text).toContain('at high effort');
 expect(plain(renderSetup(s.state,140,44,styles('none')))).toContain('model default · high');
 // Esc changes nothing.
 await press('m');await press('\x1b[D\x1b');await s.settle();
 expect(agentChoice(db,'claude').effort).toBe('high');
 // Gemini CLI (third card): no effort option, so a model choice leaves its effort unset.
 await press('\x1b[C\x1b[C');await press('m');
 expect(s.state.models?.agent).toBe('gemini');
 await press('\x1b[C\x1b[B\r');
 expect(agentChoice(db,'gemini')).toMatchObject({effort:null});
 expect(agentChoice(db,'gemini').model).not.toBeNull();
});
