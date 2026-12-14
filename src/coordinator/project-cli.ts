import {Database} from 'bun:sqlite';
import {devicePin} from './device-channel';
import {publicPacket} from './project-source';
import {enqueuePublic, verifyProject} from './standalone-pilot';

// Operator CLI for public RayforceDB project packets. It wraps the existing core functions only:
//   inspect  publicPacket                 no ledger, no dispatch
//   enqueue  enqueuePublic                one attempt, operator-supplied digest, approved device pin
//   verify   publicPacket + verifyProject read-only ledger, no launch
// Nothing here retries. Device public keys are never accepted as arguments; a device pin
// (sha256 of the approved key bytes) is resolved against device_pair_keys.

type Selection = Parameters<typeof publicPacket>[0];
type IO = {out: (line: string) => void; err: (line: string) => void};

const SELECTION_FLAGS = ['repo', 'pr', 'base', 'head', 'role', 'round'] as const;
const HEX64 = /^[a-f0-9]{64}$/;

export const exitCodes = {
  inspected: 0, queued: 0, existing: 0, verified: 0,
  error: 1, unapproved: 2, ambiguous: 2, conflict: 3, invalid: 4, missing: 5,
  pending: 6, refused: 7, failed: 8, changed: 9, proposal: 10,
} as const;
type State = keyof typeof exitCodes;

export const USAGE = `Usage:
  bun src/coordinator/project-cli.ts inspect SELECTION
  bun src/coordinator/project-cli.ts devices --db=PATH
  bun src/coordinator/project-cli.ts enqueue --db=PATH --pin=DEVICE_PIN --digest=DIGEST SELECTION
  bun src/coordinator/project-cli.ts verify  --db=PATH --pin=DEVICE_PIN --digest=DIGEST SELECTION
  bun src/coordinator/project-cli.ts help

SELECTION is all of:
  --repo=RayforceDB/NAME --pr=N --base=SHA40 --head=SHA40 --role=review|code|test --round=N

DEVICE_PIN is the 64-hex sha256 pin of an approved device key (shown as nodePin
by devices). Public keys are never passed here.`;

export const HELP = `${USAGE}

Flow (each step runs once; nothing is retried automatically):
  1. inspect  Fetch the public PR and patch, print id and digest. No ledger, no dispatch.
  2. enqueue  Re-fetch, require the digest you supply, resolve the pin to exactly one
              approved key, and queue the packet for that device in one transaction.
  3. verify   Re-fetch, require the same digest, then read the ledger read-only and
              check the stored receipt against the pin. Never launches or re-queues.

Unresolved grants (state "pending", exit 6):
  The device was granted the task but no terminal report is stored. The same device's
  later polls are offered a lookup so it can deliver a result it saved before an
  interruption. If the grant was lost before the device saved a claim, that lookup ends
  the task as refused with reason lost-grant (see Refusals). The row stays pending while
  the device does not poll again, or if it runs older software. This CLI does not time
  out, re-grant or re-queue. To dispatch again on purpose, inspect and enqueue a new
  --round (a new task id) after you have decided the old grant is abandoned.

Refusals (state "refused", exit 7):
  A refusal is terminal for that task id. Nothing ran and nothing is retried. The output
  carries "reason":
    lost-grant  The run grant never reached the device's admission step (for example the
                poll reply was lost or the device restarted). Its next poll got a lookup
                with no local claim, so it fenced the task id to stop a late copy of the
                grant from starting. This is not an opt-in or capacity decision.
    declined    The device received the run grant and declined it at admission: the role
                was off, the agent was paused, or no slot was free. Public project roles
                are off until the device operator selects the role row (Review, Code or
                Test) on the device dashboard and presses O.
    unreported  The device gave no reason (older device software). Either case above is
                possible; the ledger cannot tell them apart.
  To dispatch again in any case, inspect and enqueue a new --round (a new task id).

States and exit codes:
  0  inspected, queued, existing, verified
  1  error       Usage, ledger or GitHub read failed. Nothing was retried.
  2  unapproved  No approved key has this pin. ambiguous: more than one does.
  3  conflict    The task id is bound to another device or another packet.
  4  invalid     The stored receipt or terminal record failed verification.
  5  missing     No assignment for this task id.
  6  queued, pending (verify)   Waiting for a terminal report.
  7  refused     The device refused; read reason (see Refusals above).
  8  failed      The device reported a terminal failure; read kind.
  9  changed     The fresh selection no longer has the digest you supplied.
  10 proposal    code/test output bound to this task. It is unreviewed text; review it.`;

