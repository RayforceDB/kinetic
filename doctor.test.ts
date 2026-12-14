import {test, expect} from 'bun:test';
import {doctor, sqliteInMemory, type Probe} from './doctor';

const probe = (over: Partial<Probe> = {}): Probe => ({
  platform: 'linux', arch: 'x64', bun: '1.4.4', sqlite: () => true,
  which: name => `/secret/home/user/bin/${name}`, ...over,
});

test('reports presence only, never paths, and does not equate binaries with provider readiness', () => {
  const report = doctor([], probe());
  expect(report).toMatchObject({
    version: 1, os: 'linux', arch: 'x64', bun: '1.4.4', sqlite: 'available', local: 'ok',
    binaries: {openssl: 'present', git: 'present', claude: 'present', codex: 'present'},
    providers: {claude: 'not-checked', codex: 'not-checked'},
  });
  const text = JSON.stringify(report);
  expect(text).not.toContain('/');
  expect(text).not.toContain('secret');
  expect(text).not.toContain('user');
  expect(report.notes.join(' ')).toContain('not provider readiness');
});

test('absent binaries, failing lookups and missing SQLite are reported without throwing', () => {
  const report = doctor([], probe({
    platform: 'darwin', arch: 'arm64', sqlite: () => { throw Error('boom'); },
    which: name => { if (name === 'git') throw Error('x'); return name === 'claude' ? '/p/claude' : null; },
  }));
  expect(report).toMatchObject({
    os: 'macos', arch: 'arm64', sqlite: 'unavailable', local: 'attention',
    binaries: {openssl: 'absent', git: 'absent', claude: 'present', codex: 'absent'},
    providers: {claude: 'not-checked', codex: 'not-checked'},
  });
});

test('native Windows points to WSL; unknown platforms and odd strings are sanitized', () => {
  const win = doctor([], probe({platform: 'win32'}));
  expect(win).toMatchObject({os: 'windows', local: 'attention'});
  expect(win.notes.join(' ')).toContain('WSL');
  const other = doctor([], probe({platform: 'freebsd', arch: '/home/me', bun: 'x'.repeat(40)}));
  expect(other).toMatchObject({os: 'other', arch: 'unrecognized', bun: 'unrecognized', local: 'attention'});
});

test('refuses arguments', () => {
  expect(() => doctor(['--verbose'], probe())).toThrow('no arguments');
});

test('live run uses the real process and an in-memory SQLite database', () => {
  expect(sqliteInMemory()).toBe(true);
  const report = doctor();
  expect(report.bun).toBe(Bun.version);
  expect(report.sqlite).toBe('available');
  expect(JSON.stringify(report)).not.toContain('/');
});
