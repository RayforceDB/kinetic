import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { checkReviewPartTask, reviewPartFormat, reviewPartTask } from './part-packet';
import { projectTask } from './project-packet';
import { makeTask } from './role-packet';

const selection = {
  repo: 'RayforceDB/example', number: 5, base: 'a'.repeat(40), head: 'b'.repeat(40), round: 1,
  manifest: 'c'.repeat(64), index: 1, total: 3, source: 'diff --git a/example b/example\nü\n',
};
const task = reviewPartTask(selection);
const [header, ...instructions] = task.instruction.split('\n');
const coordinates = JSON.parse(header);
const hash = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

test('review parts maintain the original wire format and source digest', () => {
  const { repo, number, base, head, round, manifest, index, total, source } = selection;
  const single = projectTask({ repo, number, base, head, round, source, role: 'review' });
  const expectedHeader = JSON.stringify([
    'kinetic.review-part.v1', repo, number, base, head, round, manifest, index, total,
    hash(JSON.stringify([manifest, index, hash(source)])),
  ]);
  const expected = expectedHeader + single.instruction.slice(single.instruction.indexOf('\n')) +
    '\nOnly part 2 of 3 is provided. Review just this part and flag cross-file assumptions. Do not conclude that the whole PR passes.';
  expect(task).toEqual(makeTask(hash(JSON.stringify([reviewPartFormat, single.id, index])).slice(0, 32), base, 'review', expected, source));
  expect(checkReviewPartTask(task)).toEqual(task);
  expect(() => checkReviewPartTask(single)).toThrow();
});

test('review part bounds and project coordinates are enforced', () => {
  for (const change of [
    { repo: 'another/example' }, { number: 0 }, { base: 'z'.repeat(40) }, { head: 'b'.repeat(39) },
    { round: 1.5 }, { manifest: 'C'.repeat(64) }, { index: -1 }, { index: 3 },
    { index: 1.5 }, { total: 1 }, { total: 65 }, { source: 'ü'.repeat(32001) },
    { source: '\ud800' }, { source: '\0' }, { source: ' ' },
  ]) {
    expect(() => reviewPartTask({ ...selection, ...change })).toThrow();
  }
  const largest = reviewPartTask({ ...selection, total: 64, index: 63, source: 'ü'.repeat(32000) });
  expect(checkReviewPartTask(largest)).toEqual(largest);
});

test('a valid role digest cannot legitimize altered part metadata, instructions or identity', () => {
  const withHeader = (changed: string) =>
    makeTask(hash(changed).slice(0, 32), task.base, task.role, [changed, ...instructions].join('\n'), task.source);
  for (const changed of [
    JSON.stringify([...coordinates.slice(0, 9), '0'.repeat(64)]),
    JSON.stringify([reviewPartFormat, ...coordinates.slice(1, 7), 3, 3, coordinates[9]]),
    header.replace(',', ', '),
  ]) {
    expect(() => checkReviewPartTask(withHeader(changed))).toThrow();
  }
  for (const changed of [
    makeTask(task.id, task.base, task.role, task.instruction, task.source + 'changed'),
    makeTask(task.id, task.base, task.role, task.instruction + '\nchanged', task.source),
    makeTask(task.id, task.base, 'test', task.instruction, task.source),
    makeTask(task.id, 'd'.repeat(40), task.role, task.instruction, task.source),
    makeTask('e'.repeat(32), task.base, task.role, task.instruction, task.source),
  ]) {
    expect(() => checkReviewPartTask(changed)).toThrow('canonical packet');
  }
});
