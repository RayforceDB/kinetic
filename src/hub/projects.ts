import {Refused} from './coordinator';
import {projectStates,setAutofill,setPaused,setWatchCi} from './registry';
import {givenOnly} from './settings';
import type {Store} from './store';
import {oneOf} from './rdb';

// Projects on and off (HUB.md, Projects on and off): the GitHub App may reach many repositories while
// the operators want Kinetic to work on a few. Every registered project is active or paused; only
// operators switch it (the board's Projects view, MCP project_set, kinetic-hub project on|off), and
// the lead's project_set is a proposal they decide (proposals.ts). Paused: webhooks are recorded but
// open nothing, item_give and the board's give are refused, queued tasks are not handed out and nodes
// are not offered it; live tasks finish. Turning it on checks its live tasks against GitHub, as at
// start-up (github-events.ts, reconcileProject), and the queue moves again.

export type By={login:string}|{token:string,scope:string}|{cli:true};
// watch_ci: whether the hub watches the default branch's checks (pull-rounds.ts), off unless an operator turns it on.
// autofill: whether the hub fills free agents from its backlog by itself (autofill.ts), on unless an operator turns it off.
export type ProjectView={repo:string,active:boolean,watch_ci:boolean,autofill:boolean,work:'auto'|'given',open:number,live:number};

export function projectSwitch(store:Store,o:{reconcile?:(repo:string)=>Promise<unknown>,log?:(line:Record<string,unknown>)=>void}={}){
 const {db}=store,log=o.log??(()=>{});
 const api={
  // Every registered project with its switch and its tasks: open (queued) and live (open, assigned or waiting).
  list():ProjectView[]{
   const counts=new Map<string,{open:number,live:number}>();
   for(const t of db.find<{repo:string,state:string}>('task',{parent:null,state:oneOf(['open','assigned','waiting'])},{cols:['repo','state']})){
    const c=counts.get(t.repo.toLowerCase())??{open:0,live:0};
    c.live++;if(t.state==='open')c.open++;
    counts.set(t.repo.toLowerCase(),c);
   }
   const given=givenOnly(db);
   return projectStates(db).map(p=>({repo:p.repo,active:p.active,watch_ci:p.watchCi,autofill:p.autofill,work:given.has(p.repo.toLowerCase())?'given':'auto',open:counts.get(p.repo.toLowerCase())?.open??0,live:counts.get(p.repo.toLowerCase())?.live??0}));
  },
  // Turns a project on or off. Unchanged when it already is; refused for a repository that is not a project here.
  set(repo:string,active:boolean,by?:By):{repo:string,active:boolean,changed:boolean}{
   const done=store.write(emit=>{
    const r=setPaused(db,repo,!active);
    if(!r)throw new Refused('not-found',`${repo} is not a project on this hub (the GitHub App is not installed on it)`);
    if(r.changed)emit(active?'project.resumed':'project.paused',r.repo,{...by?{by}:{}},true);
    return r;
   });
   if(done.changed&&active&&o.reconcile)
    void o.reconcile(done.repo).then(r=>log({level:'info',job:'reconcile',repo:done.repo,resumed:true,...r as Record<string,unknown>}))
     .catch(e=>log({level:'error',job:'reconcile',repo:done.repo,error:String((e as Error)?.message??e).slice(0,300)}));
   return {repo:done.repo,active,changed:done.changed};
  },
  // Watching the default branch's checks on or off: a failing commit there becomes a question to the
  // project's maintainers and the operators (pull-rounds.ts). Only operators set it.
  watchCi(repo:string,on:boolean,by?:By):{repo:string,watch_ci:boolean,changed:boolean}{
   return store.write(emit=>{
    const r=setWatchCi(db,repo,on);
    if(!r)throw new Refused('not-found',`${repo} is not a project on this hub (the GitHub App is not installed on it)`);
    if(r.changed)emit('project.watch_ci',r.repo,{watch_ci:on,...by?{by}:{}},false);
    return {repo:r.repo,watch_ci:on,changed:r.changed};
   });
  },
  // Auto-fill on or off (autofill.ts): whether the hub opens the backlog's triage and fix steps itself. Only operators set it.
  autofill(repo:string,on:boolean,by?:By):{repo:string,autofill:boolean,changed:boolean}{
   return store.write(emit=>{
    const r=setAutofill(db,repo,on);
    if(!r)throw new Refused('not-found',`${repo} is not a project on this hub (the GitHub App is not installed on it)`);
    if(r.changed)emit('project.autofill',r.repo,{autofill:on,...by?{by}:{}},false);
    return {repo:r.repo,autofill:on,changed:r.changed};
   });
  },
 };
 return api;
}
export type ProjectSwitch=ReturnType<typeof projectSwitch>;
