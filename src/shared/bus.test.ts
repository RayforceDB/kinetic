import { test, expect } from 'bun:test';
import { parseMessage, check, checkFromHub, request, notify, authMessage, limits, mainModel, isRequires, provides, unmet, meets, runsNeeds, runsNeedsNow, claim, PROTOCOL, type AgentDetail } from './bus';

test('messages are JSON-RPC 2.0 and bounded', () => {
  expect(parseMessage(JSON.stringify(request(1, 'ready', { agents: 1, projects: 'all' })))).toMatchObject({ method: 'ready' });
  expect(parseMessage(JSON.stringify(notify('event', {})))).toMatchObject({ method: 'event' });
  expect(parseMessage('{"jsonrpc":"2.0","id":1,"result":true}')).toMatchObject({ result: true });
  for (const bad of ['', 'nope', '{"jsonrpc":"1.0","method":"x"}', '{"jsonrpc":"2.0"}', '[]', 'x'.repeat(limits.frame + 1)]) expect(parseMessage(bad)).toBeNull();
});

test('node requests are validated', () => {
  expect(check.ready({ agents: 2, projects: ['RayforceDB/kinetic'] })).not.toBeNull();
  expect(check.ready({ agents: 0, projects: 'all' })).not.toBeNull();
  expect(check.ready({ agents: 99, projects: 'all' })).toBeNull();
  expect(check.ready({ agents: 1, projects: ['not a repo'] })).toBeNull();
  expect(check['task.journal']({ task: 't', attempt: 1, n: 0, entries: [{ type: 'assistant' }] })).not.toBeNull();
  expect(check['task.journal']({ task: 't', attempt: 0, n: 0, entries: [] })).toBeNull();
  expect(check['task.yield']({ task: 't', attempt: 1, reason: 'bored' })).toBeNull();
  expect(check.auth({ token: 'abc' })).not.toBeNull();
  expect(check.auth({})).toBeNull();
});

test('assignments are validated by the node', () => {
  const a = { task: 't1', attempt: 2, role: { name: 'review', prompt: 'Review it.' }, repo: 'o/r', kind: 'pr', number: 5, ref: 'abc', title: 'T', journal: [], patch: '' };
  expect(checkFromHub['task.assign'](a)).not.toBeNull();
  expect(checkFromHub['task.assign']({ ...a, role: { name: 'Bad Name', prompt: '' } })).toBeNull();
  expect(checkFromHub['task.assign']({ ...a, kind: 'commit' })).toBeNull();
  // Number 0: the project as a whole, never a pull request.
  expect(checkFromHub['task.assign']({ ...a, kind: 'issue', number: 0 })).not.toBeNull();
  expect(checkFromHub['task.assign']({ ...a, kind: 'pr', number: 0 })).toBeNull();
  // A draft (1.2.0): the revision, and for a review its patch.
  expect(checkFromHub['task.assign']({ ...a, draft: { revision: 2, patch: 'diff --git a/x b/x\n' } })).not.toBeNull();
  expect(checkFromHub['task.assign']({ ...a, draft: { revision: 1 } })).not.toBeNull();
  expect(checkFromHub['task.assign']({ ...a, draft: { revision: 0 } })).toBeNull();
  expect(checkFromHub['task.assign']({ ...a, draft: { revision: 1, patch: 7 } })).toBeNull();
  expect(check.ready({ agents: 1, projects: 'all', drafts: true })).not.toBeNull();
  expect(check.ready({ agents: 1, projects: 'all', drafts: 'yes' })).toBeNull();
  expect(authMessage('n1')).toBe('kinetic.bus.v1\nn1');
});

test('rooms and the attempt MCP token are validated', () => {
  expect(check['room.post']({ room: '#RayforceDB/kinetic', text: 'How do we name migrations?' })).not.toBeNull();
  expect(check['room.post']({ room: 'lobby', text: 'x' })).toBeNull();
  expect(check['room.post']({ room: '#lobby', text: '' })).toBeNull();
  expect(check['room.read']({ room: '#task/t1', since: 3 })).not.toBeNull();
  const a = { task: 't1', attempt: 1, role: { name: 'fix', prompt: 'Fix it.' }, repo: 'o/r', kind: 'issue', number: 9, ref: 'main', title: 'T', journal: [], patch: '' };
  expect(checkFromHub['task.assign']({ ...a, mcp: { url: 'https://hub.example.org/mcp', token: 'tok' } })).not.toBeNull();
  expect(checkFromHub['task.assign']({ ...a, mcp: { url: 'file:///etc', token: 'tok' } })).toBeNull();
});

