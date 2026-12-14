import type { Database } from 'bun:sqlite';
import { GenerationFailed } from './local-model';
import { failRole, finishRole } from '../shared/role-slots';
import { checkResult, type checkTask } from '../shared/role-packet';

// A claim must end in a result or a failure, or its slot stays held. The
// adapter attests a failed launch or confirmed exit; any other error after the
// claim (unreadable or invalid output, storage) is recorded as 'exited' too,
// because askWith has already killed and awaited its child by then.
export async function generateClaimed(db: Database, task: ReturnType<typeof checkTask>, generate: () => Promise<string>) {
  const { id, digest } = task;
  try {
    const output = await generate();
    finishRole(db, id, digest, 'claude', checkResult(task, {id, digest, output}).output);
  } catch (error) {
    failRole(db, id, digest, 'claude', error instanceof GenerationFailed ? error.kind : 'exited');
  }
}
