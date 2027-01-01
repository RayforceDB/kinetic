import type { PrStatus } from './types';

export type ProjectResult = { repo: string; prs: PrStatus[] | null; error: string };

// A project switch renders before its reload effect runs. Derive both cards and title from the same snapshot.
export function projectView(repo: string, result: ProjectResult | null) {
  const current = result?.repo === repo ? result : null;
  const prs = current?.prs ?? null;
  const ready = prs?.filter((p) => p.ready_to_merge).length ?? 0;
  return { prs, ready, error: current?.error ?? '' };
}

export async function loadProjectPrs(repo: string, serial: { current: number },
  read: () => Promise<{ prs: PrStatus[] }>, errorText: (e: unknown) => string, show: (result: ProjectResult) => void) {
  const request = ++serial.current;
  let result: ProjectResult;
  try { result = { repo, prs: (await read()).prs, error: '' }; }
  catch (e) { result = { repo, prs: null, error: errorText(e) }; }
  if (request === serial.current) show(result);
}