test('a task.assign may carry the coordinator\'s instructions for the task, bounded', () => {
  const a = { task: 't1', attempt: 1, role: { name: 'fix', prompt: 'Fix it.' }, repo: 'o/r', kind: 'issue', number: 9, ref: 'main', title: 'T', journal: [], patch: '' };
  expect(checkFromHub['task.assign']({ ...a, instructions: 'Only touch src/ipc; base dev.' })).not.toBeNull();
  expect(checkFromHub['task.assign']({ ...a, instructions: 'x'.repeat(16 * 1024) })).not.toBeNull();
  expect(checkFromHub['task.assign']({ ...a, instructions: 'x'.repeat(16 * 1024 + 1) })).toBeNull();
  expect(checkFromHub['task.assign']({ ...a, instructions: 7 })).toBeNull();
});

test('mentions, message kinds, approvals and usage are validated', () => {
  expect(check['room.post']({ room: '#o/r', text: 'Which migration style?', kind: 'question', mentions: ['brain', 'agent:t7'] })).not.toBeNull();
  expect(check['room.post']({ room: '#o/r', text: 'x', mentions: ['not a mention!'] })).toBeNull();
  expect(check['room.post']({ room: '#task/t7', text: 'ok', kind: 'approval.reply', reply_to: 12, decision: 'approve' })).not.toBeNull();
  expect(check['room.post']({ room: '#task/t7', text: 'ok', kind: 'approval.reply', decision: 'approve' })).toBeNull();
  expect(check['room.post']({ room: '#task/t7', text: 'ok', decision: 'deny' })).toBeNull();
  expect(check['task.usage']({ task: 't7', attempt: 1, input_tokens: 1200, output_tokens: 300, cost_usd: 0.04 })).not.toBeNull();
  expect(check['task.usage']({ task: 't7', attempt: 1, input_tokens: -1, output_tokens: 0 })).toBeNull();
});

test('the agent a node ran an attempt with is optional, and a plain name when given', () => {
  const usage = { task: 't7', attempt: 1, input_tokens: 1, output_tokens: 2 };
  for (const agent of ['claude', 'codex', 'gemini', 'opencode', 'some-new-cli']) {
    expect(check['task.usage']({ ...usage, agent })).not.toBeNull();
    expect(check['task.journal']({ task: 't7', attempt: 1, n: 1, entries: [{ type: 'x', agent }], agent })).not.toBeNull();
    expect(check['task.done']({ task: 't7', attempt: 1, output: 'ok', patch: '', agent })).not.toBeNull();
  }
  for (const agent of ['', 'Codex', 'a b', 7, 'x'.repeat(40)]) {
    expect(check['task.usage']({ ...usage, agent })).toBeNull();
    expect(check['task.journal']({ task: 't7', attempt: 1, n: 1, entries: [], agent })).toBeNull();
    expect(check['task.done']({ task: 't7', attempt: 1, output: 'ok', patch: '', agent })).toBeNull();
  }
});

test('the models an attempt ran on are optional: model names with their tokens', () => {
  const usage = { task: 't7', attempt: 1, input_tokens: 1, output_tokens: 2 };
  for (const models of [{}, { 'claude-opus-5-5': 1200, 'claude-haiku-5-5': 40 }, { 'gpt-6-luna': 0 }, { 'opencode/big-pickle': 9 }, { 'claude-opus-5-5[1m]': 3 }])
    expect(check['task.usage']({ ...usage, models })).not.toBeNull();
  for (const models of [[], 'opus', { 'a b': 1 }, { opus: -1 }, { opus: 1.5 }, { ['x'.repeat(121)]: 1 }, Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`m${i}`, 1]))])
    expect(check['task.usage']({ ...usage, models })).toBeNull();
  // task.done carries them in its usage; the hub checks that usage like task.usage.
  expect(check['task.done']({ task: 't7', attempt: 1, output: 'ok', patch: '', usage: { input_tokens: 1, output_tokens: 2, models: { opus: 3 } } })).not.toBeNull();
  expect(mainModel({ 'claude-haiku-5-5': 40, 'claude-opus-5-5': 1200 })).toBe('claude-opus-5-5');
  expect(mainModel({})).toBeNull();
  expect(mainModel(null)).toBeNull();
});

