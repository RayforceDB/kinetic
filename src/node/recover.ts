import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {isRecover,type Recover} from '../shared/bus';

// A node for one interrupted review (HUB.md, A node for one interrupted review; #413): kinetic recover TASK ROLE BASE
// REVISION DIGEST writes recover.json in the node's state directory, and every ready says it (Ready.recover). The hub binds
// this node's key to that review at the first ready it hears it in, and gives the node that task and nothing else. Set once:
// a node that took other work, or another review, is a new pairing (kinetic reset --yes), never a changed file.
export const recoverPath=(state:string)=>join(state,'recover.json');

/** The review this node opted into, or null: none, or a file that is not one. */
export function readRecover(state:string):Recover|null{
 try{const v=JSON.parse(readFileSync(recoverPath(state),'utf8'));return isRecover(v)?v:null}catch{return null}
}

/** kinetic recover's arguments as a binding; throws with what is wrong. */
export function parseRecover(args:readonly string[]):Recover{
 const [task='',role='',base='',revision='',digest='']=args;
 const r={task,role,base,revision:/^[1-9][0-9]{0,14}$/.test(revision)?Number(revision):NaN,digest:digest.toLowerCase()};
 if(!isRecover(r))throw Error('kinetic recover TASK ROLE BASE REVISION DIGEST: the task id, its role, the ref it starts from, the draft revision and the SHA-256 of that revision\'s patch, as draft_status and task_get show them');
 return r;
}

/** Writes the binding once. Another one is refused: the hub keeps the first it heard for this key anyway. */
export function writeRecover(state:string,r:Recover):'written'|'same'{
 const had=readRecover(state);
 if(had)if(JSON.stringify(had)===JSON.stringify(r))return 'same';else throw Error(`This node is already bound to ${had.role} task ${had.task} at revision ${had.revision}; a node for another review is a new pairing (kinetic reset --yes)`);
 if(existsSync(recoverPath(state)))throw Error(`${recoverPath(state)} is there but is not a binding: remove it first`);
 writeFileSync(recoverPath(state),JSON.stringify(r)+'\n',{mode:0o600});
 return 'written';
}

export const describeRecover=(r:Recover|null)=>r?`Bound to ${r.role} task ${r.task} at draft revision ${r.revision} (base ${r.base}, digest ${r.digest}): this node takes that review and nothing else.`
 :'Not bound: this node takes any work it may. kinetic recover TASK ROLE BASE REVISION DIGEST binds it to one interrupted review.';
