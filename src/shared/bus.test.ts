import { test, expect } from 'bun:test';
import { parseMessage, check, checkFromHub, request, notify, authMessage, limits } from './bus';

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
  expect(authMessage('n1')).toBe('kinetic.bus.v1\nn1');
});
