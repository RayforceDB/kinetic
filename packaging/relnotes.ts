#!/usr/bin/env bun
// Release notes from reviewed per-issue fragments (changes/<issue>.md, changes/<issue>-<part>.md).
//
//   bun packaging/relnotes.ts preview [X.Y.Z] [--keep-overlap N]...
//   bun packaging/relnotes.ts prepare [X.Y.Z] --digest D [--keep-overlap N]...
//   bun packaging/relnotes.ts check vPREVIOUS [--dropped changes/N.md]...
//
// preview changes nothing: it shows the section a release would get and the digest of its inputs.
// prepare, on a clean checkout and with that digest, moves the inline notes under `## Unreleased` and
// then the fragments into `## X.Y.Z`, keeps `## Unreleased` empty above it and stages the deletion
// of exactly the fragments it used. check compares a release commit with the previous tag. Tags,
// release.yml's extraction and publishing are untouched: see README.md, *Release notes*.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const CHANGES = 'changes';
export const CHANGELOG = 'CHANGELOG.md';
const README = 'README.md';
const NAME = /^([1-9][0-9]*)(?:-([a-z0-9]+(?:-[a-z0-9]+)*))?\.md$/;
const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+$/;
const LIST_MARKER = /^ ?(?:[-*+]|\d+[.)])[ \t]+/;
const EXTRA_ITEM = /\n ?(?:[-*+]|\d+[.)])(?:[ \t]|$)/m;
const TOP_HEADING = /^ {0,3}##?(\s|$)/; // `#` or `##`: a section of its own in CHANGELOG.md

export class RelnotesError extends Error {}

export type Entry = { path: string; sha256: string };
export type Fragment = Entry & { issue: number; suffix: string; body: string };
export type Note = { text: string; title: string; issues: number[] };
export type Problem = { kind: string; message: string };
export type Overlap = { issue: number; path: string; title: string; kept: boolean };
export type Preview = {
  version: string;
  changelogSha256: string;
  fragments: Fragment[];
  pending: Fragment[];
  others: Entry[]; // files in changes/ that are no note (README.md, malformed names)
  legacy: Note[];
  overlaps: Overlap[];
  problems: Problem[];
  digest: string;
  changelog: string; // CHANGELOG.md as prepare writes it
  section: string; // the new section's notes
};

export function sha256(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function git(cwd: string, args: string[], allowFail = false): string {
  const run = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
  if (run.exitCode !== 0) {
    if (allowFail) return '';
    throw new RelnotesError(`git ${args.join(' ')} failed: ${run.stderr.toString().trim()}`);
  }
  return run.stdout.toString();
}

function show(root: string, rev: string, path: string): string | null {
  const run = Bun.spawnSync(['git', 'show', `${rev}:${path}`], { cwd: root, stdout: 'pipe', stderr: 'pipe' });
  return run.exitCode === 0 ? run.stdout.toString() : null;
}

/** awk's `$2` of a `## ` line, as release.yml matches it. */
function headingName(line: string): string {
  return line.split(/\s+/)[1] ?? '';
}

type Parsed = { lines: string[]; headings: { index: number; name: string }[] };

function parse(text: string): Parsed {
  const lines = text.split('\n');
  const headings: Parsed['headings'] = [];
  lines.forEach((line, index) => {
    if (line.startsWith('## ')) headings.push({ index, name: headingName(line) });
  });
  return { lines, headings };
}

function trimBlank(lines: string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start]!.trim() === '') start++;
  while (end > start && lines[end - 1]!.trim() === '') end--;
  return lines.slice(start, end);
}

/** The lines of the section whose heading is at `at`, up to the next `## ` heading. */
function sectionLines(parsed: Parsed, at: number): string[] {
  const next = parsed.headings.find((h) => h.index > at);
  return trimBlank(parsed.lines.slice(at + 1, next ? next.index : parsed.lines.length));
}

/** A fragment's text as it goes into the section: no leading blank lines, no trailing whitespace. */
export function fragmentBody(text: string): string {
  return text.replace(/^(?:[ \t]*\r?\n)+/, '').replace(/\s+$/, '');
}