test('ready names the model chosen for each agent', () => {
  const ready = (model: unknown) => check.ready({ agents: 1, projects: 'all', agents_detail: [{ name: 'claude', state: 'ready', model }] });
  for (const model of ['default', 'opus', 'claude-opus-5-5', 'x'.repeat(120)]) expect(ready(model)).not.toBeNull();
  for (const model of [7, 'x'.repeat(121)]) expect(ready(model)).toBeNull();
});

test('spawning and handing off work are validated', () => {
  expect(check['task.spawn']({ role: 'test', title: 'Cover the parser', prompt: 'Write tests for src/parse.ts.', budget_tokens: 200000 })).not.toBeNull();
  expect(check['task.spawn']({ role: 'Test!', title: 'x', prompt: 'y' })).toBeNull();
  expect(check['task.handoff']({ to: 'queue', note: 'Needs someone who knows Rust.' })).not.toBeNull();
  expect(check['task.handoff']({ to: 'agent:t9', note: '' })).not.toBeNull();
  expect(check['task.handoff']({ to: 'bob', note: '' })).toBeNull();
});

test('board requests are validated', () => {
  expect(check.auth({ session: 'csrf-token' })).not.toBeNull();
  expect(check.auth({ session: '' })).toBeNull();
  expect(check['room.read']({ room: '#lobby', last: 50 })).not.toBeNull();
  expect(check['room.read']({ room: '#lobby', last: 0 })).toBeNull();
  expect(check['room.read']({ room: '#lobby', last: 5000 })).toBeNull();
  expect(check['task.get']({ task: '12' })).not.toBeNull();
  for (const bad of [{ task: 12 }, { task: 'x' }, { task: '' }, {}]) expect(check['task.get'](bad)).toBeNull();
  expect(check['messages.by']({ login: 'octo', limit: 20 })).not.toBeNull();
  for (const bad of [{ login: 'no spaces' }, { login: 'octo', limit: 0 }, { login: 'octo', limit: 1000 }]) expect(check['messages.by'](bad)).toBeNull();
});

test('live delivery: room.message to nodes, room.delivered from them, room.seen and room.route from boards',()=>{
 const d:Record<string,unknown>={task:'5',attempt:1,seq:9,room:'#task/5',from:{kind:'person',login:'maint'},kind:'message',text:'hi'};
 expect(checkFromHub['room.message'](d)).toEqual(d as never);
 expect(checkFromHub['room.message']({...d,reply_to:3})).not.toBeNull();
 expect(checkFromHub['room.message']({...d,room:'lobby'})).toBeNull();
 expect(checkFromHub['room.message']({...d,kind:'shout'})).toBeNull();
 expect(checkFromHub['room.message']({...d,text:'x'.repeat(16*1024+1)})).toBeNull();
 expect(check['room.delivered']({task:'5',attempt:1,seq:9,state:'read'})).not.toBeNull();
 expect(check['room.delivered']({task:'5',attempt:1,seq:9,state:'seen'})).toBeNull();
 expect(check['room.delivered']({task:'5',attempt:0,seq:9,state:'read'})).toBeNull();
 expect(check['room.seen']({room:'#lobby',seq:4})).not.toBeNull();
 expect(check['room.seen']({room:'#lobby',seq:0})).toBeNull();
 expect(check['room.route']({room:'#lobby'})).not.toBeNull();
 expect(check['room.route']({room:'#lobby',text:'@agent:5 hi',mentions:['brain'],reply_to:2})).not.toBeNull();
 expect(check['room.route']({room:'#lobby',mentions:['not a mention']})).toBeNull();
});

