import { test, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ask, askWith, CLAUDE_ARGV, DEFAULT_LIMITS, GenerationFailed, ProviderError } from './local-model';

let bin = '';
let record = '';
let savedPath: string | undefined;
let restoreSpawn: (() => void) | undefined;
const fast = { ...DEFAULT_LIMITS, timeoutMs: 2000 };

function mock(name: string, body: string) {
  const file = join(bin, name);
  writeFileSync(file, `#!${process.execPath}\nconst RECORD=${JSON.stringify(record)};\n${body}\n`);
  chmodSync(file, 0o755);
}

function mockSpawn(implementation: () => ReturnType<typeof Bun.spawn>) {
  const spawn = spyOn(Bun, 'spawn').mockImplementation(implementation);
  restoreSpawn = () => spawn.mockRestore();
}

function mockSubprocess(exited: Promise<number>, kill: (signal: string) => void, stderr?: ReadableStream<Uint8Array>) {
  mockSpawn(() => ({
    exited,
    kill,
    stdin: { write() {}, end() {} },
    stdout: new ReadableStream<Uint8Array>(),
    stderr: stderr ?? new ReadableStream<Uint8Array>(),
  } as unknown as ReturnType<typeof Bun.spawn>));
}

async function expectGenerationFailure(result: Promise<string>, kind: GenerationFailed['kind'], message: string) {
  await expect(result).rejects.toBeInstanceOf(GenerationFailed);
  await expect(result).rejects.toBeInstanceOf(ProviderError);
  await expect(result).rejects.toMatchObject({ kind, message });
}

async function expectOrdinaryFailure(result: Promise<string>, message: string) {
  const error = await result.catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(ProviderError);
  expect(error).not.toBeInstanceOf(GenerationFailed);
  expect(error).toMatchObject({ message });
  expect(error).not.toHaveProperty('cause');
}

beforeEach(() => {
  bin = mkdtempSync(join(tmpdir(), 'kinetic-mock-bin-'));
  record = join(bin, 'record.json');
  savedPath = process.env.PATH;
  // Only the mock directory: no real provider CLI is reachable.
  process.env.PATH = bin;
});

afterEach(() => {
  restoreSpawn?.();
  restoreSpawn = undefined;
  if (savedPath === undefined) delete process.env.PATH;
  else process.env.PATH = savedPath;
  delete process.env.KINETIC_TEST_SECRET;
  rmSync(bin, { recursive: true, force: true });
});

test('launches the fixed claude command in an empty temp cwd with the prompt on stdin only', async () => {
  process.env.KINETIC_TEST_SECRET = 'must-not-leak';
  mock('claude', `
    const { readdirSync, writeFileSync } = require('node:fs');
    const stdin = await new Response(Bun.stdin.stream()).text();
    writeFileSync(RECORD, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(),
      entries: readdirSync(process.cwd()), env: {KINETIC_TEST_SECRET:process.env.KINETIC_TEST_SECRET,TMPDIR:process.env.TMPDIR,TERM:process.env.TERM}, stdin }));
    process.stdout.write('review: looks fine\\n');
  `);
  const prompt = 'Review this diff:\n--- a\n+++ b\n$(rm -rf /) `id` --tools default';
  expect(await askWith('claude', prompt, fast)).toBe('review: looks fine\n');
  const seen = JSON.parse(readFileSync(record, 'utf8'));
  expect(seen.argv).toEqual(CLAUDE_ARGV.slice(1));
  expect(seen.argv.join('\n')).not.toContain('Review this diff');
  expect(seen.stdin).toBe(prompt);
  expect(seen.entries).toEqual([]);
  expect(seen.cwd).toContain('kinetic-model-');
  expect(existsSync(seen.cwd)).toBe(false);
  expect(seen.env.KINETIC_TEST_SECRET).toBeUndefined();
  expect(seen.env.TMPDIR).toBe(seen.cwd);
  expect(seen.env.TERM).toBe('dumb');
  // The tool-free and config-free flags are all present.
  const argv: string[] = seen.argv;
  expect(argv[argv.indexOf('--tools') + 1]).toBe('');
  for (const flag of ['-p', '--strict-mcp-config', '--restricted', '--safe-mode', '--disable-slash-commands', '--no-session-persistence'])
    expect(argv).toContain(flag);
  expect(argv[argv.indexOf('--mcp-config') + 1]).toBe('{"mcpServers":{}}');
  expect(argv[argv.indexOf('--permission-mode') + 1]).toBe('dontAsk');
  expect(argv).not.toContain('--dangerously-skip-permissions');
});

test('refuses codex without launching anything', async () => {
  mock('codex', `require('node:fs').writeFileSync(RECORD, 'launched'); console.log('x');`);
  await expectGenerationFailure(ask('codex', 'hello'), 'not-started',
    'Refused: codex CLI has no documented way to disable its shell and file tools');
  await expectGenerationFailure(askWith('gemini' as never, 'hello', fast), 'not-started', 'Unknown provider');
  expect(existsSync(record)).toBe(false);
});

test('rejects bad prompts before launching', async () => {
  mock('claude', `require('node:fs').writeFileSync(RECORD, 'launched'); console.log('x');`);
  for (const prompt of ['', '  \n', 42 as never])
    await expectGenerationFailure(askWith('claude', prompt, fast), 'not-started', 'Expected a non-empty text prompt');
  await expectGenerationFailure(askWith('claude', 'a\0b', fast), 'not-started', 'Prompt must be text');
  await expectGenerationFailure(askWith('claude', 'é'.repeat(6), { ...fast, maxPromptBytes: 11 }), 'not-started', 'Prompt too large');
  expect(existsSync(record)).toBe(false);
});

