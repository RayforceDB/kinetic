// Rehearses release notes from fragments (packaging/relnotes.ts) in throwaway repositories built from
// this checkout's CHANGELOG.md history, and extracts the notes with release.yml's own awk command.
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { check, prepare, preview, RelnotesError } from './relnotes';

const root = join(import.meta.dir, '..');
const real = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
const preamble = real.slice(0, real.search(/^## /m));
// 1.11.26 and older, byte for byte as this checkout has them.
const historyStart = real.search(/^## 1\.11\.26$/m);
if (historyStart < 0) throw new Error('Missing fixture history starting at ## 1.11.26');
const history = real.slice(historyStart);
const readme = readFileSync(join(root, 'changes/README.md'), 'utf8');
const workflow = readFileSync(join(root, '.github/workflows/release.yml'), 'utf8');
const extraction = /notes=\$\((awk .+CHANGELOG\.md.*)\)$/m.exec(workflow)![1]!;

const legacy = {
  319: `- **A late or renewed yes from GitHub counts and alerts as one in time
  (#319).** A maintainer whose board opened before GitHub answered had every
  earlier message counted as unread. See HUB.md.`,
  309: `- **A silent correction no longer closes work reported partial (#309).** A
  writer whose report said \`SCOPE: partial\` was published as "Fixes #N". The
  merge guard of #310 agrees, and so does the board of #321.`,
  285: `- **Pull requests an earlier version left open are repaired at start (#285).**
  Each start records the outcome from the webhook on record.`,
};
const fragments: Record<string, string> = {
  '319-push.md': '- **Web Push also counts a late yes once (#319).** The second part of the fix.\n',
  '321.md': '- **The board shows who answered (#321).** Before, the answer had no name.\n',
  '332.md': '- **A release keeps a draft note (#332).** It no longer lands in released text.\n',
};

const scratch = mkdtempSync(join(tmpdir(), 'relnotes-test-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function run(cwd: string, cmd: string[], env: Record<string, string> = {}): { code: number; out: string } {
  const r = Bun.spawnSync(cmd, { cwd, env: { ...process.env, ...env }, stdout: 'pipe', stderr: 'pipe' });
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
}
function git(cwd: string, ...args: string[]): string {
  const r = run(cwd, ['git', ...args]);
  if (r.code !== 0) throw new Error(`git ${args.join(' ')}: ${r.out}`);
  return r.out;
}
function write(dir: string, path: string, text: string) {
  mkdirSync(join(dir, path, '..'), { recursive: true });
  writeFileSync(join(dir, path), text);
}
function read(dir: string, path: string): string {
  return readFileSync(join(dir, path), 'utf8');
}
function commit(dir: string, message: string, files: Record<string, string> = {}) {
  for (const [path, text] of Object.entries(files)) write(dir, path, text);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '--allow-empty', '-m', message);
}
function bump(dir: string, version: string) {
  commit(dir, `Bump to ${version}`, { 'package.json': `${JSON.stringify({ name: 'kinetic', version }, null, 2)}\n` });
}
/** What release.yml's Publish step gives as notes, `$(...)` dropping trailing newlines. */
function extract(dir: string, version: string): string {
  const r = run(dir, ['sh', '-c', extraction], { GITHUB_REF_NAME: `v${version}` });
  expect(r.code).toBe(0);
  return r.out.replace(/\n+$/, '');
}
function count(text: string, part: string): number {
  return text.split(part).length - 1;
}
function state(dir: string): string {
  return git(dir, 'rev-parse', 'HEAD') + git(dir, 'status', '--porcelain', '--untracked-files=all') + read(dir, 'CHANGELOG.md');
}

let repos = 0;
/** A repository tagged v1.11.26 with this checkout's history, then main with inline notes under `## Unreleased`. */
function repo(notes: string[] = [legacy[319], legacy[309], legacy[285]]): string {
  const dir = join(scratch, `repo-${++repos}`);
  mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Relnotes test');
  git(dir, 'config', 'user.email', 'relnotes@example.invalid');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'config', 'tag.gpgsign', 'false');
  bump(dir, '1.11.26');
  commit(dir, 'Release 1.11.26', { 'CHANGELOG.md': preamble + history, 'changes/README.md': readme });
  git(dir, 'tag', 'v1.11.26');
  commit(dir, 'Inline notes', { 'CHANGELOG.md': `${preamble}## Unreleased\n\n${notes.join('\n')}\n\n${history}` });
  return dir;
}
function releaseBranch(dir: string, version: string, keep: number[] = []) {
  git(dir, 'checkout', '-q', '-b', `release-${version}`, 'main');
  bump(dir, version);
  const p = preview(dir, { keep });
  expect(p.problems).toEqual([]);
  prepare(dir, { digest: p.digest, keep });
  git(dir, 'commit', '-q', '-m', `Release notes for ${version}`);
}
function shipped(dir: string, version: string) {
  git(dir, 'checkout', '-q', 'main');
  git(dir, 'merge', '-q', '--no-ff', '--no-edit', `release-${version}`);
  git(dir, 'tag', `v${version}`);
}

describe('the problem: inline Unreleased notes', () => {
  test('three independent notes under ## Unreleased conflict pairwise; fragments do not', () => {
    const dir = repo();
    const issues = [319, 321, 332];
    for (const n of issues) {
      git(dir, 'checkout', '-q', '-b', `inline-${n}`, 'main');
      const text = read(dir, 'CHANGELOG.md').replace('## Unreleased\n\n', `## Unreleased\n\n- **Note (#${n}).**\n`);
      commit(dir, `Inline ${n}`, { 'CHANGELOG.md': text });
      git(dir, 'checkout', '-q', '-b', `fragment-${n}`, 'main');
      commit(dir, `Fragment ${n}`, { [`changes/${n}.md`]: `- **Note (#${n}).**\n` });
      expect(git(dir, 'diff', '--name-only', 'main', `fragment-${n}`).trim()).toBe(`changes/${n}.md`);
    }
    for (const [a, b] of [[319, 321], [319, 332], [321, 332]]) {
      git(dir, 'checkout', '-q', '-B', 'try', `inline-${a}`);
      expect(run(dir, ['git', 'merge', '--no-edit', `inline-${b}`]).code).not.toBe(0);
      git(dir, 'merge', '--abort');
      git(dir, 'checkout', '-q', '-B', 'try', `fragment-${a}`);
      expect(run(dir, ['git', 'merge', '--no-edit', `fragment-${b}`]).code).toBe(0);
      expect(git(dir, 'diff', '--name-only', 'main', 'HEAD')).not.toContain('CHANGELOG.md');
    }
  });
});

describe('preview', () => {
  test('changes nothing, lists every file with its sha256 in issue then suffix order, and reports problems', () => {
    const dir = repo();
    commit(dir, 'Fragments', {
      'changes/319-push.md': '- **Second part (#319).**\n',
      'changes/1000.md': '- **Big (#1000).**\n',
      'changes/319.md': '- **First part (#319).**\n',
      'changes/3.md': '- **Small (#3).**\n',
      'changes/321.md': '- **Board (#321).** Unrelated to #285.\n',
      'changes/0319.md': '- x\n',
      'changes/notes.md': '- y\n',
      'changes/40.txt': '- z\n',
      'changes/41.md': '\n  \n',
      'changes/42.md': '- **Has a section (#42).**\n## Details\n',
      'changes/43.md': '# Title\n- **Top heading (#43).**\n',
      'changes/44.md': '- **Board  (#321).** Unrelated to\n  #285.\n',
      'changes/45.md': `${legacy[285]}\n`,
    });
    const before = state(dir);
    const p = preview(dir, { version: '1.11.26' });
    expect(state(dir)).toBe(before);
    expect(p.fragments.map((f) => f.path)).toEqual(
      ['3', '41', '42', '43', '44', '45', '319', '319-push', '321', '1000'].map((n) => `changes/${n}.md`),
    );
    const sha = new Bun.CryptoHasher('sha256').update(read(dir, 'changes/319.md')).digest('hex');
    expect(p.fragments.find((f) => f.path === 'changes/319.md')!.sha256).toBe(sha);
    expect(p.others.map((e) => e.path)).toEqual(['changes/0319.md', 'changes/40.txt', 'changes/README.md', 'changes/notes.md']);
    // #319 is in an inline note's title; #321 and #285 only in passing (the #309 note, 321.md's text),
    // so only the two #319 fragments overlap.
    const kinds = p.problems.map((x) => `${x.kind} ${x.message.split(' ')[0]}`);
    expect(kinds).toEqual([
      'malformed-name changes/0319.md:',
      'malformed-name changes/40.txt:',
      'malformed-name changes/notes.md:',
      'version CHANGELOG.md',
      'version tag',
      'empty changes/41.md',
      'heading changes/42.md',
      'heading changes/43.md',
      'not-bullet changes/43.md',
      'duplicate changes/45.md',
      'duplicate changes/321.md',
      'overlap changes/319.md',
      'overlap changes/319-push.md',
    ]);
    expect(p.problems.find((x) => x.message.startsWith('changes/321.md'))!.message).toContain('changes/44.md');
    expect(p.problems.find((x) => x.message.startsWith('changes/45.md'))!.message).toContain('inline note');
  });

  test('the command prints the section, the inputs and the digest, and exits 1 on problems', () => {
    const dir = repo();
    commit(dir, 'Fragment', { 'changes/321.md': fragments['321.md']! });
    const cli = join(import.meta.dir, 'relnotes.ts');
    const ok = run(dir, ['bun', cli, 'preview', '1.11.27']);
    expect(ok.code).toBe(0);
    expect(ok.out).toContain(`## 1.11.27\n\n${legacy[319]}`);
    expect(ok.out).toContain('  changes/321.md\n');
    expect(ok.out).toContain('changes/README.md (kept, no note)');
    const digest = /-- digest ([0-9a-f]{16})/.exec(ok.out)![1]!;
    expect(digest).toBe(preview(dir, { version: '1.11.27' }).digest);
    expect(run(dir, ['bun', cli, 'preview', '1.11.26']).code).toBe(1);
    expect(git(dir, 'status', '--porcelain')).toBe('');
  });
});

describe('prepare', () => {
  test('refuses, changing nothing, on a dirty tree, a stale digest, a reused heading or an unreconciled overlap', () => {
    const dir = repo();
    commit(dir, 'Fragments', { 'changes/319.md': '- **More (#319).**\n', 'changes/321.md': fragments['321.md']! });
    bump(dir, '1.11.27');
    const refuses = (attempt: () => unknown, message: RegExp) => {
      const before = state(dir);
      expect(attempt).toThrow(message);
      expect(state(dir)).toBe(before);
    };
    const good = preview(dir, { keep: [319] });
    expect(good.problems).toEqual([]);
    refuses(() => prepare(dir, { digest: preview(dir).digest }), /changes\/319.md and the inline note .* #319/);
    write(dir, 'scratch.txt', 'x');
    refuses(() => prepare(dir, { digest: good.digest, keep: [319] }), /not clean/);
    rmSync(join(dir, 'scratch.txt'));
    refuses(() => prepare(dir, { digest: good.digest, version: '1.11.26', keep: [319] }), /already has "## 1.11.26"/);
    refuses(() => prepare(dir, { digest: good.digest, keep: [319, 321] }), /--keep-overlap 321: no fragment overlaps/);
    commit(dir, 'Reviewed correction', { 'changes/321.md': '- **The board shows who answered, and when (#321).**\n' });
    refuses(() => prepare(dir, { digest: good.digest, keep: [319] }), /preview is stale/);
  });

  test('an overlap is reconciled by editing the inputs', () => {
    const dir = repo();
    commit(dir, 'Fragment', { 'changes/285.md': '- **Open pull requests are repaired (#285).**\n' });
    expect(preview(dir, { version: '1.11.27' }).problems.map((x) => x.kind)).toEqual(['overlap']);
    // The maintainer folds the fragment into the inline note, in a reviewed commit.
    git(dir, 'rm', '-q', 'changes/285.md');
    git(dir, 'commit', '-q', '-m', 'Fold the #285 fragment into its inline note');
    expect(preview(dir, { version: '1.11.27' }).problems).toEqual([]);
  });
});

describe('two successive rehearsed releases', () => {
  test('each selected note exactly once, a late fragment only in the second, history byte-identical', () => {
    const dir = repo();
    // Three drafts with fragments merge pairwise and into main without conflicts.
    for (const name of Object.keys(fragments)) {
      git(dir, 'checkout', '-q', '-b', `draft-${name}`, 'main');
      commit(dir, `Draft ${name}`, { [`changes/${name}`]: fragments[name]! });
      expect(git(dir, 'diff', '--name-only', 'main', 'HEAD').trim()).toBe(`changes/${name}`);
    }
    const drafts = Object.keys(fragments).map((name) => `draft-${name}`);
    for (const [a, b] of [[0, 1], [0, 2], [1, 2]]) {
      git(dir, 'checkout', '-q', '-B', 'try', drafts[a]!);
      expect(run(dir, ['git', 'merge', '--no-edit', drafts[b]!]).code).toBe(0);
    }
    git(dir, 'checkout', '-q', 'main');
    for (const draft of drafts) git(dir, 'merge', '-q', '--no-ff', '--no-edit', draft);
    const pending = read(dir, 'CHANGELOG.md');
    const previousNotes = extract(dir, '1.11.26');

    // Release 1.11.27, cut from main. #319 has an inline note and a second part as a fragment.
    git(dir, 'checkout', '-q', '-b', 'release-1.11.27', 'main');
    bump(dir, '1.11.27');
    expect(preview(dir).problems.map((x) => x.message.split(' ')[0])).toEqual(['changes/319-push.md']);
    const first = preview(dir, { keep: [319] });
    expect(first.problems).toEqual([]);
    // A reviewer's correction arrives after the preview: the old digest is stale.
    commit(dir, 'Correct the #321 note', { 'changes/321.md': '- **The board shows who answered (#321).** Corrected.\n' });
    expect(() => prepare(dir, { digest: first.digest, keep: [319] })).toThrow(/stale/);
    // Prepare is interrupted half way: the checkout is dirty and a retry refuses until it is reset.
    const second = preview(dir, { keep: [319] });
    expect(() =>
      prepare(dir, { digest: second.digest, keep: [319] }, { afterChangelog: () => { throw new Error('interrupted'); } }),
    ).toThrow('interrupted');
    expect(() => prepare(dir, { digest: second.digest, keep: [319] })).toThrow(/not clean/);
    git(dir, 'restore', '--source=HEAD', '--staged', '--worktree', '--', 'CHANGELOG.md', 'changes/');
    expect(prepare(dir, { digest: second.digest, keep: [319] }).consumed).toEqual(
      ['changes/319-push.md', 'changes/321.md', 'changes/332.md'],
    );
    expect(git(dir, 'diff', '--cached', '--name-status', '--no-renames').trim().split('\n').sort()).toEqual(
      ['D\tchanges/319-push.md', 'D\tchanges/321.md', 'D\tchanges/332.md', 'M\tCHANGELOG.md'],
    );
    git(dir, 'commit', '-q', '-m', 'Release notes for 1.11.27');
    const fragment321 = '- **The board shows who answered (#321).** Corrected.';
    const notes1 = [legacy[319], legacy[309], legacy[285], fragments['319-push.md']!.trim(), fragment321, fragments['332.md']!.trim()];
    expect(read(dir, 'CHANGELOG.md')).toBe(`${preamble}## Unreleased\n\n## 1.11.27\n\n${notes1.join('\n')}\n\n${history}`);
    expect(read(dir, 'changes/README.md')).toBe(readme);
    // Retrying after the commit adds nothing.
    const committed = state(dir);
    expect(() => prepare(dir, { digest: second.digest, keep: [319] })).toThrow(RelnotesError);
    expect(() => prepare(dir, { digest: preview(dir, { version: '1.11.28' }).digest, version: '1.11.28' })).toThrow(/nothing to release/);
    expect(state(dir)).toBe(committed);

    // A fragment merged to main after the cut; main is then merged into the release pull request.
    git(dir, 'checkout', '-q', 'main');
    expect(read(dir, 'CHANGELOG.md')).toBe(pending);
    commit(dir, 'Late fragment', { 'changes/340.md': '- **Late (#340).** Merged after the cut.\n' });
    git(dir, 'checkout', '-q', 'release-1.11.27');
    git(dir, 'merge', '-q', '--no-edit', 'main');
    expect(check(dir, 'v1.11.26')).toEqual([]);
    expect(run(dir, ['bun', join(import.meta.dir, 'relnotes.ts'), 'check', 'v1.11.26']).out).toContain('check passed');
    shipped(dir, '1.11.27');
    expect(check(dir, 'v1.11.26')).toEqual([]);

    const out1 = extract(dir, '1.11.27');
    expect(out1).toBe(`\n${notes1.join('\n')}`);
    for (const note of notes1) expect(count(out1, note)).toBe(1);
    expect(out1).not.toContain('#340');
    expect(extract(dir, 'Unreleased')).toBe('');
    expect(read(dir, 'CHANGELOG.md').endsWith(`\n${history}`)).toBe(true);
    expect(extract(dir, '1.11.26')).toBe(previousNotes);

    // Release 1.11.28: the late fragment, and an inline note a draft added to ## Unreleased directly.
    const inline = '- **A direct note (#350).** Written under ## Unreleased by an older draft.';
    const text = read(dir, 'CHANGELOG.md').replace('## Unreleased\n\n', `## Unreleased\n\n${inline}\n\n`);
    commit(dir, 'Inline note', { 'CHANGELOG.md': text });
    const atTag = git(dir, 'show', 'v1.11.27:CHANGELOG.md');
    releaseBranch(dir, '1.11.28');
    expect(check(dir, 'v1.11.27')).toEqual([]);
    shipped(dir, '1.11.28');
    const out2 = extract(dir, '1.11.28');
    expect(out2).toBe(`\n${inline}\n- **Late (#340).** Merged after the cut.`);
    for (const note of notes1) expect(out2).not.toContain(note);
    expect(extract(dir, '1.11.27')).toBe(out1);
    const now = read(dir, 'CHANGELOG.md');
    expect(now.slice(now.indexOf('## 1.11.27\n'))).toBe(atTag.slice(atTag.indexOf('## 1.11.27\n')));
    expect(now.endsWith(`\n${history}`)).toBe(true);
    expect(now.startsWith(`${preamble}## Unreleased\n\n## 1.11.28\n\n`)).toBe(true);
    expect(git(dir, 'ls-tree', '--name-only', 'HEAD', 'changes/').trim()).toBe('changes/README.md');
  });

  test('a correction after prepare: revert, edit the fragment, prepare again', () => {
    const dir = repo();
    commit(dir, 'Fragment', { 'changes/321.md': fragments['321.md']! });
    releaseBranch(dir, '1.11.27');
    git(dir, 'revert', '--no-edit', 'HEAD');
    commit(dir, 'Correct #321', { 'changes/321.md': '- **The board names who answered (#321).**\n' });
    const p = preview(dir);
    prepare(dir, { digest: p.digest });
    git(dir, 'commit', '-q', '-m', 'Release notes for 1.11.27, again');
    expect(check(dir, 'v1.11.26')).toEqual([]);
    const out = extract(dir, '1.11.27');
    expect(count(out, '(#321)')).toBe(1);
    expect(out).toContain('names who answered');
  });
});

describe('check', () => {
  test('fails on a consumed fragment that is not deleted', () => {
    const dir = repo();
    commit(dir, 'Fragments', { 'changes/321.md': fragments['321.md']!, 'changes/332.md': fragments['332.md']! });
    git(dir, 'checkout', '-q', '-b', 'release-1.11.27', 'main');
    bump(dir, '1.11.27');
    prepare(dir, { digest: preview(dir).digest });
    git(dir, 'reset', '-q', 'HEAD', '--', 'changes/321.md');
    git(dir, 'checkout', '--', 'changes/321.md');
    git(dir, 'commit', '-q', '-m', 'Release notes');
    const errors = check(dir, 'v1.11.26');
    expect(errors).toContainEqual('changes/321.md is in "## 1.11.27" but was not deleted');
  });

  test('fails on a deleted fragment missing from the section, unless dropped on purpose', () => {
    const dir = repo();
    commit(dir, 'Fragments', { 'changes/321.md': fragments['321.md']!, 'changes/340.md': '- **Late (#340).**\n' });
    git(dir, 'checkout', '-q', '-b', 'release-1.11.27', 'main');
    bump(dir, '1.11.27');
    git(dir, 'rm', '-q', 'changes/340.md');
    git(dir, 'commit', '-q', '-m', 'Drop the #340 note');
    prepare(dir, { digest: preview(dir).digest });
    git(dir, 'commit', '-q', '-m', 'Release notes');
    expect(check(dir, 'v1.11.26')).toEqual([expect.stringMatching(/^changes\/340.md was deleted in [0-9a-f]+ but is not in "## 1.11.27"/)]);
    expect(check(dir, 'v1.11.26', { dropped: ['changes/340.md'] })).toEqual([]);
    // A note taken out of the section after prepare.
    const text = read(dir, 'CHANGELOG.md').replace(`${fragments['321.md']!}`, '');
    commit(dir, 'Edit the section', { 'CHANGELOG.md': text });
    const errors = check(dir, 'v1.11.26', { dropped: ['changes/340.md'] });
    expect(errors[0]).toMatch(/^changes\/321.md was deleted in [0-9a-f]+ but is not in "## 1.11.27"/);
    expect(errors[1]).toMatch(/"## 1.11.27" changed after [0-9a-f]+ prepared it/);
  });

  test('fails on an edited earlier release', () => {
    const dir = repo();
    releaseBranch(dir, '1.11.27');
    const text = read(dir, 'CHANGELOG.md');
    const at = text.indexOf('## 1.11.25\n') + '## 1.11.25\n\n'.length;
    commit(dir, 'Edit 1.11.25', { 'CHANGELOG.md': `${text.slice(0, at)}- Edited.\n${text.slice(at)}` });
    expect(check(dir, 'v1.11.26')).toEqual([expect.stringMatching(/^earlier releases changed since v1.11.26: "## 1.11.25" differs/)]);
  });

  test('fails on a ## line inside the new section', () => {
    const dir = repo();
    releaseBranch(dir, '1.11.27');
    const text = read(dir, 'CHANGELOG.md').replace(legacy[285], `## Notes\n\n${legacy[285]}`);
    commit(dir, 'Stray heading', { 'CHANGELOG.md': text });
    expect(check(dir, 'v1.11.26')).toContainEqual('a "## " line inside "## 1.11.27": "## Notes"');
  });

  test('fails when the section does not come from prepare', () => {
    const dir = repo();
    bump(dir, '1.11.27');
    commit(dir, 'By hand', { 'CHANGELOG.md': read(dir, 'CHANGELOG.md').replace('## Unreleased\n\n', '## Unreleased\n\n## 1.11.27\n\n- **Other.**\n') });
    expect(check(dir, 'v1.11.26')).toContainEqual(expect.stringMatching(/is not what prepare gives/));
  });
});

describe('release validation', () => {
  for (const marker of ['-', '*', '+', '1.', '2)']) {
    test('only the title overlaps for marker ' + marker, () => {
      const dir = repo([`${marker} **Board (#321).** See also (#123).`]);
      commit(dir, 'Fragments', { 'changes/321.md': fragments['321.md']!, 'changes/123.md': '- Related.\n' });
      bump(dir, '1.11.27');
      const before = state(dir);
      const p = preview(dir);
      expect(p.overlaps.map((o) => o.issue)).toEqual([321]);
      expect(() => prepare(dir, { digest: p.digest })).toThrow('--keep-overlap 321');
      expect(state(dir)).toBe(before);
      prepare(dir, { digest: p.digest, keep: [321] });
      commit(dir, 'Keep both');
      expect(check(dir, 'v1.11.26')).toEqual([]);
      expect(extract(dir, '1.11.27')).toBe('\n' + p.section);
    });
  }

  test('duplicate Unreleased headings block preparation before writes', () => {
    const dir = repo(['## Unreleased', legacy[319]]);
    commit(dir, 'Fragment', { 'changes/321.md': fragments['321.md']! });
    bump(dir, '1.11.27');
    const before = state(dir);
    const p = preview(dir);
    expect(p.problems.map((problem) => problem.kind)).toEqual(['changelog']);
    expect(() => prepare(dir, { digest: p.digest })).toThrow(/duplicate.*Unreleased/);
    expect(state(dir)).toBe(before);
  });

  test('check rejects an empty hand-prepared release that Publish cannot extract', () => {
    const dir = repo();
    releaseBranch(dir, '1.11.27');
    shipped(dir, '1.11.27');
    bump(dir, '1.11.28');
    const p = preview(dir);
    expect(p.problems.map((problem) => problem.kind)).toEqual(['empty-release']);
    commit(dir, 'Empty release', { 'CHANGELOG.md': p.changelog });
    expect(extract(dir, '1.11.28')).toBe('');
    expect(check(dir, 'v1.11.27')).toContainEqual(expect.stringContaining('empty'));
  });
});

describe('review regressions', () => {
  test('moving only the inline notes leaves a reviewed fragment uncollected', () => {
    const dir = repo();
    bump(dir, '1.11.27');
    const inlineOnly = preview(dir).changelog;
    commit(dir, 'Reviewed fragment', { 'changes/348.md': '- Original (#348).\n' });
    commit(dir, 'Release only inline notes', { 'CHANGELOG.md': inlineOnly });
    expect(check(dir, 'v1.11.26')).toContainEqual(expect.stringContaining('changes/348.md'));
  });

  for (const into of ['main', 'release-1.11.27']) {
    test(`merging into ${into} must account for a concurrent migration step`, () => {
      const dir = repo();
      const path = 'changes/348.md';
      const original = '- Original (#348).\n';
      commit(dir, 'Reviewed fragment', { [path]: original });
      releaseBranch(dir, '1.11.27');
      const prepared = git(dir, 'rev-parse', 'HEAD').trim();
      git(dir, 'checkout', '-q', 'main');
      commit(dir, 'Add migration', { [path]: original + '  Migration step.\n' });
      git(dir, 'checkout', '-q', into);
      const other = into === 'main' ? 'release-1.11.27' : 'main';
      expect(run(dir, ['git', 'merge', '--no-commit', other]).code).toBe(1);
      git(dir, 'rm', '-f', path);
      commit(dir, 'Resolve by deleting the fragment');
      expect(check(dir, 'v1.11.26')).toContainEqual(expect.stringContaining(path));
      expect(check(dir, 'v1.11.26', { dropped: [path] })).toEqual([]);

      git(dir, 'revert', '--no-edit', prepared);
      commit(dir, 'Include migration', { [path]: original + '  Migration step.\n' });
      prepare(dir, { digest: preview(dir).digest });
      commit(dir, 'Prepare again');
      expect(check(dir, 'v1.11.26')).toEqual([]);
      expect(count(extract(dir, '1.11.27'), 'Migration step.')).toBe(1);
    });
  }

  test('a merge must retain a late fragment unless explicitly dropped', () => {
    const dir = repo();
    releaseBranch(dir, '1.11.27');
    git(dir, 'checkout', '-q', 'main');
    commit(dir, 'Late addition', { 'changes/555.md': '- **Late (#555).**\n' });
    git(dir, 'checkout', '-q', 'release-1.11.27');
    git(dir, 'merge', '--no-commit', 'main');
    git(dir, 'rm', '-f', 'changes/555.md');
    commit(dir, 'Merge main losing #555');
    expect(check(dir, 'v1.11.26')).toContainEqual(expect.stringContaining('changes/555.md was deleted'));
    expect(check(dir, 'v1.11.26', { dropped: ['changes/555.md'] })).toEqual([]);
    const path = 'changes/555.md';
    const original = git(dir, 'show', 'main:' + path);
    for (const replacement of ['- Different.\n', original.trimEnd()]) {
      commit(dir, 'Replace the reviewed contents', { [path]: replacement });
      expect(check(dir, 'v1.11.26')).toContainEqual(expect.stringContaining('--dropped ' + path));
      expect(check(dir, 'v1.11.26', { dropped: [path] })).toEqual([]);
    }
    commit(dir, 'Restore exactly', { [path]: original });
    expect(check(dir, 'v1.11.26')).toEqual([]);
  });

  test('restoring a consumed path with different text fails even with --dropped', () => {
    const dir = repo();
    commit(dir, 'Fragment', { 'changes/348.md': '- **Original (#348).**\n' });
    releaseBranch(dir, '1.11.27');
    commit(dir, 'Restore', { 'changes/348.md': '- **Different (#348).**\n' });
    for (const dropped of [[], ['changes/348.md']]) {
      expect(check(dir, 'v1.11.26', { dropped })).toContainEqual(expect.stringContaining('changes/348.md'));
    }
  });

  test('a reviewed correction requires the prepare parent to survive the release merge', () => {
    const dir = repo();
    commit(dir, 'Fragment', { 'changes/321.md': fragments['321.md']! });
    git(dir, 'checkout', '-q', '-b', 'release');
    bump(dir, '1.11.27');
    commit(dir, 'Correct', { 'changes/321.md': '- **Corrected (#321).**\n' });
    prepare(dir, { digest: preview(dir).digest });
    commit(dir, 'Prepare');
    expect(check(dir, 'v1.11.26')).toEqual([]);
    git(dir, 'checkout', '-q', 'main');
    git(dir, 'merge', '--squash', 'release');
    commit(dir, 'Squash');
    expect(run(dir, ['git', 'merge-base', '--is-ancestor', 'release', 'HEAD']).code).toBe(1);
    expect(check(dir, 'v1.11.26')).toContainEqual(expect.stringMatching(/squash/));
  });

  test('one to three spaces before # or ## still start a heading', () => {
    const dir = repo();
    for (const prefix of [' ', '  ', '   ']) {
      for (const level of ['#', '##']) {
        write(dir, 'changes/348.md', `- Note\n${prefix}${level} Details\n`);
        expect(preview(dir, { version: '1.11.27' }).problems.map((p) => p.kind)).toEqual(['heading']);
      }
    }
  });
});

describe('reviewed release inputs', () => {
  test('the wrapped opening sentence from 691aadd3 carries #367, later prose does not', () => {
    const dir = repo([
      '- `item_get` now shows the latest 30 inline pull request comments, including\n' +
      '  reply links and review IDs, separately from submitted reviews (#367). An\n' +
      '  unavailable read is distinct from an empty discussion. This adds no new\n' +
      '  webhook subscription or automatic review.',
      '- Another change. See the discussion (#321).',
    ]);
    commit(dir, 'Fragments', { 'changes/367.md': '- More comments.\n', 'changes/321.md': fragments['321.md']! });
    bump(dir, '1.11.27');
    const p = preview(dir);
    expect(p.overlaps.map((o) => o.issue)).toEqual([367]);
    const before = state(dir);
    expect(() => prepare(dir, { digest: p.digest })).toThrow(/--keep-overlap 367/);
    expect(state(dir)).toBe(before);
    const keep = [367];
    prepare(dir, { digest: preview(dir, { keep }).digest, keep });
    commit(dir, 'Keep both');
    expect(check(dir, 'v1.11.26')).toEqual([]);
  });

  test('rejects a repeated second item but keeps nested migration instructions', () => {
    const dir = repo();
    const nested = '- First.\n  Migration instructions\n  - Back up.\n  - Restart.\n';
    const second = '- Second (#501).\n';
    commit(dir, 'Two items', { 'changes/500.md': nested + second, 'changes/501.md': second });
    bump(dir, '1.11.27');
    const p = preview(dir);
    expect(p.problems.map((x) => x.kind)).toEqual(['multiple-items']);
    expect(() => prepare(dir, { digest: p.digest })).toThrow(/changes\/500.md/);
    commit(dir, 'One item', { 'changes/500.md': nested });
    prepare(dir, { digest: preview(dir).digest });
    commit(dir, 'Prepare');
    expect(check(dir, 'v1.11.26')).toEqual([]);
    expect(extract(dir, '1.11.27')).toContain(nested + second.trim());
  });

  for (const into of ['main', 'release-1.11.27']) {
    test('deferred deletion after merging into ' + into, () => {
      const dir = repo();
      const path = 'changes/348.md';
      const original = '- Original (#348).\n';
      commit(dir, 'Original', { [path]: original });
      releaseBranch(dir, '1.11.27');
      git(dir, 'checkout', '-q', 'main');
      commit(dir, 'Migration', { [path]: original + '  Migration step.\n' });
      git(dir, 'checkout', '-q', into);
      expect(run(dir, ['git', 'merge', '--no-commit', into === 'main' ? 'release-1.11.27' : 'main']).code).toBe(1);
      commit(dir, 'Keep migration');
      expect(read(dir, path)).toContain('Migration step.');
      git(dir, 'rm', path);
      commit(dir, 'Cleanup');
      expect(check(dir, 'v1.11.26')).toContainEqual(expect.stringContaining('--dropped ' + path));
      expect(check(dir, 'v1.11.26', { dropped: [path] })).toEqual([]);
    });
  }

  for (const retry of [false, true]) {
    test('refresh ' + (retry ? 'then revert and retry' : 'before prepare') + ' keeps the cut', () => {
      const dir = repo();
      commit(dir, 'Original', { 'changes/321.md': fragments['321.md']! });
      git(dir, 'checkout', '-b', 'release-1.11.27');
      bump(dir, '1.11.27');
      if (retry) {
        prepare(dir, { digest: preview(dir).digest });
        commit(dir, 'Prepare');
      }
      const prior = git(dir, 'rev-parse', 'HEAD').trim();
      git(dir, 'checkout', 'main');
      const late = '- Late (#555).\n';
      commit(dir, 'Late', { 'changes/555.md': late });
      git(dir, 'checkout', 'release-1.11.27');
      git(dir, 'merge', '--no-edit', 'main');
      if (retry) git(dir, 'revert', '--no-edit', prior);
      commit(dir, 'Correct', { 'changes/321.md': '- Corrected (#321).\n' });
      const p = preview(dir);
      expect(p.pending.map((f) => f.path)).toEqual(['changes/555.md']);
      expect(p.section).not.toContain('#555');
      expect(p.section).toContain('Corrected');
      if (!retry) {
        git(dir, 'checkout', '-b', 'collect-too-much');
        git(dir, 'rm', 'changes/321.md', 'changes/555.md');
        commit(dir, 'Collect the late file too', {
          'CHANGELOG.md': p.changelog.replace(p.section, p.section + '\n' + late.trim()),
        });
        expect(check(dir, 'v1.11.26', { dropped: ['changes/555.md'] })).toContainEqual(expect.stringContaining('changes/555.md'));
        git(dir, 'checkout', 'release-1.11.27');
      }
      expect(prepare(dir, { digest: p.digest }).consumed).toEqual(['changes/321.md']);
      commit(dir, 'Prepare corrected notes');
      expect(check(dir, 'v1.11.26')).toEqual([]);
      expect(extract(dir, '1.11.27')).toBe('\n' + p.section);
      expect(read(dir, 'changes/555.md')).toBe(late);
      shipped(dir, '1.11.27');
      releaseBranch(dir, '1.11.28');
      expect(check(dir, 'v1.11.27')).toEqual([]);
      expect(extract(dir, '1.11.28')).toBe('\n' + late.trim());
    });
  }

  test('a pending title alone is not the complete released note', () => {
    const dir = repo();
    commit(dir, 'Original', { 'changes/321.md': fragments['321.md']! });
    releaseBranch(dir, '1.11.27');
    commit(dir, 'Follow-up', { 'changes/321-more.md': '- **The board shows who answered (#321).**\n' });
    expect(check(dir, 'v1.11.26')).toEqual([]);
  });
});

describe('inline titles and fragment boundaries', () => {
  for (const [issue, note] of [[105, '- **Title** (#105).'], [225, '### Upgrade\n\n**Upgrade (#225).**']] as const) {
    test('title overlap #' + issue, () => {
      const dir = repo([note + ' See also (#321).']);
      commit(dir, 'Fragments', { [`changes/${issue}.md`]: '- Follow-up.\n', 'changes/321.md': fragments['321.md']! });
      bump(dir, '1.11.27');
      const p = preview(dir);
      expect(p.overlaps.map((o) => o.issue)).toEqual([issue]);
      const before = state(dir);
      expect(() => prepare(dir, { digest: p.digest })).toThrow('--keep-overlap ' + issue);
      expect(state(dir)).toBe(before);
    });
  }

  test('a wrapped group belongs to the bold title, later references do not', () => {
    const dir = repo(['- **Title**\n  (#105, #225). Related work (#321).\n  **See also (#332).**']);
    commit(dir, 'Fragments', {
      'changes/105.md': '- First.\n',
      'changes/225.md': '- Second.\n',
      'changes/321.md': fragments['321.md']!,
      'changes/332.md': fragments['332.md']!,
    });
    const p = preview(dir, { version: '1.11.27', keep: [105, 225] });
    expect(p.overlaps.map((o) => o.issue)).toEqual([105, 225]);
    expect(p.problems).toEqual([]);
  });

  for (const line of ['### Migration', '#12 too', '\n**Another paragraph.**']) {
    test('fragment boundary ' + line.trim(), () => {
      const dir = repo([]);
      commit(dir, 'Fragment', { 'changes/401.md': `- Note.\n${line}\n` });
      bump(dir, '1.11.27');
      const p = preview(dir);
      expect(p.problems.map((problem) => problem.kind)).toEqual(['boundary']);
      const before = state(dir);
      expect(() => prepare(dir, { digest: p.digest })).toThrow('changes/401.md');
      expect(state(dir)).toBe(before);
    });
  }

  test('fragments follow the Upgrade subsection under a sibling heading', () => {
    const inline = '### Upgrade\n\n**Upgrade (#225).** See also (#321).';
    const dir = repo([inline]);
    const body = '- Board.\n  #12 too\n\n  ### Migration\n\n  **Step one**\n  - Restart.';
    commit(dir, 'Fragment', { 'changes/321.md': body + '\n' });
    releaseBranch(dir, '1.11.27');
    expect(check(dir, 'v1.11.26')).toEqual([]);
    expect(extract(dir, '1.11.27')).toBe(`\n${inline}\n\n### Other changes\n\n${body}`);
    expect(read(dir, 'CHANGELOG.md').endsWith(history)).toBe(true);
  });
});