function normalized(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Issue numbers a note's title carries as `(#N)` or `(#N, #M)`, not those mentioned in passing. */
export function titleIssues(title: string): number[] {
  const issues: number[] = [];
  for (const group of title.matchAll(/\((#[0-9]+(?:,\s*#[0-9]+)*)\)/g)) {
    for (const ref of group[1]!.matchAll(/#([0-9]+)/g)) issues.push(Number(ref[1]));
  }
  return issues;
}

/** The inline notes of `## Unreleased`: list items and top-level bold paragraphs. */
export function legacyNotes(lines: string[]): Note[] {
  const notes: string[][] = [];
  let current: string[] | null = null;
  for (const [i, line] of lines.entries()) {
    const paragraph = line.startsWith('**') && (!current || !lines[i - 1]?.trim());
    if (LIST_MARKER.test(line) || paragraph) notes.push((current = [line]));
    else if (line.startsWith('#')) current = null;
    else if (current) current.push(line);
  }
  return notes.map((note) => {
    const text = trimBlank(note).join('\n');
    const content = text.replace(LIST_MARKER, '');
    // A reference can follow the closing bold span directly, before any prose.
    const opening = normalized(content.split(/\n\s*\n/, 1)[0]!);
    const bold = /^\*\*(.*?)\*\*( ?\(#[0-9]+(?:, ?#[0-9]+)*\))?/.exec(opening);
    const title = bold ? bold[1]! + (bold[2] ?? '') : content.split(/(?<=[.!?])\s+|\n\s*\n|\n\s*[-*+]\s/)[0]!;
    return { text, title: normalized(title), issues: titleIssues(title) };
  });
}

function compareFragments(a: { issue: number; suffix: string }, b: { issue: number; suffix: string }): number {
  if (a.issue !== b.issue) return a.issue - b.issue;
  if (a.suffix === b.suffix) return 0;
  if (a.suffix === '') return -1;
  if (b.suffix === '') return 1;
  return a.suffix < b.suffix ? -1 : 1;
}

/** Reads changes/: the fragments in issue then suffix order, and every other file there. */
function readChanges(root: string, problems: Problem[]): { fragments: Fragment[]; others: Entry[] } {
  const dir = join(root, CHANGES);
  const fragments: Fragment[] = [];
  const others: Entry[] = [];
  if (!existsSync(dir)) {
    problems.push({ kind: 'readme', message: `${CHANGES}/${README} is missing: keep it so ${CHANGES}/ stays after a release` });
    return { fragments, others };
  }
  const names = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  if (!names.some((d) => d.name === README && d.isFile())) {
    problems.push({ kind: 'readme', message: `${CHANGES}/${README} is missing: keep it so ${CHANGES}/ stays after a release` });
  }
  for (const entry of names) {
    const path = `${CHANGES}/${entry.name}`;
    if (!entry.isFile()) {
      others.push({ path, sha256: '-' });
      problems.push({ kind: 'malformed-name', message: `${path} is not a file: notes are ${CHANGES}/<issue>.md or ${CHANGES}/<issue>-<part>.md` });
      continue;
    }
    const bytes = readFileSync(join(dir, entry.name));
    const digest = sha256(bytes);
    if (entry.name === README) {
      others.push({ path, sha256: digest });
      continue;
    }
    const match = NAME.exec(entry.name);
    if (!match) {
      others.push({ path, sha256: digest });
      problems.push({
        kind: 'malformed-name',
        message: `${path}: malformed name; use ${CHANGES}/<issue>.md or ${CHANGES}/<issue>-<part>.md (part: lowercase letters, digits and dashes)`,
      });
      continue;
    }
    fragments.push({ path, sha256: digest, issue: Number(match[1]), suffix: match[2] ?? '', body: fragmentBody(bytes.toString()) });
  }
  fragments.sort(compareFragments);
  others.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { fragments, others };
}

function packageVersion(root: string): string {
  return String(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version ?? '');
}

/** Renders a release: `## Unreleased` left empty, then `## X.Y.Z` with the inline notes and the fragments. */
function renderRelease(changelog: string, version: string, fragments: { body: string }[]): { changelog: string; section: string } | null {
  const parsed = parse(changelog);
  const unreleased = parsed.headings.find((h) => h.name === 'Unreleased');
  if (!unreleased) return null;
  const next = parsed.headings.find((h) => h.index > unreleased.index);
  const inline = sectionLines(parsed, unreleased.index);
  if (fragments.length && inline.some((line) => /^ {0,3}###(?:\s|$)/.test(line))) {
    inline.push('', '### Other changes', '');
  }
  const notes = [...inline, ...fragments.map((f) => f.body)].join('\n');
  const head = parsed.lines.slice(0, unreleased.index + 1).join('\n');
  const rest = next ? parsed.lines.slice(next.index).join('\n') : '';
  return { changelog: `${head}\n\n## ${version}\n\n${notes}\n${rest ? `\n${rest}` : ''}`, section: notes };
}

// The version bump marks the release branch. Include additions reviewed directly
// on it, but never import paths from main during a refresh. A revert restores
// selected paths, and edits always use their current, reviewed contents.
function releasePaths(root: string, rev: string, version: string): Set<string> | null {
  const pkg = (ref: string) => JSON.parse(show(root, ref, 'package.json') ?? '{}').version;
  if (pkg(rev) !== version) return null; // exploratory preview before the bump
  const log = git(root, ['log', '--full-history', '--no-merges', '--format=%H', rev, '--', 'package.json']);
  const cut = log.split('\n').find((c) => c && pkg(c) === version && pkg(c + '^') !== version);
  if (!cut) throw new RelnotesError('Cannot find the release version bump in Git history');
  // Freeze the set before the first refresh or prepare, including when
  // main was the first parent. Later commits may correct these files.
  let snapshot = cut;
  const commits = git(root, ['rev-list', '--ancestry-path', '--reverse', '--topo-order', '--parents', `${cut}..${rev}`]);
  for (const row of commits.trim().split('\n').filter(Boolean)) {
    const [commit, ...parents] = row.split(' ');
    if (parents.length > 1 || show(root, commit, CHANGELOG)?.split('\n').includes(`## ${version}`)) break;
    snapshot = commit;
  }
  return fragmentPaths(root, snapshot);
}

export function preview(root: string, options: { version?: string; keep?: number[] } = {}): Preview {
  const problems: Problem[] = [];
  const version = options.version ?? packageVersion(root);
  const keep = options.keep ?? [];
  const changelog = readFileSync(join(root, CHANGELOG), 'utf8');
  const changelogSha256 = sha256(changelog);
  const parsed = parse(changelog);
  const { fragments: all, others } = readChanges(root, problems);
  const reused = parsed.headings.some((h) => h.name === version);
  const paths = reused ? null : releasePaths(root, 'HEAD', version);
  const fragments = all.filter((f) => !paths || paths.has(f.path));
  const pending = all.filter((f) => paths && !paths.has(f.path));

  if (!VERSION.test(version)) problems.push({ kind: 'version', message: `${version} is no X.Y.Z version` });
  if (reused) {
    problems.push({ kind: 'version', message: `${CHANGELOG} already has "## ${version}": a version heading is never reused` });
  }
  if (git(root, ['tag', '--list', `v${version}`], true).trim()) {
    problems.push({ kind: 'version', message: `tag v${version} exists already: a version heading is never reused` });
  }
  const [unreleased, duplicate] = parsed.headings.filter((h) => h.name === 'Unreleased');
  if (duplicate) problems.push({ kind: 'changelog', message: `${CHANGELOG} has duplicate "## Unreleased" headings` });
  if (!unreleased) problems.push({ kind: 'changelog', message: `${CHANGELOG} has no "## Unreleased" heading` });
  const legacy = unreleased ? legacyNotes(sectionLines(parsed, unreleased.index)) : [];

  const seen = new Map<string, string>();
  for (const note of legacy) seen.set(normalized(note.text), `the inline note "${note.title}"`);
  for (const fragment of all) {
    if (fragment.body.trim() === '') {
      problems.push({ kind: 'empty', message: `${fragment.path} is empty: delete it, or write the note` });
      continue;
    }
    const lines = fragment.body.split('\n');
    const heading = lines.find((line) => TOP_HEADING.test(line));
    if (heading !== undefined) {
      problems.push({ kind: 'heading', message: `${fragment.path} has the heading "${heading}": a note may not start a # or ## section` });
    }
    if (!fragment.body.startsWith('- ')) {
      problems.push({ kind: 'not-bullet', message: `${fragment.path} does not start with "- ": a note is one list item` });
    } else if (EXTRA_ITEM.test(fragment.body)) {
      problems.push({ kind: 'multiple-items', message: `${fragment.path} has multiple list items: use one file per note` });
      continue;
    } else if (heading === undefined) {
      // Check must be able to recover the entire fragment as one note.
      const notes = legacyNotes(lines);
      if (notes.length !== 1 || notes[0]!.text !== fragment.body) {
        problems.push({ kind: 'boundary', message: `${fragment.path} splits a note: indent continuation lines starting with # or **` });
      }
    }
    const key = normalized(fragment.body);
    const earlier = seen.get(key);
    if (earlier) problems.push({ kind: 'duplicate', message: `${fragment.path} has the same text as ${earlier}` });
    else seen.set(key, fragment.path);
  }

  const overlaps: Overlap[] = [];
  for (const fragment of fragments) {
    for (const note of legacy) {
      if (note.issues.includes(fragment.issue)) {
        overlaps.push({ issue: fragment.issue, path: fragment.path, title: note.title, kept: keep.includes(fragment.issue) });
      }
    }
  }
  for (const overlap of overlaps.filter((o) => !o.kept)) {
    problems.push({
      kind: 'overlap',
      message: `${overlap.path} and the inline note "${overlap.title}" are both for #${overlap.issue}: merge them into one, or keep both with --keep-overlap ${overlap.issue}`,
    });
  }
  for (const issue of keep) {
    if (!overlaps.some((o) => o.issue === issue)) {
      problems.push({ kind: 'overlap', message: `--keep-overlap ${issue}: no fragment overlaps an inline note for #${issue}` });
    }
  }
  if (legacy.length === 0 && fragments.length === 0) {
    problems.push({ kind: 'empty-release', message: `nothing to release: "## Unreleased" and ${CHANGES}/ have no notes` });
  }

  const inputs = [
    'kinetic relnotes 1',
    `version ${version}`,
    `${changelogSha256}  ${CHANGELOG}`,
    ...pending.map((f) => `pending ${f.sha256}  ${f.path}`),
    ...[...fragments, ...others].map((e) => `${e.sha256}  ${e.path}`).sort(),
  ];
  const digest = sha256(`${inputs.join('\n')}\n`).slice(0, 16);
  const rendered = renderRelease(changelog, version, fragments);
  return {
    version,
    changelogSha256,
    fragments,
    pending,
    others,
    legacy,
    overlaps,
    problems,
    digest,
    changelog: rendered?.changelog ?? changelog,
    section: rendered?.section ?? '',
  };
}

export type PrepareHooks = { afterChangelog?: () => void };

/** Collects the release; throws before changing anything when the checkout or the preview is not right. */
export function prepare(
  root: string,
  options: { version?: string; digest: string; keep?: number[] },
  hooks: PrepareHooks = {},
): { version: string; consumed: string[] } {
  const dirty = git(root, ['status', '--porcelain', '--untracked-files=all']).trimEnd();
  if (dirty) {
    throw new RelnotesError(
      `the checkout is not clean, nothing changed. After an interrupted prepare, inspect the diff and restore only prepare's changes before retrying.\n${dirty}`,
    );
  }
  const p = preview(root, options);
  if (p.problems.length > 0) {
    throw new RelnotesError(`nothing changed; preview reports:\n${p.problems.map((x) => `  ${x.kind}: ${x.message}`).join('\n')}`);
  }
  if (options.digest !== p.digest) {
    throw new RelnotesError(`the preview is stale (digest ${options.digest}, now ${p.digest}): nothing changed; preview again`);
  }
  if (p.version !== packageVersion(root)) throw new RelnotesError('Commit the package.json version bump before preparing');
  const consumed = p.fragments.map((f) => f.path);
  const temporary = join(root, `${CHANGELOG}.relnotes`);
  writeFileSync(temporary, p.changelog);
  renameSync(temporary, join(root, CHANGELOG));
  hooks.afterChangelog?.();
  if (consumed.length > 0) git(root, ['rm', '--quiet', '--', ...consumed]);
  git(root, ['add', '--', CHANGELOG]);
  return { version: p.version, consumed };
}

function fragmentPaths(root: string, rev: string): Set<string> {
  const paths = git(root, ['ls-tree', '-r', '--name-only', rev, '--', `${CHANGES}/`]);
  return new Set(paths.split('\n').filter((path) => NAME.test(path.slice(CHANGES.length + 1))));
}

/** Checks a release commit against the previous release's tag; returns what is wrong. */
export function check(root: string, tag: string, options: { rev?: string; dropped?: string[] } = {}): string[] {
  const rev = options.rev ?? 'HEAD';
  const dropped = options.dropped ?? [];
  const errors: string[] = [];
  const old = show(root, tag, CHANGELOG);
  const cur = show(root, rev, CHANGELOG);
  if (old === null) throw new RelnotesError(`${tag} has no ${CHANGELOG}`);
  if (cur === null) throw new RelnotesError(`${rev} has no ${CHANGELOG}`);
  const pkg = show(root, rev, 'package.json');
  const version = pkg ? String(JSON.parse(pkg).version ?? '') : '';

  const before = parse(old);
  const after = parse(cur);
  const firstReleased = before.headings.find((h) => h.name !== 'Unreleased');
  if (!firstReleased) throw new RelnotesError(`${tag}'s ${CHANGELOG} has no released section`);
  if (after.headings[0]?.name !== 'Unreleased') errors.push(`the first section of ${CHANGELOG} is not "## Unreleased"`);
  if (after.headings.filter((h) => h.name === 'Unreleased').length > 1) errors.push(`${CHANGELOG} has duplicate "## Unreleased" headings`);
  const kept = after.headings.find((h) => h.name === firstReleased.name);
  if (!kept) {
    errors.push(`"## ${firstReleased.name}" of ${tag} is missing from ${CHANGELOG}`);
    return errors;
  }
  const history = before.lines.slice(firstReleased.index);
  const now = after.lines.slice(kept.index);
  if (history.join('\n') !== now.join('\n')) {
    let line = 0;
    while (line < history.length && history[line] === now[line]) line++;
    const section = [...before.headings].reverse().find((h) => h.index <= firstReleased.index + line);
    errors.push(
      `earlier releases changed since ${tag}: "## ${section?.name}" differs at line ${kept.index + line + 1} of ${CHANGELOG} (${JSON.stringify(now[line] ?? '<end>')}, was ${JSON.stringify(history[line] ?? '<end>')})`,
    );
  }
  const added = after.headings.filter((h) => h.index < kept.index && h.name !== 'Unreleased');
  if (added.length === 0) {
    errors.push(`${CHANGELOG} has no new section since ${tag}`);
    return errors;
  }
  const release = added[0]!;
  const releaseLine = after.lines[release.index]!;
  if (releaseLine !== `## ${release.name}` || !VERSION.test(release.name)) errors.push(`"${releaseLine}" is no "## X.Y.Z" heading`);
  if (release.name !== version) errors.push(`the new section is "## ${release.name}" but package.json says ${version}`);
  for (const stray of added.slice(1)) errors.push(`a "## " line inside "## ${release.name}": "${after.lines[stray.index]}"`);
  if (show(root, rev, `${CHANGES}/${README}`) === null) errors.push(`${CHANGES}/${README} is missing`);
  const section = trimBlank(after.lines.slice(release.index + 1, kept.index)).join('\n');
  if (!section) errors.push(`"## ${release.name}" is empty: no release notes to publish`);
  const notes = new Set(legacyNotes(section.split('\n')).map((note) => note.text));
  const inSection = (body: string) => notes.has(body);

  const present = fragmentPaths(root, rev);
  for (const path of present) {
    if (inSection(fragmentBody(show(root, rev, path) ?? ''))) errors.push(`${path} is in "## ${release.name}" but was not deleted`);
  }

  // The commit that added the heading must be prepare's output from its parent, and the section unchanged since.
  let prepared = '';
  for (const c of git(root, ['rev-list', '--topo-order', '--full-history', '--no-merges', `${tag}..${rev}`, '--', CHANGELOG]).split('\n').filter(Boolean)) {
    const has = (text: string | null) => (text ?? '').split('\n').includes(releaseLine);
    if (has(show(root, c, CHANGELOG)) && !has(show(root, `${c}^`, CHANGELOG))) {
      prepared = c;
      break;
    }
  }
  if (!prepared) {
    errors.push(`no commit since ${tag} adds "${releaseLine}" (relnotes prepare makes one)`);
    return errors;
  }
  // The reviewed set is everything at the cut, even if a hand-written
  // release leaves a fragment out of both the section and the deletion diff.
  const remaining = fragmentPaths(root, prepared);
  const selected = releasePaths(root, `${prepared}^`, release.name);
  if (!selected) errors.push('Commit the package.json version bump before preparing');
  const available = [...fragmentPaths(root, `${prepared}^`)];
  for (const path of available) {
    if (selected && !selected.has(path) && !remaining.has(path)) errors.push(`${path} is pending and must survive preparation`);
  }
  const consumed = available
    .filter((path) => !selected || selected.has(path))
    .map((path) => {
      const match = NAME.exec(path.slice(CHANGES.length + 1))!;
      return { path, issue: Number(match[1]), suffix: match[2] ?? '', body: fragmentBody(show(root, `${prepared}^`, path) ?? '') };
    })
    .sort(compareFragments);
  // Compare merges against each parent. A late addition lost while merging main is a
  // deletion only relative to main. A normal merge also repeats prepare's deletions,
  // so use prepare's parent for their reviewed text, never the merge's first parent.
  const inputs = new Map(consumed.map((f) => [f.path, f.body]));
  for (const [path, body] of inputs) {
    if (EXTRA_ITEM.test(body)) errors.push(`${path} has multiple list items: use one file per note`);
    if (remaining.has(path)) errors.push(`${path} was not collected and deleted in ${prepared.slice(0, 12)}`);
    else if (present.has(path)) errors.push(`${path} was consumed by prepare but is present again; use a different suffix for a new note`);
  }
  // Check every deletion against the actual parent contents, including a
  // cleanup commit after a modify/delete conflict. A later deletion of the
  // same path must not mask an earlier lost edit.
  const log = git(root, [
    'log', '--topo-order', '--full-history', '--diff-merges=separate', '--no-renames',
    '--diff-filter=D', '--name-only', '--format=commit %H %P', `${tag}..${rev}`, '--', `${CHANGES}/`,
  ]);
  let by = '';
  let parents: string[] = [];
  const reported = new Set<string>();
  for (const path of log.split('\n')) {
    if (path.startsWith('commit ')) {
      [by, ...parents] = path.slice(7).split(' ');
      continue;
    }
    if (!NAME.test(path.slice(CHANGES.length + 1)) || reported.has(path)) continue;
    // A restored pending file must preserve every deleted parent's exact bytes.
    if (present.has(path)) {
      if (inputs.has(path) || dropped.includes(path)) continue; // consumed paths already failed above
      const blob = (ref: string) => git(root, ['ls-tree', '--format=%(objectname)', ref, '--', path]);
      const restored = blob(rev);
      for (const parent of parents) {
        const original = blob(parent);
        if (!original || original === restored) continue;
        errors.push(`${path} was deleted in ${by.slice(0, 12)} and restored with different contents; reconcile or explicitly pass --dropped ${path}`);
        reported.add(path);
        break;
      }
      continue;
    }
    const body = inputs.get(path);
    if (body === undefined || !inSection(body)) {
      if (body === undefined && dropped.includes(path)) continue;
      const hint = body === undefined ? ` (if it was dropped on purpose: --dropped ${path})` : '';
      errors.push(`${path} was deleted in ${by.slice(0, 12)} but is not in "## ${release.name}"${hint}`);
      reported.add(path);
      continue;
    }
    if (by === prepared || dropped.includes(path)) continue;
    // A reverted prepare may have collected an earlier reviewed version.
    if (parents.length === 1 && show(root, by, CHANGELOG)?.split('\n').includes(releaseLine) &&
        !show(root, parents[0]!, CHANGELOG)?.split('\n').includes(releaseLine)) continue;
    for (const parent of parents) {
      const text = show(root, parent, path);
      if (text === null || text === show(root, `${prepared}^`, path)) continue;
      // A merge also repeats the deletion against an unchanged main copy
      // when the release branch corrected the note before preparation.
      if (parents.length > 1 && text === show(root, git(root, ['merge-base', '--octopus', prepared, ...parents]).trim(), path)) continue;
      errors.push(`${path} changed on ${parent.slice(0, 12)} and was deleted in ${by.slice(0, 12)}; reconcile and prepare again or explicitly pass --dropped ${path}`);
      reported.add(path);
      break;
    }
  }
  const expected = renderRelease(show(root, `${prepared}^`, CHANGELOG) ?? '', release.name, consumed);
  if (!expected) errors.push(`${prepared.slice(0, 12)}^ has no "## Unreleased" to prepare from`);
  else if (expected.changelog !== show(root, prepared, CHANGELOG)) {
    errors.push(`${CHANGELOG} in ${prepared.slice(0, 12)} is not what prepare gives from its parent and the fragments it deletes. Preserve the reviewed inputs and prepare commit; do not squash the release PR`);
  } else if (expected.section !== section) {
    errors.push(`"## ${release.name}" changed after ${prepared.slice(0, 12)} prepared it: edit the inputs and prepare again instead`);
  }
  return errors;
}

function usage(): never {
  console.error(
    'usage: bun packaging/relnotes.ts preview [X.Y.Z] [--keep-overlap N]...\n' +
      '       bun packaging/relnotes.ts prepare [X.Y.Z] --digest D [--keep-overlap N]...\n' +
      '       bun packaging/relnotes.ts check vPREVIOUS [--dropped changes/N.md]...',
  );
  process.exit(2);
}

function main(argv: string[]): number {
  const [command, ...rest] = argv;
  const positional: string[] = [];
  const keep: number[] = [];
  const dropped: string[] = [];
  let digest: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    const value = () => rest[++i] ?? usage();
    if (arg === '--keep-overlap') {
      const n = Number(value());
      if (!Number.isInteger(n) || n <= 0) usage();
      keep.push(n);
    } else if (arg === '--digest') digest = value();
    else if (arg === '--dropped') dropped.push(value());
    else if (arg.startsWith('-')) usage();
    else positional.push(arg);
  }
  const root = git(process.cwd(), ['rev-parse', '--show-toplevel']).trim();
  if (command === 'preview' && positional.length <= 1) {
    const p = preview(root, { version: positional[0], keep });
    console.log(`## ${p.version}\n\n${p.section}\n`);
    console.log(`-- inputs\n${p.changelogSha256}  ${CHANGELOG} (${p.legacy.length} inline notes under "## Unreleased")`);
    for (const f of [...p.fragments, ...p.pending].sort(compareFragments)) {
      console.log(`${f.sha256}  ${f.path}${p.pending.includes(f) ? ' (pending for next release)' : ''}`);
    }
    for (const e of p.others) console.log(`${e.sha256}  ${e.path}${e.path === `${CHANGES}/${README}` ? ' (kept, no note)' : ''}`);
    for (const o of p.overlaps.filter((x) => x.kept)) console.log(`-- kept: ${o.path} beside the inline note "${o.title}" (#${o.issue})`);
    for (const x of p.problems) console.log(`-- ${x.kind}: ${x.message}`);
    console.log(`-- digest ${p.digest}`);
    if (p.problems.length > 0) return 1;
    const keeps = keep.map((n) => ` --keep-overlap ${n}`).join('');
    console.log(`-- next, on a clean checkout: bun packaging/relnotes.ts prepare ${p.version} --digest ${p.digest}${keeps}`);
    return 0;
  }
  if (command === 'prepare' && positional.length <= 1 && digest) {
    const done = prepare(root, { version: positional[0], digest, keep });
    console.log(`Staged "## ${done.version}" in ${CHANGELOG} and the deletion of ${done.consumed.length} fragments:`);
    for (const path of done.consumed) console.log(`  ${path}`);
    console.log('Review `git diff --cached`, then commit it all in one commit.');
    return 0;
  }
  if (command === 'check' && positional.length === 1) {
    const errors = check(root, positional[0]!, { dropped });
    for (const e of errors) console.log(`-- ${e}`);
    console.log(errors.length ? 'check failed' : `check passed against ${positional[0]}`);
    return errors.length ? 1 : 0;
  }
  usage();
}

if (import.meta.main) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (error) {
    if (!(error instanceof RelnotesError)) throw error;
    console.error(`relnotes: ${error.message}`);
    process.exit(1);
  }
}