test('kills a provider that exceeds the timeout', async () => {
  mock('claude', `require('node:fs').writeFileSync(RECORD, String(process.pid)); await Bun.sleep(60_000);`);
  const started = Date.now();
  await expectGenerationFailure(askWith('claude', 'hi', { ...fast, timeoutMs: 300 }), 'exited', 'Provider timed out');
  expect(Date.now() - started).toBeLessThan(5000);
  const pid = Number(readFileSync(record, 'utf8'));
  expect(() => process.kill(pid, 0)).toThrow();
});

test('kills a provider that ignores stdin and never finishes writing', async () => {
  mock('claude', `await Bun.sleep(60_000);`);
  await expectGenerationFailure(
    askWith('claude', 'x'.repeat(4 << 20), { ...fast, timeoutMs: 300, maxPromptBytes: 8 << 20 }),
    'exited', 'Provider timed out',
  );
});

test('kills a provider whose output exceeds the limit', async () => {
  mock('claude', `require('node:fs').writeFileSync(RECORD, String(process.pid));
    const chunk = 'y'.repeat(4096); for (;;) process.stdout.write(chunk);`);
  await expectGenerationFailure(askWith('claude', 'hi', { ...fast, maxOutputBytes: 10_000 }), 'exited', 'Provider output too large');
  const pid = Number(readFileSync(record, 'utf8'));
  expect(() => process.kill(pid, 0)).toThrow();
});

test('accepts output exactly at the limit and drains excessive stderr without hanging', async () => {
  mock('claude', `process.stderr.write('w'.repeat(1 << 20)); process.stdout.write('z'.repeat(1000));`);
  expect(await askWith('claude', 'hi', { ...fast, maxOutputBytes: 1000, maxErrorBytes: 64 })).toBe('z'.repeat(1000));
});

test('reports failures, empty and non-text output', async () => {
  mock('claude', `process.stderr.write('not logged in\\x1b[0m'); process.exit(3);`);
  await expectGenerationFailure(askWith('claude', 'hi', fast), 'exited', 'Provider exited with 3');
  mock('claude', `process.stdout.write('  \\n');`);
  await expectGenerationFailure(askWith('claude', 'hi', fast), 'exited', 'Provider returned no output');
  mock('claude', `process.stdout.write(new Uint8Array([0xff, 0xfe]));`);
  await expectGenerationFailure(askWith('claude', 'hi', fast), 'exited', 'Provider output is not UTF-8 text');
  mock('claude', `process.stdout.write('a\\0b');`);
  await expectGenerationFailure(askWith('claude', 'hi', fast), 'exited', 'Provider output is not text');
});

test('reports a missing executable as a pre-launch failure', async () => {
  await expectGenerationFailure(askWith('claude', 'hi', fast), 'not-started', 'Provider CLI not available');
});

test('keeps an ambiguous spawn exception ordinary and redacts its details', async () => {
  mockSpawn(() => { throw new Error('ENOENT in private spawn details'); });
  await expectOrdinaryFailure(askWith('claude', 'hi', fast), 'Provider CLI not available');
});

test('waits for exit confirmation after requesting a timeout kill', async () => {
  const exit = Promise.withResolvers<number>();
  const killed = Promise.withResolvers<string>();
  mockSubprocess(exit.promise, killed.resolve);
  const result = askWith('claude', 'hi', { ...fast, timeoutMs: 10 });
  let settled = false;
  const markSettled = () => { settled = true; };
  void result.then(markSettled, markSettled);
  expect(await killed.promise).toBe('SIGKILL');
  await Bun.sleep(0);
  expect(settled).toBe(false);
  exit.resolve(137);
  await expectGenerationFailure(result, 'exited', 'Provider timed out');
});

test('keeps a timeout ordinary when exit confirmation rejects', async () => {
  const exit = Promise.withResolvers<number>();
  mockSubprocess(exit.promise, () => exit.reject(new Error('private exit diagnostics')));
  await expectOrdinaryFailure(askWith('claude', 'hi', { ...fast, timeoutMs: 10 }), 'Could not confirm provider exit');
});

test('keeps a failed timeout kill ordinary while exit is unconfirmed', async () => {
  const exit = Promise.withResolvers<number>();
  mockSubprocess(exit.promise, () => { throw new Error('private signal diagnostics'); });
  await expectOrdinaryFailure(askWith('claude', 'hi', { ...fast, timeoutMs: 10 }), 'Provider timed out');
});

test('keeps stderr read failures ordinary and redacts their details', async () => {
  const exit = Promise.withResolvers<number>();
  const stderr = new ReadableStream<Uint8Array>({
    start(controller) { controller.error(new Error('private stderr contents')); },
  });
  mockSubprocess(exit.promise, () => exit.resolve(137), stderr);
  await expectOrdinaryFailure(askWith('claude', 'hi', fast), 'Could not read provider diagnostics');
});

test('a usage limit is reported as quota, so stepped work is handed back rather than failed', async () => {
  mock('claude', `await Bun.stdin.text();console.log('Claude AI usage limit reached|1765000000');process.exit(1);`);
  await expect(askWith('claude', 'review', fast)).rejects.toMatchObject({ kind: 'exited', quota: true, message: 'Provider usage limit reached' });
  mock('claude', `await Bun.stdin.text();console.error('boom');process.exit(3);`);
  await expect(askWith('claude', 'review', fast)).rejects.toMatchObject({ kind: 'exited', quota: false, message: 'Provider exited with 3' });
});
