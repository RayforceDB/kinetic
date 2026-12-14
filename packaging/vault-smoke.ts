import { Database } from 'bun:sqlite';
import { setup, type UI } from '../src/node/setup-node';

async function smoke() {
  using db = new Database(':memory:');
  let entry: { service: string; name: string } | undefined;
  let written = false;
  let posts = 0;
  const unexpectedProviderCall = async (): Promise<never> => {
    throw new Error('Unexpected provider call');
  };
  const ui: UI = {
    say: () => {},
    open: () => {},
    wait: async () => {},
    status: unexpectedProviderCall,
    login: unexpectedProviderCall,
    post: async (path) => {
      posts++;
      if (posts === 1 && path === '/pair/request') return { code: 'TEST-ONLY' };
      if (posts === 2 && path === '/pair/status') return { state: 'approved' };
      throw new Error('Unexpected pairing request');
    },
    vault: {
      get: (options) => Bun.secrets.get(options),
      set: async ({ service, name, value }) => {
        if (entry) throw new Error('Unexpected second vault write');
        entry = { service, name };
        await Bun.secrets.set({ ...entry, value });
        written = true;
      },
    },
  };

  let paired = false;
  let deleted = false;
  try {
    await setup(db, 'pair', ui);
    await setup(db, 'pair', ui);
    const device = db.query<{ approved: number }, []>('SELECT approved FROM device').get();
    if (posts !== 2 || device?.approved !== 1) throw new Error('Device pairing was not recorded');
    paired = true;
  } catch {
    console.error('Standalone vault smoke test failed during pairing. Check vault availability and access.');
  } finally {
    if (entry) {
      try {
        const removed = await Bun.secrets.delete(entry);
        deleted = (!written || removed) && await Bun.secrets.get(entry) === null;
      } catch {
        // Only report the cleanup status, without native errors or vault contents.
      }
      if (!deleted) console.error('Standalone vault smoke test could not verify fixture key removal.');
    }
  }
  if (!paired || !deleted) return false;
  console.log('Standalone vault smoke test passed.');
  return true;
}

const mode = process.env.KINETIC_VAULT_SMOKE;
const isolated = (process.platform === 'linux' && mode === 'private-linux-bus' &&
  process.env.DBUS_SESSION_BUS_ADDRESS === `unix:path=${process.cwd()}/bus`) ||
  (process.platform === 'darwin' && mode === 'disposable-macos-vm');
if (!Bun.isStandaloneExecutable || !isolated) {
  console.error('Run the standalone vault smoke test using vault-smoke.sh.');
  process.exit(1);
}

const deadline = setTimeout(() => {
  console.error('Standalone vault smoke test timed out.');
  process.exit(1);
}, 30_000);
try {
  if (!await smoke()) process.exitCode = 1;
} catch {
  console.error('Standalone vault smoke test could not run.');
  process.exitCode = 1;
} finally {
  clearTimeout(deadline);
}
