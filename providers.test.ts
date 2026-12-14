import { expect, test } from 'bun:test';
import { createProviders, type Deps } from './providers';

// All tests use mocks: no real CLI is spawned and no login is attempted.
function mock(result: (cmd: string[]) => Promise<number | null>, installed = ['claude', 'codex'], timeout = 1000) {
  const calls: { cmd: string[]; interactive: boolean }[] = [];
  const deps: Deps = {
    which: bin => (installed.includes(bin) ? `/bin/${bin}` : null),
    timeout,
    spawn: async (cmd, { interactive, signal }) => {
      calls.push({ cmd, interactive });
      return Promise.race([
        result(cmd),
        new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(Error('aborted')))),
      ]);
    },
  };
  return { p: createProviders(deps), calls };
}

test('status maps exit codes from the official status commands', async () => {
  for (const [code, want] of [[0, 'ready'], [1, 'signed-out'], [2, 'unknown'], [null, 'unknown']] as const) {
    const { p, calls } = mock(async () => code);
    expect(await p.status('claude')).toBe(want);
    expect(await p.status('codex')).toBe(want);
    expect(calls).toEqual([
      { cmd: ['/bin/claude', 'auth', 'status'], interactive: false },
      { cmd: ['/bin/codex', 'login', 'status'], interactive: false },
    ]);
  }
});

test('status reports missing CLIs without spawning', async () => {
  const { p, calls } = mock(async () => 0, []);
  expect(await p.status('claude')).toBe('missing');
  expect(await p.status('codex')).toBe('missing');
  expect(calls).toEqual([]);
});

test('status is unknown on spawn failure or timeout', async () => {
  expect(await mock(async () => { throw Error('boom'); }).p.status('claude')).toBe('unknown');
  expect(await mock(() => new Promise(() => {}), undefined, 10).p.status('codex')).toBe('unknown');
});

test('login runs the interactive official command and reports success', async () => {
  const ok = mock(async () => 0);
  expect(await ok.p.login('claude')).toBe(true);
  expect(await ok.p.login('codex')).toBe(true);
  expect(ok.calls).toEqual([
    { cmd: ['/bin/claude', 'auth', 'login'], interactive: true },
    { cmd: ['/bin/codex', 'login'], interactive: true },
  ]);
  expect(await mock(async () => 1).p.login('claude')).toBe(false);
  expect(await mock(async () => { throw Error('x'); }).p.login('codex')).toBe(false);
  const missing = mock(async () => 0, []);
  expect(await missing.p.login('claude')).toBe(false);
  expect(missing.calls).toEqual([]);
});

test('unknown provider names are rejected', async () => {
  const { p, calls } = mock(async () => 0);
  await expect(p.status('toString' as never)).rejects.toThrow('Unknown provider');
  await expect(p.login('sh' as never)).rejects.toThrow('Unknown provider');
  expect(calls).toEqual([]);
});
