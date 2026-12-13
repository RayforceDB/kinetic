import { test, expect } from 'bun:test';
import { run } from './cli';

test('correlates one fixed demo and refuses unrelated options', async () => {
  const request = 'ab'.repeat(16);
  for (const args of [[], ['run', request], ['demo-v1','../x'], ['demo-v1',request,'extra']]) {
    await expect(run(args)).rejects.toThrow('Expected demo-v1');
  }
  expect(await run(['demo-v1', request])).toMatchObject({version:1, request, state:'verified'});
});
