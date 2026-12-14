import { createHash } from 'node:crypto';
import { projectTask } from './project-packet';
import { checkTask, makeTask } from './role-packet';

export const reviewPartFormat = 'kinetic.review-part.v1';
type RoleTask = ReturnType<typeof checkTask>;
type Part = {
  repo: unknown;
  number: unknown;
  base: unknown;
  head: unknown;
  round: unknown;
  manifest: unknown;
  index: unknown;
  total: unknown;
  source: string;
};

const hash = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

export function reviewPartTask({ repo, number, base, head, round, manifest, index, total, source }: Part) {
  if (typeof manifest !== 'string' || manifest.length !== 64 || /[^a-f0-9]/.test(manifest) ||
      typeof total !== 'number' || !Number.isInteger(total) || total < 2 || total > 64 ||
      typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= total) {
    throw Error('Invalid review part coordinates');
  }
  const project = projectTask({ repo, number, base, head, round, role: 'review', source });
  if (Buffer.byteLength(source, 'utf8') > 64000) throw Error('Oversize review part source');

  const partDigest = hash(JSON.stringify([manifest, index, hash(source)]));
  const header = JSON.stringify([reviewPartFormat, repo, number, base, head, round, manifest, index, total, partDigest]);
  const instruction = header + project.instruction.slice(project.instruction.indexOf('\n')) +
    `\nOnly part ${index + 1} of ${total} is provided. Review just this part and flag cross-file assumptions. Do not conclude that the whole PR passes.`;
  return makeTask(hash(JSON.stringify([reviewPartFormat, project.id, index])).slice(0, 32), project.base, 'review', instruction, source);
}

export function hasReviewPartHeader(task: RoleTask) {
  return task.instruction.startsWith(`["${reviewPartFormat}",`);
}

export function checkReviewPartTask(input: unknown): RoleTask {
  const task = checkTask(input);
  const [header] = task.instruction.split('\n', 1);
  const coordinates: unknown = JSON.parse(header);
  if (!Array.isArray(coordinates) || coordinates.length !== 10 || coordinates[0] !== reviewPartFormat) {
    throw Error('Invalid review part header');
  }
  const [, repo, number, base, head, round, manifest, index, total] = coordinates;
  const canonical = reviewPartTask({ repo, number, base, head, round, manifest, index, total, source: task.source });
  // The canonical instruction includes the source-bound metadata digest.
  if (task.instruction !== canonical.instruction || task.id !== canonical.id ||
      task.base !== canonical.base || task.role !== canonical.role) {
    throw Error('Review part does not match canonical packet');
  }
  return task;
}