const REFUSAL_HINTS: Record<string, string> = {
  'lost-grant': 'Refused: the run grant was lost before it reached the device, which fenced this task id so a late copy cannot start. Not an opt-in or capacity decision. Nothing ran. To dispatch again, inspect and enqueue a new --round.',
  declined: 'Refused: the device declined at admission (role off, agent paused or no free slot). If the role should run there, its operator selects the role row and presses O; then inspect and enqueue a new --round.',
  unreported: 'Refused: the device gave no reason. It either declined at admission (role off, agent paused or no free slot) or its run grant was lost before admission. Nothing ran. To dispatch again, inspect and enqueue a new --round.',
};

const HINTS: Partial<Record<State, string>> = {
  pending: 'Unresolved grant: waiting for the same device to report. No retry was made. See `bun src/coordinator/project-cli.ts help`.',
  queued: 'Queued, not yet granted. The approved device receives it on its next poll.',
  unapproved: 'No approved device key has this pin. Approve the device in pairing first; keys are never taken on the command line.',
  ambiguous: 'More than one approved key maps to this pin. Nothing was queued.',
  changed: 'The public PR or patch no longer matches your digest. Run inspect again and review before deciding.',
  conflict: 'This task id is already bound to a different device or packet. Nothing was changed.',
};

function parse(args: string[]) {
  const flags = new Map<string, string>();
  for (const arg of args) {
    const m = /^--([a-z]+)=(.*)$/s.exec(arg);
    // Never echo unrecognised values: a pasted key must not land in logs.
    if (!m || flags.has(m[1])) throw Error(m ? `Duplicate --${m[1]}` : "Unexpected positional argument");
    flags.set(m[1], m[2]);
  }
  return flags;
}

function selection(flags: Map<string, string>): Selection {
  const int = (name: string) => {
    const v = flags.get(name)!;
    if (!/^[1-9][0-9]{0,15}$/.test(v) || !Number.isSafeInteger(Number(v))) throw Error(`--${name} must be a positive integer`);
    return Number(v);
  };
  const role = flags.get('role');
  if (role !== 'review' && role !== 'code' && role !== 'test') throw Error('--role must be review, code or test');
  return {repo: flags.get('repo')!, number: int('pr'), base: flags.get('base')!, head: flags.get('head')!, role, round: int('round')};
}

function only(flags: Map<string, string>, names: readonly string[]) {
  for (const name of flags.keys()) if (!names.includes(name)) throw Error(`Unexpected argument: --${name}`);
  for (const name of names) if (!flags.get(name)) throw Error(`Missing --${name}`);
}

function checkPin(pin: string) {
  if (HEX64.test(pin)) return pin;
  // A base64 Ed25519 key is the most likely mistake. Do not echo it back.
  throw Error('--pin must be the 64-hex device pin, not a public key');
}

/** Approved keys whose pin matches. Read inside the caller's connection; never from argv. */
export function approvedKeys(db: Database, pin: string): string[] {
  const rows = db.query<{public_key: string}, []>('SELECT public_key FROM device_pair_keys').all();
  return rows.map(r => r.public_key).filter(key => devicePin(key) === pin);
}

function describe(task: {id: string; digest: string; role: string; source: string}, patchHash: string, s: Selection) {
  return {
    state: 'inspected' as const, id: task.id, digest: task.digest, patchHash,
    repo: s.repo, pr: s.number, base: s.base, head: s.head, role: task.role, round: s.round,
    files: task.source.match(/^diff --git /gm)?.length ?? 0, bytes: Buffer.byteLength(task.source),
  };
}

