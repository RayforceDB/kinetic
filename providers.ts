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

const real: Deps = {
  which: bin => Bun.which(bin),
  timeout: 10_000,
  spawn: async (cmd, { interactive, signal }) => {
    const child = Bun.spawn(cmd, {
      stdin: interactive ? 'inherit' : 'ignore',
      stdout: interactive ? 'inherit' : 'ignore',
      stderr: interactive ? 'inherit' : 'ignore',
      signal,
    });
    return child.exited;
  },
};

function lookup(name: Name) {
  if (!Object.hasOwn(commands, name)) throw Error('Unknown provider');
  return commands[name];
}

export function createProviders(deps: Deps) {
  return {
    async status(name: Name): Promise<Status> {
      const c = lookup(name);
      const path = deps.which(c.bin);
      if (!path) return 'missing';
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), deps.timeout);
      try {
        const code = await deps.spawn([path, ...c.status], { interactive: false, signal: abort.signal });
        if (abort.signal.aborted) return 'unknown';
        if (code === 0) return 'ready';
        if (code === 1) return 'signed-out';
        return 'unknown';
      } catch {
        return 'unknown';
      } finally {
        clearTimeout(timer);
      }
    },
    async login(name: Name): Promise<boolean> {
      const c = lookup(name);
      const path = deps.which(c.bin);
      if (!path) return false;
      try {
        // Interactive: the user completes the official flow in their own terminal/browser.
        const code = await deps.spawn([path, ...c.login], { interactive: true, signal: new AbortController().signal });
        return code === 0;
      } catch {
        return false;
      }
    },
  };
}

const defaults = createProviders(real);
export const status = defaults.status;
export const login = defaults.login;
