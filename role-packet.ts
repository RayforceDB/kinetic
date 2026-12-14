import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { types } from 'node:util';

const maxInstructionBytes = 4 * 1024;
const maxSourceBytes = 64 * 1024;
const maxOutputBytes = 64 * 1024;

type Role = 'code' | 'test' | 'review';

function fields(value: unknown, keys: readonly string[], label: string): unknown[] {
  const invalid = () => Error(`Invalid role ${label}`);
  if (typeof value !== 'object' || value === null || types.isProxy(value) || Array.isArray(value)) {
    throw invalid();
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw invalid();
  if (Reflect.ownKeys(value).length !== keys.length) throw invalid();

  return keys.map(key => {
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (!field?.enumerable || !Object.hasOwn(field, 'value')) throw invalid();
    return field.value;
  });
}

function hex(value: unknown, length: number): value is string {
  return typeof value === 'string' && value.length === length && !/[^0-9a-f]/.test(value);
}

function boundedText(value: unknown, maxBytes: number): value is string {
  return typeof value === 'string' && value.length <= maxBytes &&
    Buffer.byteLength(value, 'utf8') <= maxBytes;
}

export function isRoleOutput(value: unknown): value is string {
  return boundedText(value, maxOutputBytes) && value.trim().length > 0 &&
    !value.includes('\0') && Buffer.from(value, 'utf8').toString('utf8') === value;
}

function buildTask(id: unknown, base: unknown, role: unknown, instruction: unknown, source: unknown) {
  if (!hex(id, 32)) throw Error('Invalid role task ID');
  if (!hex(base, 40)) throw Error('Invalid role task base');
  if (role !== 'code' && role !== 'test' && role !== 'review') throw Error('Invalid role task role');
  if (!boundedText(instruction, maxInstructionBytes) || !instruction.trim()) {
    throw Error('Invalid role task instruction');
  }
  if (!boundedText(source, maxSourceBytes)) throw Error('Invalid role task source');

  // The domain and field order are part of the digest format.
  const digest = createHash('sha256')
    .update(JSON.stringify(['kinetic.role-task.v1', id, base, role, instruction, source]), 'utf8')
    .digest('hex');
  return Object.freeze({ id, base, role, instruction, source, digest });
}

export function makeTask(id: string, base: string, role: Role, instruction: string, source: string) {
  return buildTask(id, base, role, instruction, source);
}

export function checkTask(input: unknown) {
  const [id, base, role, instruction, source, digest] = fields(
    input, ['id', 'base', 'role', 'instruction', 'source', 'digest'], 'task',
  );
  const task = buildTask(id, base, role, instruction, source);
  if (digest !== task.digest) throw Error('Role task digest mismatch');
  return task;
}

export function checkResult(task: unknown, value: unknown) {
  const pinned = checkTask(task);
  const [id, digest, output] = fields(value, ['id', 'digest', 'output'], 'result');
  if (id !== pinned.id || digest !== pinned.digest) throw Error('Role result binding mismatch');
  if (!isRoleOutput(output)) throw Error('Invalid role result output');
  return Object.freeze({ id, digest, output });
}
