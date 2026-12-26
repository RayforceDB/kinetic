import {test,expect,afterAll,describe} from 'bun:test';
import {mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync,mkdirSync,existsSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {check} from '../shared/bus';
import {fixtureRepo,fakeAgents,assignment} from './fixtures';
import {runAgent} from './agent-run';
import {AGENT_NAMES,EFFORTS,HARNESSES,agentEnv,appliedEffort,authStatus,isEffort,type AgentName,type Effort} from './harness';
import {quotaReset,duration} from './harness/quota';
import {geminiApiKey} from './harness/gemini';
import {opencode} from './harness/opencode';

// Every agent CLI through the same runner, with fakes that print each CLI's real event format.
const root=mkdtempSync(join(tmpdir(),'kinetic-harness-'));
afterAll(()=>rmSync(root,{recursive:true,force:true}));
const {gitBase}=fixtureRepo(root);
const bins=fakeAgents(root),state=join(root,'state');
const mcp={url:'https://hub.example/mcp',token:'tok-123'};
function run(agent:AgentName,mode:string,a=assignment({mcp}),now?:()=>Date,env:Record<string,string>={}){
 const log=mkdtempSync(join(root,'log-')),sent:{method:string,params:any}[]=[];
 const r=runAgent(a,{work:join(root,'work'),agent,bin:bins[agent],state,gitBase,now,env:{FAKE_MODE:mode,FAKE_LOG:log,...env},send:(method,params)=>{sent.push({method,params})}});
 const calls=()=>readdirSync(log).map(f=>JSON.parse(readFileSync(join(log,f),'utf8')));
 return {run:r,sent,calls,log,of:(m:string)=>sent.filter(s=>s.method===m).map(s=>s.params)};
}
const until=(f:()=>boolean)=>new Promise<void>(r=>{const t=setInterval(()=>{if(f()){clearInterval(t);r()}},20)});

const expected:Record<'codex'|'gemini'|'opencode',{argv:string[],usage:object}>={
 codex:{argv:['exec','--json','--color','never','--dangerously-bypass-approvals-and-sandbox','--skip-git-repo-check','--ephemeral','--dangerously-bypass-hook-trust','-p','kinetic','-'],usage:{input_tokens:36972,output_tokens:149}},
 gemini:{argv:['-p','','--output-format','stream-json','--yolo','--skip-trust'],usage:{input_tokens:5400,output_tokens:120}},
 opencode:{argv:['run','--format','json','--auto'],usage:{input_tokens:18651+1792+209+20480,output_tokens:44+67+3+1,cost_usd:0.0025}},
};
for(const agent of ['codex','gemini','opencode'] as const)describe(agent,()=>{
 test('a run streams a tagged journal, checkpoints, reports usage and finishes with the final text',async()=>{
  const h=run(agent,'edit');
  const end=await h.run.end;
  expect(end.outcome).toBe('done');
  const journal=h.of('task.journal');
  expect(journal.map(j=>j.n)).toEqual(journal.map((_,i)=>i+1));
  for(const j of journal){expect(check['task.journal'](j)).not.toBeNull();expect(j.agent).toBe(agent);for(const e of j.entries)expect(e.agent).toBe(agent)}
  expect(h.of('task.checkpoint')[0].patch).toContain('notes/new-file.txt');
  const done=h.of('task.done')[0];
  expect(check['task.done'](done)).not.toBeNull();
  expect(done.output).toBe('Done: README updated and a note added.');
  expect(done.agent).toBe(agent);
  expect(done.patch).toContain(`+edited by fake ${agent}`);
  const u=expected[agent].usage as {input_tokens:number,output_tokens:number,cost_usd?:number};
  expect(done.usage.input_tokens).toBe(u.input_tokens);expect(done.usage.output_tokens).toBe(u.output_tokens);
  if(u.cost_usd!==undefined)expect(done.usage.cost_usd).toBeCloseTo(u.cost_usd,6);else expect(done.usage.cost_usd).toBeUndefined();
  const last=h.of('task.usage').at(-1);
  expect(check['task.usage'](last)).not.toBeNull();expect(last.agent).toBe(agent);expect(last.input_tokens).toBe(u.input_tokens);
  // Headless, every permission granted, the prompt on stdin, the login kept under ~/.kinetic/NAME.
  const [call]=h.calls();
  expect(call.argv).toEqual(expected[agent].argv);
  expect(call.prompt.startsWith('You fix issues.')).toBe(true);
  expect(call.prompt).toContain('issue #3 in octo/demo: Fix the readme');
  expect(call.env.KINETIC_MCP_TOKEN).toBe('tok-123');
  expect(call.env.PWD).toBe(call.cwd); // OpenCode works where PWD says
  if(agent==='codex'){
   expect(call.env.CODEX_HOME).toBe(join(state,'codex'));
   expect(call.codexProfile).toContain('[mcp_servers.kinetic]\nurl = "https://hub.example/mcp"\nbearer_token_env_var = "KINETIC_MCP_TOKEN"\n');
   expect(call.codexProfile).not.toContain('tok-123'); // the token stays in the run's environment
   // Room messages: hooks.json runs the inbox hook after each tool call and on stop.
   const hooks=JSON.parse(readFileSync(join(state,'codex','hooks.json'),'utf8')).hooks;
   expect(hooks.PostToolUse[0].hooks[0].command).toBe(`sh ${JSON.stringify(join(state,'hooks','kinetic-inbox-hook.sh'))} PostToolUse`);
   expect(hooks.Stop[0].hooks[0].command).toContain('Stop');
  }
  // Every run finds its own inbox from the environment.
  expect(call.env.KINETIC_INBOX).toBe(join(call.cwd,'.kinetic','inbox'));
  expect(call.prompt).toContain(agent==='opencode'?'Read that file between steps':'[Kinetic room message]');
  if(agent==='gemini'){
   expect(call.env.GEMINI_CLI_HOME).toBe(join(state,'gemini'));expect(call.env.GEMINI_CLI_TRUST_WORKSPACE).toBe('true');
   expect(call.geminiSettings.mcpServers.kinetic).toEqual({httpUrl:'https://hub.example/mcp',headers:{Authorization:'Bearer $KINETIC_MCP_TOKEN'},trust:true});
   expect(call.geminiSettings.hooksConfig.enabled).toBe(true);
   expect(call.geminiSettings.hooks.AfterTool[0]).toMatchObject({matcher:'*',hooks:[{type:'command',command:`sh ${JSON.stringify(join(state,'hooks','kinetic-inbox-hook.sh'))} AfterTool`}]});
  }
  if(agent==='opencode'){
   expect(call.env.XDG_CONFIG_HOME).toBe(join(state,'opencode','config'));expect(call.env.XDG_DATA_HOME).toBe(join(state,'opencode','data'));
   expect(JSON.parse(call.env.OPENCODE_CONFIG_CONTENT)).toMatchObject({permission:'allow',autoupdate:false,
    mcp:{kinetic:{type:'remote',url:'https://hub.example/mcp',enabled:true,oauth:false,headers:{Authorization:'Bearer {env:KINETIC_MCP_TOKEN}'}}}});
  }
 });

 test('out of quota yields with the reset time it gives',async()=>{
  const now=new Date(2026,11,15,10,0);
  const h=run(agent,'quota',assignment({mcp}),()=>now);
  const end=await h.run.end;
  const at={codex:new Date(2026,11,15,15,45).getTime(),gemini:now.getTime()+2.5*3600e3,opencode:now.getTime()+3600e3}[agent];
  expect(end).toEqual({outcome:'yielded',reason:`${HARNESSES[agent].limit} reached`,quota:{until:at}});
  expect(h.of('task.yield')).toEqual([{task:'t1',attempt:1,reason:'quota'}]);
 });

 test('a handoff the hub accepted ends the attempt after a last checkpoint',async()=>{
  const h=run(agent,'handoff');
  expect(await h.run.end).toEqual({outcome:'handed-off',reason:'agent:t9'});
  expect(h.of('task.checkpoint').at(-1).patch).toContain('notes/new-file.txt');
  expect(h.sent.some(s=>['task.yield','task.fail','task.done'].includes(s.method))).toBe(false);
 });

 test('a stop hands the work back; the room tool shows',async()=>{
  const rooms:string[]=[];
  const h=run(agent,'slow');
  await until(()=>h.run.progress().room?.tool==='room_post'&&h.of('task.checkpoint').length>0);
  expect(h.run.progress().room).toEqual({tool:'room_post',room:'#lobby'});
  h.run.stop('paused');
  expect((await h.run.end).outcome).toBe('yielded');
  expect(h.sent.at(-1)).toEqual({method:'task.yield',params:{task:'t1',attempt:1,reason:'paused'}});
  void rooms;
 });

 test('a failing agent fails the attempt with what it said',async()=>{
  const h=run(agent,'fail');
  expect((await h.run.end).outcome).toBe('failed');
  expect(h.of('task.fail')[0].reason).toContain('something broke');
 });
});

// #381: a Codex turn's final answers reach the hub in order, once, without its commentary; a failure after them is one.
describe('codex final answers',()=>{
 const A='## Findings\n\n1. A.\n2. B.\n3. C.\n4. D.\n5. E.\n\nRAN: bun test (5 failing)\nVERDICT: changes',B='The empty filter is a sixth case.\nVERDICT: changes';
 test('both answers are the task output, the earlier verdict line left out',async()=>{
  const h=run('codex','finals',assignment({mcp}),undefined,{FAKE_FINAL_A:A,FAKE_FINAL_B:B});
  expect((await h.run.end).outcome).toBe('done');
  const out=h.of('task.done')[0].output as string;
  expect(out).toBe('## Findings\n\n1. A.\n2. B.\n3. C.\n4. D.\n5. E.\n\nRAN: bun test (5 failing)\n\n'+B);
  expect(out).not.toContain('Checking the empty filter');expect(out).not.toContain('Reading the journal');
 });
 test('a partial answer then a final one: both are the task output',async()=>{
  const h=run('codex','finals',assignment({mcp}),undefined,{FAKE_FINAL_A:A,FAKE_PHASE_A:'partial_answer',FAKE_FINAL_B:B});
  expect((await h.run.end).outcome).toBe('done');
  expect(h.of('task.done')[0].output).toBe('## Findings\n\n1. A.\n2. B.\n3. C.\n4. D.\n5. E.\n\nRAN: bun test (5 failing)\n\n'+B);
 });
 test('a later answer without a verdict withholds an earlier approval',async()=>{
  const h=run('codex','finals',assignment({mcp}),undefined,{FAKE_FINAL_A:'Fine.\nVERDICT: approve',FAKE_FINAL_B:'One more note.'});
  expect((await h.run.end).outcome).toBe('done');
  const out=h.of('task.done')[0].output as string;
  expect(out).toStartWith('Fine.\n\nOne more note.');expect(out).not.toContain('VERDICT');
 });
 test('older messages without a phase: the last is the output; commentary alone is none',async()=>{
  let h=run('codex','legacy');
  expect((await h.run.end).outcome).toBe('done');
  expect(h.of('task.done')[0].output).toBe('Done, as an older CLI says it.');
  h=run('codex','commentary');
  expect((await h.run.end).outcome).toBe('done');
  expect(h.of('task.done')[0].output).toBe('');
 });
 for(const mode of ['finals-failed','finals-exit'])test(`${mode}: no report after final answers`,async()=>{
  const h=run('codex',mode,assignment({mcp}),undefined,{FAKE_FINAL_B:'Fine.\nVERDICT: approve'});
  expect((await h.run.end).outcome).toBe('failed');
  expect(h.of('task.done')).toEqual([]);
  expect(h.of('task.fail')).toHaveLength(1);
 });
 test('finals-quota: a usage limit after final answers yields',async()=>{
  const h=run('codex','finals-quota',assignment({mcp}),()=>new Date(2026,11,15,10,0),{FAKE_FINAL_B:'Fine.\nVERDICT: approve'});
  expect((await h.run.end).outcome).toBe('yielded');
  expect(h.of('task.done')).toEqual([]);
  expect(h.of('task.yield')).toEqual([{task:'t1',attempt:1,reason:'quota'}]);
 });
});

// #298: what an agent without a hook was shown is what its completed tools returned, not what its calls name.
const room=(seq:number,text:string)=>({task:'t1',attempt:1,seq,room:'#task/t1',from:{kind:'person',login:'maint'},kind:'message' as const,text});
test('opencode: a message is read once a completed tool returned the whole of it',async()=>{
 const go=mkdtempSync(join(root,'go-')),h=run('opencode','inbox',undefined,undefined,{FAKE_GO:go});
 const states=()=>h.of('room.delivered').map(d=>`${d.seq} ${d.state}`),step=(n:number)=>writeFileSync(join(go,String(n)),'');
 const returned=(id:string)=>until(()=>h.of('task.journal').some(j=>j.entries.some((e:any)=>e.part?.callID===`call_${id}`)));
 await until(()=>h.run.progress().phase==='running');
 h.run.deliver(room(41,'ok'));h.run.deliver(room(42,'Also cover the "empty" input.\n1: 漢😀'));
 step(1);await returned('i4');
 expect(states()).toEqual(['41 delivered','42 delivered']);
 h.run.deliver(room(43,'ok'));
 step(2);await returned('i5');
 expect(states()).toEqual(['41 delivered','42 delivered','43 delivered','41 read','42 read']);
 step(3);
 expect((await h.run.end).outcome).toBe('done');
 expect(states().slice(5)).toEqual(['43 read']);
});

test("gemini: a message that waits while a subagent works is the main agent's, shown and read once",async()=>{
 const h=run('gemini','subagent');
 await until(()=>h.run.progress().phase==='running');
 h.run.deliver(room(41,'for the main agent'));
 await until(()=>h.of('task.journal').some(j=>j.entries.some((e:any)=>e.type==='tool_result'&&e.tool_id==='a1')));
 h.run.deliver(room(42,'and one more'));
 expect((await h.run.end).outcome).toBe('done');
 const [child,agent,later]=JSON.parse(readFileSync(join(h.log,'hook.json'),'utf8')) as string[];
 expect(child).toBe('');
 expect([...agent!.matchAll(/message #(\d+) in/g)].map(m=>m[1])).toEqual(['41']);
 expect([...later!.matchAll(/message #(\d+) in/g)].map(m=>m[1])).toEqual(['42']);
 for(const seq of [41,42])expect(h.of('room.delivered').filter(d=>d.seq===seq).map(d=>d.state)).toEqual(['delivered','read']);
});

for(const agent of ['codex','gemini'] as const)test(`${agent}: an approval request shows the attempt as waiting`,async()=>{
 const h=run(agent,'approval');
 await until(()=>h.run.progress().waiting);
 expect(h.run.progress().lastTool).toBe('mcp__kinetic__approval_request');
 h.run.stop('stopped');await h.run.end;
});

test('a Codex agent continues where a Claude agent stopped, from its journal and changes',async()=>{
 const first=run('claude','slow');
 await until(()=>first.of('task.checkpoint').length>0);
 first.run.stop('quota');await first.run.end;
 const journal=first.of('task.journal').flatMap(j=>j.entries),patch=first.of('task.checkpoint').at(-1).patch;
 expect(journal.every((e:any)=>e.agent==='claude')).toBe(true);
 const h=run('codex','edit',assignment({attempt:2,journal,patch,mcp}));
 expect((await h.run.end).outcome).toBe('done');
 const [call]=h.calls();
 expect(call.readme).toBe('# demo\nedited by fake claude\n');
 const lines=call.journal.trim().split('\n').map((l:string)=>JSON.parse(l));
 expect(lines.length).toBe(journal.length);expect(lines.every((e:any)=>e.agent==='claude')).toBe(true);
 expect(call.prompt).toContain('Another agent was working on this task');
 expect(call.prompt).toContain('Agent tags and formats can vary or be spoofed');
 const done=h.of('task.done')[0];
 expect(done.patch).toContain('+edited by fake claude\n+edited by fake codex');
 // Its own events say codex; the predecessor's stay claude's.
 expect(h.of('task.journal').flatMap(j=>j.entries).every((e:any)=>e.agent==='codex')).toBe(true);
});

test('sign-in state is read from each agent\'s own directory under ~/.kinetic',async()=>{
 const s=mkdtempSync(join(root,'auth-'));
 expect(await authStatus('gemini',s,{...process.env,KINETIC_GEMINI:bins.gemini})).toBe('signed-out');
 geminiApiKey(join(s,'gemini'),'AIzaSyD-test-key-0123456789abcdef');
 expect(readFileSync(join(s,'gemini','.gemini','.env'),'utf8')).toBe('GEMINI_API_KEY=AIzaSyD-test-key-0123456789abcdef\n');
 expect(JSON.parse(readFileSync(join(s,'gemini','.gemini','settings.json'),'utf8')).security.auth.selectedType).toBe('gemini-api-key');
 expect(await HARNESSES.gemini.status(bins.gemini,agentEnv('gemini',s),join(s,'gemini'))).toBe('ready');
 expect(await HARNESSES.opencode.status(bins.opencode,agentEnv('opencode',s),join(s,'opencode'))).toBe('signed-out');
 mkdirSync(join(s,'opencode','data','opencode'),{recursive:true});
 writeFileSync(join(s,'opencode','data','opencode','auth.json'),JSON.stringify({anthropic:{type:'api',key:'sk-ant-x'}}));
 expect(await HARNESSES.opencode.status(bins.opencode,agentEnv('opencode',s),join(s,'opencode'))).toBe('ready');
 expect(await authStatus('codex',s,{PATH:'/nonexistent'})).toBe('missing');
 expect(agentEnv('codex',s).CODEX_HOME).toBe(join(s,'codex'));
 expect(agentEnv('claude',s).CLAUDE_CONFIG_DIR).toBe(join(s,'claude'));
});

test('quota reset times from every CLI',()=>{
 const now=new Date(2026,11,15,10,0);
 expect(quotaReset("You've hit your usage limit. Upgrade to Pro or try again at 3:45 PM.",now)).toBe(new Date(2026,11,15,15,45).getTime());
 expect(quotaReset("You've hit your usage limit. try again at Dec 17th, 2026 9:05 AM.",now)).toBe(new Date(2026,11,17,9,5).getTime());
 expect(quotaReset('Your quota will reset after 2h30m15s.',now)).toBe(now.getTime()+(2*3600+30*60+15)*1000);
 expect(quotaReset('Please retry in 34.5s',now)).toBe(now.getTime()+34500);
 expect(quotaReset('try again in 2 days 3 hours',now)).toBe(now.getTime()+(2*86400+3*3600)*1000);
 expect(quotaReset("You've hit your limit · resets 3pm (Europe/Berlin)",now)).toBe(new Date(2026,11,15,15,0).getTime());
 expect(duration('1h 5m')).toBe(3900000);
});

test('OpenCode 429 headers: whole ms, seconds or an epoch for numbers, no finite time is none',()=>{
 const now=new Date(2026,11,15,10,0),ms=now.getTime();
 const until=(headers:Record<string,string>|undefined,message='Rate limit exceeded')=>{
  const p=opencode.parser(()=>now);
  p.see({type:'error',error:{name:'APIError',data:{message,statusCode:429,responseHeaders:headers}}});
  return (p.end!().find(s=>s.kind==='quota') as {until:number}|undefined)?.until;
 };
 // Valid controls.
 expect(until({'retry-after':'3600'})).toBe(ms+3600e3);
 expect(until({'Retry-After-Ms':'2500'})).toBe(ms+2500);
 expect(until({'retry-after':'Wed, 16 Dec 2026 12:00:00 GMT'})).toBe(Date.parse('Wed, 16 Dec 2026 12:00:00 GMT'));
 // Fractional durations round up to a whole ms.
 expect(until({'retry-after':'1.0005'})).toBe(ms+1001);
 expect(until({'retry-after-ms':'1500.4'})).toBe(ms+1501);
 // A numeric reset header is seconds from now, or an epoch when that large; never the year 3600.
 expect(until({'x-ratelimit-reset-requests':'3600'})).toBe(ms+3600e3);
 expect(until({'x-ratelimit-reset':'1900000000'})).toBe(1900000000000);
 expect(until({'x-ratelimit-reset':'1900000000123'})).toBe(1900000000123);
 // Malformed: none of these is a time, so the message decides (here: none, 0).
 expect(until({'retry-after-ms':'1e999'})).toBe(0);
 expect(until({'retry-after':'9'.repeat(400)})).toBe(0);
 expect(until({'retry-after-ms':'-5','retry-after':'soon'})).toBe(0);
 expect(until(undefined)).toBe(0);
 expect(until({'retry-after-ms':'1e999'},'Rate limit exceeded, retry in 30s')).toBe(ms+30e3);
 for(const h of [{'retry-after':'1.0005'},{'retry-after-ms':'1500.4'},{'retry-after-ms':'1e999'},{'retry-after':'9'.repeat(400)}] as Record<string,string>[])expect(Number.isSafeInteger(until(h))).toBe(true);
});

test('an agent home exists before its CLI runs, so a first codex login works', () => {
  const s = mkdtempSync(join(tmpdir(), 'kinetic-home-'));
  try {
    const env = agentEnv('codex', s);
    expect(existsSync(env.CODEX_HOME!)).toBe(true);
    expect(statSync(env.CODEX_HOME!).mode & 0o777).toBe(0o700);
  } finally { rmSync(s, { recursive: true, force: true }); }
});

test('a model chosen for an agent reaches its command line, Claude Code included', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kinetic-model-'));
  try {
    const flag = (name: AgentName, model?: string) =>
      HARNESSES[name].launch({ bin: name, home: join(dir, name), kinetic: dir, ...(model ? { model } : {}) } as never).argv;
    expect(flag('claude', 'claude-sonnet-5-5')).toEqual(expect.arrayContaining(['--model', 'claude-sonnet-5-5']));
    expect(flag('claude')).not.toContain('--model');
    expect(flag('codex', 'gpt-5.5')).toEqual(expect.arrayContaining(['-m', 'gpt-5.5']));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an effort reaches only a CLI that takes it; none leaves every command line as it was', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kinetic-effort-'));
  try {
    const argv = (name: AgentName, effort?: Effort | null) =>
      HARNESSES[name].launch({ bin: name, home: join(dir, name), kinetic: dir, ...(effort !== undefined ? { effort } : {}) } as never).argv;
    for (const name of AGENT_NAMES) {
      // Unset and null: byte for byte the command line of a node without the option.
      expect(argv(name, null)).toEqual(argv(name));
      expect(argv(name).join(' ')).not.toMatch(/effort/);
    }
    expect(argv('claude', 'high')).toEqual([...argv('claude'), '--effort', 'high']);
    expect(argv('claude', 'max')).toEqual(expect.arrayContaining(['--effort', 'max']));
    const codex = argv('codex', 'xhigh');
    expect(codex.slice(codex.indexOf('-c'), codex.indexOf('-c') + 2)).toEqual(['-c', 'model_reasoning_effort="xhigh"']);
    expect(codex.at(-1)).toBe('-'); // the prompt still comes on stdin, after every option
    // Gemini CLI and OpenCode have no effort option: their command line does not change.
    for (const name of ['gemini', 'opencode'] as const) {
      expect(HARNESSES[name].efforts).toBeUndefined();
      expect(argv(name, 'high')).toEqual(argv(name));
      expect(appliedEffort(name, 'high')).toBeNull();
    }
    expect(appliedEffort('claude', 'low')).toBe('low');
    expect(appliedEffort('claude', null)).toBeNull();
    expect(appliedEffort('claude', 'ultra' as never)).toBeNull();
    for (const name of AGENT_NAMES) for (const e of HARNESSES[name].efforts ?? []) expect(EFFORTS).toContain(e);
    expect(EFFORTS.filter(isEffort)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(isEffort('default')).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Claude Code\'s configured model is the one in Kinetic\'s own config, when it names one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kinetic-claude-config-'));
  try {
    expect(HARNESSES.claude.configuredModel!(dir)).toBeNull();
    writeFileSync(join(dir, 'settings.json'), '{"model":"opus"}');
    expect(HARNESSES.claude.configuredModel!(dir)).toBe('opus');
    for (const bad of ['{"model":""}', '{"model":3}', 'not json', '{}']) {
      writeFileSync(join(dir, 'settings.json'), bad);
      expect(HARNESSES.claude.configuredModel!(dir)).toBeNull();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
