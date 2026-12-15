import {createHash} from 'node:crypto';
import {existsSync} from 'node:fs';
import {hostname} from 'node:os';

// Which computer a node runs on, for its hub to tell a reinstall (a new key on the same computer)
// from a second computer (ready's machine). The host's name is never sent: only SHA-256 of it with
// the owner's GitHub login, so it is the same across restarts, updates and reinstalls, even one that
// lost ~/.kinetic, and says nothing a hub could match across owners.
export function machineId(login:string,host:string):string{
 return createHash('sha256').update(`kinetic-machine\0${login.toLowerCase()}\0${host}`).digest('hex');
}
// The host's name: KINETIC_HOST, which the host wrapper passes into the container, or this system's
// own name outside a container. Inside one without it the name is the container's, new with every
// container: null, and the node says no machine.
export function hostName(env:Record<string,string|undefined>=process.env,inContainer=existsSync('/.dockerenv')||existsSync('/run/.containerenv')):string|null{
 const h=env.KINETIC_HOST?.trim();
 if(h)return h.slice(0,255);
 return inContainer?null:hostname()||null;
}
export function machineOf(login:string|undefined,host:string|null=hostName()):string|undefined{
 return login&&host?machineId(login,host):undefined;
}