test('a node may report its toolchains in ready, bounded', () => {
  const r = { agents: 1, projects: 'all' as const };
  expect(check.ready({ ...r, tools: { python3: '3.13.5', gcc: '14.2.0', 'g++': '14.2.0', make: '4.4.1' } })).not.toBeNull();
  expect(check.ready({ ...r, tools: {} })).not.toBeNull();
  expect(check.ready({ ...r, tools: { Python: '3' } })).toBeNull();
  expect(check.ready({ ...r, tools: { python3: 3 } })).toBeNull();
  expect(check.ready({ ...r, tools: { python3: 'x'.repeat(65) } })).toBeNull();
  expect(check.ready({ ...r, tools: ['python3'] })).toBeNull();
  expect(check.ready({ ...r, tools: { 'pkg:libpq-dev': '17.2-1' } })).not.toBeNull();
  expect(check.ready({ ...r, tools: { 'pkg:Bad Name': '1' } })).toBeNull();
  expect(check.ready({ ...r, tools: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`t${i}`, '1'])) })).toBeNull();
});

test('requirements come from a small vocabulary, and tools satisfy them', () => {
  expect(isRequires(['python', 'cc', 'make'])).toBe(true);
  expect(isRequires([])).toBe(true);
  expect(isRequires(['python', 'python'])).toBe(false);
  expect(isRequires(['cobol'])).toBe(false);
  expect(isRequires('python')).toBe(false);
  const tools = { python3: '3.13.5', clang: '19.1.7', make: '4.4.1' };
  expect(provides(tools)).toEqual(['python', 'cc', 'make']);
  expect(provides(undefined)).toEqual([]);
  expect(unmet(tools, ['python', 'cc'])).toEqual([]);
  expect(unmet(tools, ['rust', 'cc', 'go'])).toEqual(['rust', 'go']);
  expect(unmet(null, ['python'])).toEqual(['python']);
  expect(unmet(null, undefined)).toEqual([]);
  expect(isRequires(['pkg:libpq-dev', 'python'])).toBe(true);
  expect(isRequires(['pkg:'])).toBe(false);
  expect(unmet({ 'pkg:libpq-dev': '17' }, ['pkg:libpq-dev', 'pkg:libgdal-dev'])).toEqual(['pkg:libgdal-dev']);
  expect(check['task.spawn']({ role: 'fix', title: 'T', prompt: 'P', requires: ['python'] })).not.toBeNull();
  expect(check['task.spawn']({ role: 'fix', title: 'T', prompt: 'P', requires: ['perl'] })).toBeNull();
  expect(check['role.define']({ name: 'fix', prompt: 'P', requires: ['cc', 'make'] })).not.toBeNull();
  expect(check['role.define']({ name: 'fix', prompt: 'P', requires: 'cc' })).toBeNull();
});

test('hello may carry the latest release; one that does not parse is dropped, not refused', () => {
  const hello = (latest?: unknown) => checkFromHub.hello({ protocol: PROTOCOL, nonce: 'n', now: 1, ...latest === undefined ? {} : { latest } });
  expect(hello()).toEqual({ protocol: PROTOCOL, nonce: 'n', now: 1 });
  expect(hello('1.0.4')).toEqual({ protocol: PROTOCOL, nonce: 'n', now: 1, latest: '1.0.4' });
  for (const bad of ['v1.0.4', '1.0', 7, '1.0.4; rm -rf /', 'x'.repeat(300)]) expect(hello(bad)).toEqual({ protocol: PROTOCOL, nonce: 'n', now: 1 });
  expect(checkFromHub['hub.latest']({ latest: '2.0.0' })).toEqual({ latest: '2.0.0' });
  expect(checkFromHub['hub.latest']({ latest: 'latest' })).toBeNull();
  expect(checkFromHub['node.update']({ latest: '1.0.4', by: 'alice' })).toEqual({ latest: '1.0.4', by: 'alice' });
  expect(checkFromHub['node.update']({ latest: '../1.0.4' })).toBeNull();
});

