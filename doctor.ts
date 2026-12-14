import {Database} from 'bun:sqlite';

// Local, non-invasive preflight. It reads only process facts and the PATH lookup
// result of Bun.which; it never runs a subprocess, opens the network, signs in,
// or inspects credentials. Paths are reduced to a boolean before reporting.
export const tools = ['openssl', 'git', 'claude', 'codex'] as const;
export type Tool = typeof tools[number];

export type Probe = {
  platform: string;
  arch: string;
  bun: string;
  sqlite: () => boolean;
  which: (name: string) => string | null;
};

export function sqliteInMemory() {
  try {
    const db = new Database(':memory:');
    try { return (db.query('select 1 as ok').get() as {ok: number} | null)?.ok === 1; }
    finally { db.close(); }
  } catch { return false; }
}

const live: Probe = {
  platform: process.platform,
  arch: process.arch,
  bun: Bun.version,
  sqlite: sqliteInMemory,
  which: name => Bun.which(name),
};

const safe = (value: string) => /^[A-Za-z0-9._+-]{1,32}$/.test(value) ? value : 'unrecognized';

export function doctor(args: string[] = [], probe: Probe = live) {
  if (args.length) throw Error('doctor takes no arguments');
  const os = probe.platform === 'darwin' ? 'macos' : probe.platform === 'linux' ? 'linux'
    : probe.platform === 'win32' ? 'windows' : 'other';
  const present = Object.fromEntries(tools.map(name => {
    let found = false;
    try { found = !!probe.which(name); } catch {}
    return [name, found ? 'present' : 'absent'];
  })) as Record<Tool, 'present' | 'absent'>;
  const sqlite = (() => { try { return probe.sqlite(); } catch { return false; } })();
  const supported = os === 'macos' || os === 'linux';
  const ready = supported && sqlite && present.openssl === 'present';
  return {
    version: 1,
    os,
    arch: safe(probe.arch),
    bun: safe(probe.bun),
    sqlite: sqlite ? 'available' : 'unavailable',
    binaries: present,
    providers: {claude: 'not-checked', codex: 'not-checked'},
    local: ready ? 'ok' : 'attention',
    notes: [
      ...(os === 'windows' ? ['Native Windows is unsupported; run inside WSL.'] : []),
      ...(!supported && os !== 'windows' ? ['Only macOS and Linux are supported.'] : []),
      'Binary presence is not provider readiness; sign-in, credentials and network were not checked.',
    ],
  };
}

if (import.meta.main) console.log(JSON.stringify(doctor(Bun.argv.slice(2)), null, 2));
