import {lockFile,Locked} from '../shared/lock';

// One running node per state directory: an exclusive lock on instance.lock (flock, lock.ts), which the
// operating system releases when the process exits for any reason, SIGKILL included, and which holds
// across containers sharing the directory. Commands beside a running node do not take it.
export function acquireInstance(path:string):Disposable{
 try{const l=lockFile(path);return {[Symbol.dispose]:()=>l.release()}}
 catch(e){if(e instanceof Locked)throw Error('running');throw e}
}
