import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Local, text-only provider adapter. The prompt goes in on stdin and the
// answer comes back as text on stdout. The child runs in a fresh, empty temp
// directory with a minimal environment and with every tool, MCP server,
// project/user setting, hook, plugin and session file switched off. Providers
// whose CLI cannot be made tool-free are refused before anything is launched.

export type Provider = 'claude' | 'codex';

export type Limits = {
  timeoutMs: number;
  maxPromptBytes: number;
  maxOutputBytes: number;
  maxErrorBytes: number;
};

export const DEFAULT_LIMITS: Limits = Object.freeze({
  timeoutMs: 300_000,
  maxPromptBytes: 1 << 20,
  maxOutputBytes: 1 << 20,
  maxErrorBytes: 16 << 10,
});

// Fixed argv. The prompt is never placed on the command line.
// Flags as documented by `claude --help` (Claude Code 2.1.x):
//   -p / --input-format text / --output-format text : one non-interactive text turn
//   --tools ""                     : no built-in tools at all (no Bash, Read, Edit, WebFetch, ...)
//   --strict-mcp-config + empty --mcp-config : no MCP servers from any config
//   --restricted                   : ignore user, project and local settings files
//   --safe-mode                    : no CLAUDE.md, skills, plugins, hooks, agents, custom commands
//   --disable-slash-commands       : no skills/commands
//   --no-session-persistence       : nothing saved, nothing resumable
//   --permission-mode dontAsk + --permission-prompts none : anything that would prompt is denied
//   --no-chrome                    : no browser integration
export const CLAUDE_ARGV: readonly string[] = Object.freeze([
  'claude',
  '-p',
  '--input-format', 'text',
  '--output-format', 'text',
  '--tools', '',
  '--strict-mcp-config',
  '--mcp-config', '{"mcpServers":{}}',
  '--restricted',
  '--safe-mode',
  '--disable-slash-commands',
  '--no-session-persistence',
  '--permission-mode', 'dontAsk',
  '--permission-prompts', 'none',
  '--no-chrome',
]);

// `codex exec --help` offers a read-only sandbox and approval policy, but no
// documented switch that removes the shell / apply_patch tools from the model.
// A read-only sandbox still lets the model run commands and read the disk, so
// Codex cannot be made tool-free here and is refused.
export const REFUSED: Readonly<Record<string, string>> = Object.freeze({
  codex: 'Refused: codex CLI has no documented way to disable its shell and file tools',
});

// Only what the CLI needs to find itself and its own stored credentials.
const PASSED_ENV = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL',
  'ANTHROPIC_API_KEY', 'CLAUDE_CONFIG_DIR',
  'HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy', 'NODE_EXTRA_CA_CERTS',
];
const FIXED_ENV: Record<string, string> = {
  TERM: 'dumb',
  NO_COLOR: '1',
  CI: '1',
  DISABLE_AUTOUPDATER: '1',
  DISABLE_TELEMETRY: '1',
  DISABLE_ERROR_REPORTING: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
};

export class ProviderError extends Error {}

export function ask(provider: 'claude' | 'codex', prompt: string): Promise<string> {
  return askWith(provider, prompt, DEFAULT_LIMITS);
}

export async function askWith(provider: Provider, prompt: string, limits: Limits): Promise<string> {
  if (Object.hasOwn(REFUSED, provider)) throw new ProviderError(REFUSED[provider]);
  if (provider !== 'claude') throw new ProviderError('Unknown provider');
  if (typeof prompt !== 'string' || prompt.trim() === '') throw new ProviderError('Expected a non-empty text prompt');
  if (prompt.includes('\0')) throw new ProviderError('Prompt must be text');
  const input = new TextEncoder().encode(prompt);
  if (input.length > limits.maxPromptBytes) throw new ProviderError('Prompt too large');

  const env: Record<string, string> = {};
  for (const key of PASSED_ENV) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'kinetic-model-')));
  env.TMPDIR = cwd;
  Object.assign(env, FIXED_ENV);

  let child: Bun.Subprocess<'pipe', 'pipe', 'pipe'> | undefined;
  let failure: ProviderError | undefined;
  const fail = (message: string) => {
    failure ??= new ProviderError(message);
    child?.kill('SIGKILL');
  };
  const timer = setTimeout(() => fail('Provider timed out'), limits.timeoutMs);
  try {
    try {
      child = Bun.spawn([...CLAUDE_ARGV], {
        cwd, env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
      });
    } catch {
      throw new ProviderError('Provider CLI not available');
    }
    const proc = child;
    const writing = (async () => {
      try { proc.stdin.write(input); await proc.stdin.end(); }
      catch { /* child exited early; its exit status decides */ }
    })();
    const [out] = await Promise.all([
      collect(proc.stdout, limits.maxOutputBytes, () => fail('Provider output too large')),
      collect(proc.stderr, limits.maxErrorBytes, () => {}),
      writing,
    ]);
    const code = await proc.exited;
    if (failure) throw failure;
    if (code !== 0) {
      throw new ProviderError(`Provider exited with ${code}`);
    }
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(out); }
    catch { throw new ProviderError('Provider output is not UTF-8 text'); }
    if (text.includes('\0')) throw new ProviderError('Provider output is not text');
    if (text.trim() === '') throw new ProviderError('Provider returned no output');
    return text;
  } finally {
    clearTimeout(timer);
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await child.exited.catch(() => {});
    }
    rmSync(cwd, { recursive: true, force: true });
  }
}

// Keep at most `max` bytes of a stream. On overflow call `over` once and keep
// draining (discarding) so the child never blocks on a full pipe.
async function collect(stream: ReadableStream<Uint8Array>, max: number, over: () => void) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  let overflowed = false;
  for await (const value of stream) {
    if (overflowed) continue;
    if (size + value.length > max) {
      chunks.push(value.subarray(0, max - size));
      overflowed = true;
      over();
      continue;
    }
    chunks.push(value);
    size += value.length;
  }
  return Buffer.concat(chunks);
}
