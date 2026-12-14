import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeTask } from './role-packet';
import { configure } from './role-slots';

const cli = join(import.meta.dir, 'role-process.ts');
const output = 'The mock review is complete.';
const task = makeTask(
  'a'.repeat(32), 'b'.repeat(40), 'review', 'Review the supplied text.', 'Sample text.',
);
const pending = { state: 'pending', result: null };
const finished = { state: 'finished', result: { id: task.id, digest: task.digest, output } };

function setSlots(path: string, slots: number) {
  const db = new Database(path);
  try {
    configure(db, 'claude', slots);
  } finally {
    db.close();
  }
}

async function withMockClaude(runTest: (fixture: ReturnType<typeof mockClaude>) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'kinetic-role-process-'));
  try {
    const fixture = mockClaude(dir);
    try {
      await runTest(fixture);
    } finally {
      fixture.release();
      await fixture.waitForChildren();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function mockClaude(dir: string) {
  const bin = join(dir, 'bin');
  const home = join(dir, 'home');
  const launches = join(dir, 'launches');
  const gate = join(dir, 'release');
  mkdirSync(bin);
  mkdirSync(home);
  writeFileSync(launches, '');

  writeFileSync(join(bin, 'claude'), `#!${process.execPath}
import { appendFileSync, existsSync } from 'node:fs';
appendFileSync(${JSON.stringify(launches)}, 'launch\\n');
await Bun.stdin.text();
const deadline = performance.now() + 15_000;
while (!existsSync(${JSON.stringify(gate)})) {
  if (performance.now() >= deadline) throw Error('Mock Claude timed out waiting for release');
  await Bun.sleep(10);
}
process.stdout.write(${JSON.stringify(output)});
`, { mode: 0o700 });

  const children: Promise<unknown>[] = [];
  function invoke(db: string, operation: 'run' | 'lookup') {
    const child = Bun.spawn([process.execPath, cli, db, operation, 'claude'], {
      cwd: dir,
      env: { PATH: bin, HOME: home, TMPDIR: dir },
      stdin: Buffer.from(JSON.stringify(task)),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const timeout = setTimeout(() => child.kill('SIGKILL'), 10_000);
    const result = Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]).then(([code, stdout, stderr]) => ({ code, stdout, stderr, signal: child.signalCode }))
      .finally(() => clearTimeout(timeout));
    children.push(result);
    return result;
  }

  const launchLog = () => readFileSync(launches, 'utf8');
  return {
    invoke,
    fail: () => writeFileSync(join(bin,"claude"), `#!${process.execPath}\nimport {appendFileSync} from "node:fs";appendFileSync(${JSON.stringify(launches)},"launch\\n");process.exit(3);`),
    launchLog,
    dbPath: (name: string) => join(dir, `${name}.db`),
    release: () => writeFileSync(gate, ''),
    waitForChildren: () => Promise.allSettled(children),
    async waitForLaunch() {
      const deadline = performance.now() + 4_000;
      while (!launchLog()) {
        if (performance.now() >= deadline) throw Error('Mock Claude was never launched');
        await Bun.sleep(10);
      }
    },
  };
}

function reply(result: Awaited<ReturnType<ReturnType<typeof mockClaude>['invoke']>>): unknown {
  if (result.code !== 0 || result.signal !== null) {
    throw Error(`Role process failed (exit ${result.code}, signal ${result.signal})\n${result.stderr}`);
  }
  return JSON.parse(result.stdout);
}

test('concurrent duplicate runs launch Claude once and a fresh process recovers the result', async () => {
  await withMockClaude(async ({ dbPath, invoke, launchLog, release, waitForLaunch }) => {
    const db = dbPath('node');
    // Spare capacity ensures a duplicate is recognized by its receipt.
    setSlots(db, 2);

    const runs = [invoke(db, 'run'), invoke(db, 'run')];
    expect(reply(await Promise.race(runs))).toStrictEqual(pending);
    await waitForLaunch();
    expect(launchLog()).toBe('launch\n');

    release();
    const replies = (await Promise.all(runs)).map(reply);
    expect(replies).toContainEqual(pending);
    expect(replies).toContainEqual(finished);
    expect(reply(await invoke(db, 'lookup'))).toStrictEqual(finished);
    expect(launchLog()).toBe('launch\n');
  });
}, 25_000);

test('a paused node refuses new work while its sibling runs the same task', async () => {
  await withMockClaude(async ({ dbPath, invoke, launchLog, release, waitForLaunch }) => {
    const paused = dbPath('paused');
    const sibling = dbPath('sibling');
    setSlots(paused, 1);
    setSlots(sibling, 1);
    setSlots(paused, 0);

    const running = invoke(sibling, 'run');
    await waitForLaunch();
    const refusal = await invoke(paused, 'run');
    expect(refusal.signal).toBeNull();
    expect(refusal.code).not.toBe(0);
    expect(launchLog()).toBe('launch\n');

    release();
    expect(reply(await running)).toStrictEqual(finished);
    expect(launchLog()).toBe('launch\n');
  });
}, 25_000);

test('confirmed failure survives CLI restart without relaunch', async () => withMockClaude(async f => {
  const path = f.dbPath('failed');
  setSlots(path,1);
  f.fail();
  const expected = {state:'failed',id:task.id,digest:task.digest,failure:'exited'};
  expect(reply(await f.invoke(path,'run'))).toEqual(expected);
  expect(reply(await f.invoke(path,'lookup'))).toEqual(expected);
  expect((await f.invoke(path,'run')).code).not.toBe(0);
  expect(f.launchLog()).toBe('launch\n');
}));
