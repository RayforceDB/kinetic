import { expect, test } from 'bun:test';
import { loadProjectPrs, projectView, type ProjectResult } from '../../web/src/board/project-prs';
import type { PrStatus } from '../../web/src/board/types';

test('PR cards, ready count and errors follow only the selected project and newest request', async () => {
  let result: ProjectResult | null = null;
  const serial = { current: 0 };
  const view = (repo: string) => projectView(repo, result);
  const load = (repo: string) => {
    const request = Promise.withResolvers<{ prs: PrStatus[] }>();
    const done = loadProjectPrs(repo, serial, () => request.promise, String, r => { result = r; });
    return { ...request, done };
  };
  const a = [{ repo: 'A', ready_to_merge: true }] as PrStatus[];
  const first = load('A'); first.resolve({ prs: a }); await first.done;
  expect(view('A')).toEqual({ prs: a, ready: 1, error: '' });
  const old = load('A'), late = load('A');
  expect(view('B')).toEqual({ prs: null, ready: 0, error: '' });
  const empty = load('B'); empty.resolve({ prs: [] }); await empty.done;
  old.resolve({ prs: a }); await old.done;
  late.reject('old error'); await late.done;
  expect(view('B')).toEqual({ prs: [], ready: 0, error: '' });
  const stale = load('B'), fresh = load('B');
  fresh.resolve({ prs: a.map(p => ({ ...p, repo: 'B' })) }); await fresh.done;
  stale.reject('stale'); await stale.done;
  expect(view('B').ready).toBe(1);
  const failed = load('B'); failed.reject('offline'); await failed.done;
  expect(view('B')).toEqual({ prs: null, ready: 0, error: 'offline' });
  expect(view('A').error).toBe('');
});
