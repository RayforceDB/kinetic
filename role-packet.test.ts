import { expect, test } from 'bun:test';
import { checkResult, checkTask, makeTask } from './role-packet';

const id = 'a'.repeat(32);
const base = 'b'.repeat(40);
const instruction = ' Implement the change.\n';
const source = '   opaque\u0000source\r\n';
const task = makeTask(id, base, 'code', instruction, source);
const result = { id, digest: task.digest, output: 'throw new Error("Output was executed");\n' };

test('tasks round trip as canonical frozen data with a stable digest', () => {
  expect(task).toEqual({
    id, base, role: 'code', instruction, source,
    digest: '0afeec6ed57932717d772ab2ae8222b2ad84b8f26bcd2ab0a641774d71d3d212',
  });
  const wire = JSON.parse(JSON.stringify({
    digest: task.digest, source, instruction, role: task.role, base, id,
  }));
  const checked = checkTask(wire);
  expect(checked).not.toBe(wire);
  expect(Object.keys(checked)).toEqual(['id', 'base', 'role', 'instruction', 'source', 'digest']);
  expect(Object.isFrozen(task)).toBe(true);
  expect(Object.isFrozen(checked)).toBe(true);
  wire.source = 'changed';
  expect(checked).toEqual(task);
});

test('all task fields affect the digest and results bind to their specific role', () => {
  for (const change of [
    { id: 'c'.repeat(32) }, { base: 'd'.repeat(40) }, { role: 'test' },
    { instruction: instruction.trim() }, { source: source.trim() },
  ]) {
    expect(() => checkTask({ ...task, ...change })).toThrow('Role task digest mismatch');
  }
  const digests = new Set<string>();
  for (const role of ['code', 'test', 'review'] as const) {
    const assigned = makeTask(id, base, role, instruction, source);
    digests.add(assigned.digest);
    expect(checkTask(assigned)).toEqual(assigned);
    const wire = { output: result.output, digest: assigned.digest, id };
    const checked = checkResult(assigned, wire);
    expect(checked).toEqual(wire);
    expect(checked).not.toBe(wire);
    expect(Object.keys(checked)).toEqual(['id', 'digest', 'output']);
    expect(Object.isFrozen(checked)).toBe(true);
    wire.output = 'changed';
    expect(checked.output).toBe(result.output);
    if (role !== 'code') expect(() => checkResult(assigned, result)).toThrow('Role result binding mismatch');
  }
  expect(digests.size).toBe(3);
  expect(() => checkResult(task, { ...result, id: 'c'.repeat(32) })).toThrow('Role result binding mismatch');
  expect(() => checkResult(task, { ...result, digest: task.digest.toUpperCase() })).toThrow('Role result binding mismatch');
  expect(() => checkResult({ ...task, source: '' }, result)).toThrow('Role task digest mismatch');
});

test('task fields require primitive strings, a supported role and exact lowercase hex', () => {
  for (const badId of [id.slice(1), id + 'a', id.slice(1) + '\n', id.toUpperCase(), 'g'.repeat(32)]) {
    expect(() => makeTask(badId, base, 'code', instruction, source)).toThrow('Invalid role task ID');
  }
  for (const badBase of ['main', base.slice(1), base + 'a', base.slice(1) + '\n', base.toUpperCase(), 'g'.repeat(40)]) {
    expect(() => makeTask(id, badBase, 'code', instruction, source)).toThrow('Invalid role task base');
  }
  for (const change of [
    { id: new String(id) }, { base: 1 }, { role: 'author' }, { role: new String('review') },
    { instruction: '' }, { instruction: ' \t\n' }, { instruction: null }, { source: ['text'] },
  ]) {
    expect(() => checkTask({ ...task, ...change })).toThrow(/Invalid role task /);
  }
  for (const output of [null, 1, new String('text'), ['text'], { text: 'text' }]) {
    expect(() => checkResult(task, { ...result, output })).toThrow('Invalid role result output');
  }
});

test('text limits use UTF-8 bytes', () => {
  for (const char of ['x', 'é', '🙂']) {
    const charBytes = new TextEncoder().encode(char).length;
    const maxInstruction = char.repeat(4 * 1024 / charBytes);
    const maxText = char.repeat(64 * 1024 / charBytes);
    const full = makeTask(id, base, 'code', maxInstruction, maxText);
    expect(checkTask(full)).toEqual(full);
    expect(checkResult(task, { ...result, output: maxText }).output).toBe(maxText);
    expect(() => makeTask(id, base, 'code', maxInstruction + 'x', source)).toThrow('Invalid role task instruction');
    expect(() => checkTask({ ...task, source: maxText + 'x' })).toThrow('Invalid role task source');
    expect(() => checkResult(task, { ...result, output: maxText + 'x' })).toThrow('Invalid role result output');
  }
});

test('task sources stay opaque while outputs must be nonblank UTF-8 without NUL', () => {
  for (const opaque of ['', ' \t\r\n\u00a0\ufeff', source, 'text\ud800', '\udc00text']) {
    const assigned = makeTask(id, base, 'code', instruction, opaque);
    expect(checkTask(JSON.parse(JSON.stringify(assigned))).source).toBe(opaque);
    expect(() => checkResult(task, { ...result, output: opaque })).toThrow('Invalid role result output');
  }
  const output = '\ufeff  café 🙂 \ufffd\r\n';
  expect(checkResult(task, { ...result, output }).output).toBe(output);
});

test('validators require exactly the expected own enumerable data fields', () => {
  for (const [packet, validate] of [
    [task, checkTask],
    [result, (value: unknown) => checkResult(task, value)],
  ] as const) {
    const { id: _, ...missingId } = packet;
    const inherited = Object.create({ id }, Object.getOwnPropertyDescriptors(missingId));
    const hidden = Object.defineProperty({ ...packet }, 'id', { enumerable: false });
    const accessor = Object.defineProperty({ ...packet }, 'id', {
      get() { throw Error('Accessor invoked'); },
    });
    const proxy = new Proxy(packet, {
      getPrototypeOf() { throw Error('Proxy trap invoked'); },
    });
    const revoked = Proxy.revocable(packet, {});
    revoked.revoke();
    for (const invalid of [
      null, [], JSON.stringify(packet), missingId, inherited, hidden, accessor, proxy, revoked.proxy,
      { ...packet, command: 'run' }, { ...packet, [Symbol('extra')]: true },
      Object.defineProperty({ ...packet }, 'extra', { value: true }),
    ]) {
      expect(() => validate(invalid)).toThrow(/^Invalid role (task|result)$/);
    }
    expect(validate(Object.assign(Object.create(null), packet))).toEqual(packet);
  }
});
