import { checkTask, makeTask } from './role-packet';

// Keep one logical assignment ID: switching modes in either ledger must
// conflict rather than silently creating a second opportunity to run.
export function pilotTask(raw:unknown, mode:string) {
  const task=checkTask(raw);
  if(task.digest!=='38ca1d1ffaaaf1f4c4917f2259e7335e6c995d1090328e9cbe2b1a7456653259'||task.role!=='review') throw Error('Unexpected offline task');
  if(mode!=='mock'&&mode!=='claude') throw Error('Unexpected pilot mode');
  return makeTask(task.id,task.base,task.role,`Kinetic pilot v1 (${mode})\n${task.instruction}`,task.source);
}
