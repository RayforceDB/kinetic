import { test, expect, beforeEach, afterEach } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ask, askWith, CLAUDE_ARGV, DEFAULT_LIMITS, ProviderError } from './local-model';

// Every test launches a mock `claude` placed first on PATH. The real provider
// is never executed, except `claude --help` in the last test when installed.

let bin = '';
let record = '';
let savedPath: string | undefined;
const fast = { ...DEFAULT_LIMITS, timeoutMs: 2000 };

function mock(name: string, body: string) {
  const file = join(bin, name);
  writeFileSync(file, `#!${process.execPath}\nconst RECORD=${JSON.stringify(record)};\n${body}\n`);
  chmodSync(file, 0o755);
}

beforeEach(() => {
  bin = mkdtempSync(join(tmpdir(), 'kinetic-mock-bin-'));
  record = join(bin, 'record.json');
  savedPath = process.env.PATH;
  // Only the mock directory: no real provider CLI is reachable.
  process.env.PATH = bin;
});

afterEach(() => {
  process.env.PATH = savedPath;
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
  await expect(ask('codex', 'hello')).rejects.toThrow('Refused: codex');
  await expect(askWith('codex', 'hello', fast)).rejects.toBeInstanceOf(ProviderError);
  await expect(askWith('gemini' as never, 'hello', fast)).rejects.toThrow('Unknown provider');
  expect(existsSync(record)).toBe(false);
});

test('rejects bad prompts before launching', async () => {
  mock('claude', `require('node:fs').writeFileSync(RECORD, 'launched'); console.log('x');`);
  for (const prompt of ['', '  \n', 'a\0b', 42 as never])
    await expect(askWith('claude', prompt, fast)).rejects.toThrow(/prompt/i);
  await expect(askWith('claude', 'é'.repeat(6), { ...fast, maxPromptBytes: 11 })).rejects.toThrow('Prompt too large');
  expect(existsSync(record)).toBe(false);
});

test('kills a provider that exceeds the timeout', async () => {
  mock('claude', `require('node:fs').writeFileSync(RECORD, String(process.pid)); await Bun.sleep(60_000);`);
  const started = Date.now();
  await expect(askWith('claude', 'hi', { ...fast, timeoutMs: 300 })).rejects.toThrow('Provider timed out');
  expect(Date.now() - started).toBeLessThan(5000);
  const pid = Number(readFileSync(record, 'utf8'));
  expect(() => process.kill(pid, 0)).toThrow();
});

test('kills a provider that ignores stdin and never finishes writing', async () => {
  mock('claude', `await Bun.sleep(60_000);`);
  await expect(askWith('claude', 'x'.repeat(4 << 20), { ...fast, timeoutMs: 300, maxPromptBytes: 8 << 20 }))
    .rejects.toThrow('Provider timed out');
});

test('kills a provider whose output exceeds the limit', async () => {
  mock('claude', `require('node:fs').writeFileSync(RECORD, String(process.pid));
    const chunk = 'y'.repeat(4096); for (;;) process.stdout.write(chunk);`);
  await expect(askWith('claude', 'hi', { ...fast, maxOutputBytes: 10_000 })).rejects.toThrow('Provider output too large');
  const pid = Number(readFileSync(record, 'utf8'));
  expect(() => process.kill(pid, 0)).toThrow();
});

test('accepts output exactly at the limit and drains excessive stderr without hanging', async () => {
  mock('claude', `process.stderr.write('w'.repeat(1 << 20)); process.stdout.write('z'.repeat(1000));`);
  expect(await askWith('claude', 'hi', { ...fast, maxOutputBytes: 1000, maxErrorBytes: 64 })).toBe('z'.repeat(1000));
});

test('reports failures, empty and non-text output', async () => {
  mock('claude', `process.stderr.write('not logged in\\x1b[0m'); process.exit(3);`);
  await expect(askWith('claude', 'hi', fast)).rejects.toThrow('Provider exited with 3');
  mock('claude', `process.stdout.write('  \\n');`);
  await expect(askWith('claude', 'hi', fast)).rejects.toThrow('no output');
  mock('claude', `process.stdout.write(new Uint8Array([0xff, 0xfe]));`);
  await expect(askWith('claude', 'hi', fast)).rejects.toThrow('not UTF-8');
  mock('claude', `process.stdout.write('a\\0b');`);
  await expect(askWith('claude', 'hi', fast)).rejects.toThrow('not text');
  rmSync(join(bin, 'claude'));
  await expect(askWith('claude', 'hi', fast)).rejects.toThrow('Provider CLI not available');
});

// Drift check against the installed CLI's documented flags. Runs only `--help`.
const real = savedPathLookup('claude');
test.skipIf(!real)('installed claude --help documents every flag used', () => {
  const home = mkdtempSync(join(tmpdir(), 'kinetic-help-'));
  let help: string;
  try {
    const p = Bun.spawnSync([real!, '--help'], { cwd: home, env: { PATH: dirname(real!), HOME: home, TERM: 'dumb' }, timeout: 20_000 });
    help = p.stdout.toString();
  } finally { rmSync(home, { recursive: true, force: true }); }
  for (const flag of CLAUDE_ARGV.filter(a => a.startsWith('-'))) expect(help).toContain(flag);
  expect(help).toContain('"" for');
});

function savedPathLookup(name: string) {
  for (const dir of (process.env.PATH ?? '').split(':')) {
    const file = join(dir || '.', name);
    if (dir && existsSync(file)) return file;
  }
  return undefined;
}
