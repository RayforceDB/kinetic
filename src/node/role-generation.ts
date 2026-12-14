import type { Database } from 'bun:sqlite';
import { GenerationFailed } from './local-model';
import { failRole, finishRole } from '../shared/role-slots';
import { checkResult, type checkTask } from '../shared/role-packet';

// Only the provider adapter can attest a failed launch or confirmed exit.
// A transport, validation or storage exception alone is not that evidence.
export async function generateClaimed(db: Database, task: ReturnType<typeof checkTask>, generate: () => Promise<string>) {
  const { id, digest } = task;
  let output: string;
  try {
    output = await generate();
  } catch (error) {
    if (!(error instanceof GenerationFailed)) throw error;
    failRole(db, id, digest, 'claude', error.kind);
    return;
  }
  finishRole(db, id, digest, 'claude', checkResult(task, {id, digest, output}).output);
}