test('ready may say how the node updates', () => {
  const ready = (update: unknown) => check.ready({ agents: 1, projects: 'all', update });
  expect(ready({ mode: 'auto', updater: true, state: 'current' })).not.toBeNull();
  expect(ready({ mode: 'off', updater: false, state: 'available', to: '1.0.4' })).not.toBeNull();
  expect(ready({ mode: 'auto', updater: true, state: 'draining', to: '1.0.4' })).not.toBeNull();
  for (const bad of [{ mode: 'sometimes', updater: true, state: 'current' }, { mode: 'auto', state: 'current' }, { mode: 'auto', updater: true, state: 'gone' },
    { mode: 'auto', updater: true, state: 'available', to: 'next' }, 'auto']) expect(ready(bad)).toBeNull();
  expect(check['node.update']({ pin: 'a'.repeat(64) })).not.toBeNull();
  expect(check['node.update']({ pin: 'node' })).toBeNull();
});

// #84: a role's model tier and effort.
test('a role\'s model tier and effort are validated wherever they travel', () => {
  const role = { name: 'review', prompt: 'p' };
  expect(check['role.define']({ ...role, model: 'strong', effort: 'high' })).not.toBeNull();
  expect(check['role.define']({ ...role, model: null, effort: null })).not.toBeNull();
  for (const bad of [{ model: 'opus' }, { model: 'STRONG' }, { effort: 'ultra' }, { effort: 3 }]) expect(check['role.define']({ ...role, ...bad })).toBeNull();
  const assign = { task: 't', attempt: 1, repo: 'a/b', kind: 'pr', number: 1, ref: 'abc', title: 'x', journal: [], patch: '' };
  expect(checkFromHub['task.assign']({ ...assign, role: { ...role, model: 'fast', effort: 'max' } })).not.toBeNull();
  // One the node does not know (a newer hub's) is refused, never run without it.
  expect(checkFromHub['task.assign']({ ...assign, role: { ...role, model: 'huge' } })).toBeNull();
  expect(checkFromHub['task.assign']({ ...assign, role: { ...role, effort: 'ultra' } })).toBeNull();
  const spawn = { role: 'search', title: 't', prompt: 'p' };
  expect(check['task.spawn']({ ...spawn, model: 'fast', effort: 'low' })).not.toBeNull();
  expect(check['task.spawn']({ ...spawn, model: null })).toBeNull();
  const usage = { task: 't', attempt: 1, input_tokens: 1, output_tokens: 1 };
  expect(check['task.usage']({ ...usage, tier: 'strong', effort: 'high' })).not.toBeNull();
  expect(check['task.usage']({ ...usage, effort_unsupported: 'high' })).not.toBeNull();
  expect(check['task.usage']({ ...usage, effort: 'high', effort_unsupported: 'high' })).toBeNull();
  // A newer node's names pass (its tokens still count); the hub keeps only those it knows.
  expect(check['task.usage']({ ...usage, tier: 'frontier', effort: 'ultra' })).not.toBeNull();
  expect(check['task.usage']({ ...usage, tier: 3 })).toBeNull();
  const ready = (d: Record<string, unknown>) => check.ready({ agents: 1, projects: 'all', agents_detail: [{ name: 'claude', state: 'ready', ...d }] });
  expect(ready({ tiers: ['fast', 'standard', 'strong'], effort: 'max' })).not.toBeNull();
  expect(ready({ tiers: [] })).not.toBeNull();
  // A newer node's tiers or effort do not get its ready refused by this hub.
  expect(ready({ tiers: ['fast', 'frontier'], effort: 'ultra' })).not.toBeNull();
  for (const bad of [{ tiers: 'fast' }, { tiers: [3] }, { tiers: [''] }, { effort: 3 }, { tiers: Array(9).fill('fast') }]) expect(ready(bad)).toBeNull();
});

