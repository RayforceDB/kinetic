import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';

// The container's network. default: the engine's own network, with outbound internet; host: this
// computer's, so agents also reach its localhost services (a database, a dev server; SECURITY.md).
// The owner chooses with kinetic network host|default (the wrapper, on the host) or in the setup's
// Start step; the choice lives in ~/.kinetic/network and the wrapper applies it when it starts a
// container, telling the node which one it got (KINETIC_NETWORK).
export type NetworkMode='default'|'host';
const file=(state:string)=>join(state,'network');
/** The mode chosen for the next start. */
export function chosenNetwork(state:string):NetworkMode{
 try{return existsSync(file(state))&&readFileSync(file(state),'utf8').split('\n')[0]!.trim()==='host'?'host':'default'}catch{return 'default'}
}
export function chooseNetwork(state:string,mode:NetworkMode){mkdirSync(state,{recursive:true});writeFileSync(file(state),mode+'\n')}
/** The mode this container runs with (as the wrapper said; else the one chosen), and whether a restart would change it. */
export function network(state:string,env:Record<string,string|undefined>=process.env):{mode:NetworkMode,chosen:NetworkMode,pending:boolean}{
 const chosen=chosenNetwork(state),said=env.KINETIC_NETWORK;
 const mode:NetworkMode=said==='host'?'host':said==='default'?'default':chosen;
 return {mode,chosen,pending:mode!==chosen};
}
/** One line for kinetic status and the dashboard. */
export function describeNetwork(n:{mode:NetworkMode,chosen:NetworkMode,pending:boolean}):string{
 const now=n.mode==='host'?"host (this computer's network, its localhost included)":'default (the container\'s own, with internet)';
 return `Network: ${now}${n.pending?` · ${n.chosen} from the next start (kinetic down, then kinetic up)`:''}`;
}