export async function main(args: string[], io: IO = {out: l => console.log(l), err: l => console.error(l)}): Promise<number> {
  const [command, ...rest] = args;
  if (command === 'help' || command === '--help' || command === '-h') {
    if (rest.length) { io.err(USAGE); return 1; }
    io.out(HELP); return 0;
  }
  if (command === "devices") {
    try {
      const flags = parse(rest); only(flags, ["db"]);
      using db = new Database(flags.get("db")!, {readonly:true});
      const pins = db.query<{public_key:string},[]>("SELECT public_key FROM device_pair_keys").all().map(row=>devicePin(row.public_key)).sort();
      io.out(JSON.stringify({devices:pins.map(nodePin=>({nodePin}))})); return 0;
    } catch { io.err("Cannot list approved devices. Use devices --db=PATH."); return 1; }
  }
  if (command !== 'inspect' && command !== 'enqueue' && command !== 'verify') { io.err(USAGE); return 1; }

  let flags: Map<string, string>, pick: Selection, pin = '', digest = '', path = '';
  try {
    flags = parse(rest);
    only(flags, command === 'inspect' ? SELECTION_FLAGS : [...SELECTION_FLAGS, 'db', 'pin', 'digest']);
    pick = selection(flags);
    if (command !== 'inspect') {
      pin = checkPin(flags.get('pin')!);
      digest = flags.get('digest')!;
      if (!HEX64.test(digest)) throw Error('--digest must be 64 lowercase hex characters from inspect');
      path = flags.get('db')!;
    }
  } catch (e) {
    io.err(`${(e as Error).message}\n\n${USAGE}`);
    return 1;
  }

  const emit = (result: {state: State} & Record<string, unknown>) => {
    io.out(JSON.stringify(result));
    const hint = result.state === 'refused' ? REFUSAL_HINTS[String(result.reason)] ?? REFUSAL_HINTS.unreported : HINTS[result.state];
    if (hint) io.err(hint);
    if (result.state === 'queued' && command === 'verify') return exitCodes.pending;
    return exitCodes[result.state];
  };
  const fail = (e: unknown) => {
    io.out(JSON.stringify({state: 'error'}));
    io.err(`${(e as Error)?.message ?? 'Failed'}. Nothing was retried.`);
    return exitCodes.error;
  };

  if (command === 'inspect') {
    try {
      const {task, patchHash} = await publicPacket(pick);
      return emit(describe(task, patchHash, pick));
    } catch (e) { return fail(e); }
  }

  if (command === 'enqueue') {
    let db: Database;
    try {
      db = new Database(path, {readwrite: true, create: false});
      db.run('PRAGMA busy_timeout = 2000');
    } catch (e) { return fail(e); }
    try {
      const keys = approvedKeys(db, pin);
      if (keys.length === 0) return emit({state: 'unapproved', pin});
      if (keys.length > 1) return emit({state: 'ambiguous', pin});
      // enqueuePublic re-fetches the selection, requires the digest and rechecks approval
      // inside its write transaction. It is called exactly once.
      try {
        return emit(await enqueuePublic(db, keys[0], pick, digest));
      } catch (e) {
        if ((e as Error)?.message === 'Project packet changed') return emit({state: 'changed', digest});
        throw e;
      }
    } catch (e) { return fail(e); } finally { db.close(); }
  }

  // verify: fresh selection first, then a read-only ledger snapshot.
  let task: Awaited<ReturnType<typeof publicPacket>>['task'];
  try {
    task = (await publicPacket(pick)).task;
  } catch (e) { return fail(e); }
  if (task.digest !== digest) return emit({state: 'changed', id: task.id, digest, fresh: task.digest});
  try {
    using db = new Database(path, {readonly: true});
    db.run('PRAGMA busy_timeout = 2000');
    return emit(verifyProject(db, task, digest, pin));
  } catch (e) { return fail(e); }
}

export {parse,only,selection,checkPin,SELECTION_FLAGS};
if (import.meta.main) process.exitCode = await main(Bun.argv.slice(2));