test('an agent meets a role\'s tier and effort only when it says it runs them', () => {
  const all = { tiers: ['fast', 'standard', 'strong'], effort: 'max' };
  expect(meets({}, {})).toBe(true); // a role without either needs nothing, also of older nodes
  expect(meets({}, undefined)).toBe(true);
  expect(meets({}, { model: 'fast' })).toBe(false); // an older node does not say: no tiered task
  expect(meets({}, { effort: 'low' })).toBe(false);
  expect(meets(all, { model: 'strong', effort: 'max' })).toBe(true);
  expect(meets({ tiers: ['fast', 'standard'], effort: 'medium' }, { model: 'strong' })).toBe(false);
  expect(meets({ tiers: ['fast', 'standard'], effort: 'medium' }, { effort: 'high' })).toBe(false);
  expect(meets({ tiers: ['fast', 'standard'], effort: 'medium' }, { model: 'standard', effort: 'medium' })).toBe(true);
  // No effort beside tiers: its CLI has no effort option; the role's effort is not applied, and the run says so.
  expect(meets({ tiers: [] }, { effort: 'max' })).toBe(true);
  expect(meets({ tiers: [] }, { model: 'fast' })).toBe(false);
  // What a hub kept that is not valid meets nothing.
  // Names this hub does not know are left out of the match: an unknown tier offers nothing, an unknown effort meets no effort.
  expect(meets({ tiers: ['huge', 'fast'] }, { model: 'fast' })).toBe(true);
  expect(meets({ tiers: ['huge'] }, { model: 'strong' })).toBe(false);
  expect(meets({ tiers: ['fast'], effort: 'ultra' }, { effort: 'low' })).toBe(false);
  expect(meets({ tiers: ['fast'], effort: 'ultra' }, { model: 'fast' })).toBe(true);
  expect(runsNeeds([{ state: 'quota', ...all }, { state: 'ready', tiers: ['fast'] }], { model: 'strong' })).toBe(false);
  expect(runsNeeds([{ state: 'quota', ...all }, { state: 'ready', ...all }], { model: 'strong' })).toBe(true);
  expect(runsNeeds(null, { model: 'fast' })).toBe(false);
  expect(runsNeeds(null, {})).toBe(true);
});

test('an agent at a limit of its own (max) still runs a tier, but takes no such task until it has room', () => {
  const all = { tiers: ['fast', 'standard', 'strong'], effort: 'max' };
  const ready = (d: Record<string, unknown>) => check.ready({ agents: 2, projects: 'all', agents_detail: [{ name: 'claude', state: 'ready', ...d }] });
  expect(ready({ running: 1, max: 1 })).not.toBeNull();
  for (const bad of [{ max: 0 }, { max: -1 }, { max: 1.5 }, { max: '2' }]) expect(ready(bad)).toBeNull();
  const full = [{ state: 'ready', running: 2, max: 2, ...all }];
  expect(runsNeeds(full, { model: 'strong' })).toBe(true); // capable: the node is counted as one that runs it
  expect(runsNeedsNow(full, { model: 'strong' })).toBe(false); // but not given it now
  expect(runsNeedsNow([...full, { state: 'ready', running: 0, ...all }], { model: 'strong' })).toBe(true); // another agent there has room
  expect(runsNeedsNow([{ state: 'ready', running: 1, max: 2, ...all }], { model: 'strong' })).toBe(true);
  expect(runsNeedsNow([{ state: 'ready', ...all }], { model: 'strong' })).toBe(true); // an older node says no max
  expect(runsNeedsNow(full, {})).toBe(true); // a role without tier or effort: any agent, by the node's own count
  // A tiered task just sent counts against the least busy agent that runs it with room; a plain one against none.
  const sent: AgentDetail[] = [{ name: 'claude', state: 'ready', running: 0, max: 1, ...all } as AgentDetail, { name: 'codex', state: 'ready', running: 0, tiers: ['fast'], effort: 'max' }];
  claim(sent, {});
  expect(sent.map(a => a.running)).toEqual([0, 0]);
  claim(sent, { model: 'strong' });
  expect(sent.map(a => a.running)).toEqual([1, 0]);
  expect(runsNeedsNow(sent, { model: 'strong' })).toBe(false);
  claim(sent, { model: 'strong' }); // none has room: nothing changes
  expect(sent.map(a => a.running)).toEqual([1, 0]);
});
