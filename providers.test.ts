import { expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { createProviders, processSpawn, type Deps } from './providers';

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

test('a cancel signal stops status and login and reports neither as success', async () => {
  const hang = () => new Promise<number>(() => {});
  const abort = new AbortController();
  const { p } = mock(hang, undefined, 60_000);
  const pending = [p.status('claude', abort.signal), p.login('claude', abort.signal)];
  abort.abort();
  expect(await Promise.all(pending)).toEqual(['unknown', false]);
  const done = mock(async () => 0);
  expect(await done.p.login('claude', abort.signal)).toBe(false);
  expect(done.calls).toEqual([]);
});

// Disposable subprocesses only: `sh` loops that never touch a provider CLI or the network.
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('processSpawn escalates to SIGKILL and settles only after the child exits', async () => {
  const pidFile = `${tmpdir()}/kinetic-spawn-${process.pid}-${Date.now()}`;
  const abort = new AbortController();
  const run = processSpawn(200)(['sh', '-c', `trap '' TERM; echo $$ > '${pidFile}'; while :; do sleep 0.05; done`], { interactive: false, signal: abort.signal });
  while (!(await Bun.file(pidFile).exists()) || !(await Bun.file(pidFile).text()).trim()) await Bun.sleep(20);
  const pid = Number(await Bun.file(pidFile).text());
  await Bun.file(pidFile).delete();
  const start = Date.now();
  abort.abort();
  expect(await run).toBe(137); // 128 + SIGKILL
  expect(Date.now() - start).toBeGreaterThanOrEqual(150);
  expect(alive(pid)).toBe(false);
});

test('processSpawn returns the exit code and skips spawning when already aborted', async () => {
  const signal = new AbortController().signal;
  expect(await processSpawn()(['sh', '-c', 'exit 3'], { interactive: false, signal })).toBe(3);
  expect(await processSpawn()(['sh', '-c', 'exit 0'], { interactive: false, signal: AbortSignal.abort() })).toBeNull();
});
