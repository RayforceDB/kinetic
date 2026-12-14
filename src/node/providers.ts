// Provider login state via the official CLIs only. Credential files are never read,
// and CLI output is discarded so no account data reaches our logs.
export type Name = 'claude' | 'codex';
export type Status = 'missing' | 'signed-out' | 'ready' | 'unknown';

type Spawn = (cmd: string[], opts: { interactive: boolean; signal: AbortSignal }) => Promise<number | null>;
export type Deps = { which: (bin: string) => string | null; spawn: Spawn; timeout: number };

const commands: Record<Name, { bin: string; status: string[]; login: string[] }> = {
  claude: { bin: 'claude', status: ['auth', 'status'], login: ['auth', 'login'] },
  codex: { bin: 'codex', status: ['login', 'status'], login: ['login'] },
};

// Runs a provider CLI. On abort the child gets SIGTERM, then SIGKILL after `grace` ms if it is
// still running. The promise settles only once the child has exited, so a caller never leaves
// one behind (an interactive login could otherwise keep using the terminal after we restore it).
export function processSpawn(grace = 2000): Spawn {
  return async (cmd, { interactive, signal }) => {
    if (signal.aborted) return null;
    const io = interactive ? 'inherit' : 'ignore';
    const child = Bun.spawn(cmd, { stdin: io, stdout: io, stderr: io });
    let force: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      child.kill('SIGTERM');
      force = setTimeout(() => child.kill('SIGKILL'), grace);
    };
    signal.addEventListener('abort', stop, { once: true });
    try {
      return await child.exited;
    } finally {
      signal.removeEventListener('abort', stop);
      clearTimeout(force);
    }
  };
}

const real: Deps = { which: bin => Bun.which(bin), timeout: 10_000, spawn: processSpawn() };

function lookup(name: Name) {
  if (!Object.hasOwn(commands, name)) throw Error('Unknown provider');
  return commands[name];
}

export function createProviders(deps: Deps) {
  return {
    // `cancel` lets a caller that is shutting down stop the CLI early. The result is then 'unknown'.
    async status(name: Name, cancel?: AbortSignal): Promise<Status> {
      const c = lookup(name);
      const path = deps.which(c.bin);
      if (!path) return 'missing';
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), deps.timeout);
      const signal = cancel ? AbortSignal.any([abort.signal, cancel]) : abort.signal;
      try {
        const code = await deps.spawn([path, ...c.status], { interactive: false, signal });
        if (signal.aborted) return 'unknown';
        if (code === 0) return 'ready';
        if (code === 1) return 'signed-out';
        return 'unknown';
      } catch {
        return 'unknown';
      } finally {
        clearTimeout(timer);
      }
    },
    async login(name: Name, cancel?: AbortSignal): Promise<boolean> {
      const c = lookup(name);
      const path = deps.which(c.bin);
      if (!path || cancel?.aborted) return false;
      try {
        // Interactive: the user completes the official flow in their own terminal/browser.
        const signal = cancel ?? new AbortController().signal;
        const code = await deps.spawn([path, ...c.login], { interactive: true, signal });
        return code === 0 && !signal.aborted;
      } catch {
        return false;
      }
    },
  };
}

// Remembers a definite answer for `ttl` ms, so a 3 s poll does not spawn the CLI every time.
// 'unknown' (timeout, cancel, crash) is never remembered.
export function cachedStatus(check: (name: Name, cancel?: AbortSignal) => Promise<Status | string>, ttl = 60_000, now = Date.now) {
  const seen = new Map<Name, { at: number; value: Status | string }>();
  return async (name: Name, cancel?: AbortSignal) => {
    const hit = seen.get(name);
    if (hit && now() - hit.at < ttl) return hit.value;
    const value = await check(name, cancel);
    if (value === 'unknown') seen.delete(name);
    else seen.set(name, { at: now(), value });
    return value;
  };
}

const defaults = createProviders(real);
export const status = defaults.status;
export const login = defaults.login;
