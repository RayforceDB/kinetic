import type {Database} from 'bun:sqlite';
import type {GitHubApp} from './github-app';
import {runIntake,type IntakeSummary} from './intake';
import {publishReviews,type PublishSummary} from './publish';
import {syncProjects,type SyncSummary} from './registry';

// Background loops for the GitHub App: sync the projects registry at startup
// and every 10 minutes, and run intake every 2 minutes once the first sync has
// finished. Each loop waits for its run to finish before scheduling the next,
// so runs of one job never overlap. A direct call joins a run in progress.
// Every run logs one JSON line of counts; a failure is logged and the loop
// carries on.

export type Job='sync'|'intake'|'publish';
export type Scheduler={
 start():void,
 stop():Promise<void>,
 sync():Promise<SyncSummary|null>,       // null when the run failed or the scheduler is stopped
 intake():Promise<IntakeSummary|null>,
 publish():Promise<PublishSummary|null>,
};
export type LoopOptions={
 log:(line:Record<string,unknown>)=>void,
 now?:()=>number,
 every?:Partial<Record<Job,number>>,
 onStop?:()=>void,                        // for example, abort the app's requests
};

export const SYNC_EVERY_MS=10*60*1000,INTAKE_EVERY_MS=2*60*1000,PUBLISH_EVERY_MS=2*60*1000;

export function githubLoops(db:Database,app:GitHubApp,options:LoopOptions):Scheduler{
 const now=options.now??Date.now;
 const every:Record<Job,number>={sync:SYNC_EVERY_MS,intake:INTAKE_EVERY_MS,publish:PUBLISH_EVERY_MS,...options.every};
 const jobs={sync:()=>syncProjects(db,app,now()),intake:()=>runIntake(db,app,now()),publish:()=>publishReviews(db,app,now())};
 const running=new Map<Job,Promise<any>>();
 const timers=new Map<Job,ReturnType<typeof setTimeout>>();
 let started=false,stopped=false;

 function run<J extends Job>(job:J):Promise<Awaited<ReturnType<(typeof jobs)[J]>>|null>{
  if(stopped)return Promise.resolve(null);
  let p=running.get(job);
  if(!p){
   const t0=now();
   p=jobs[job]().then(
    counts=>{options.log({level:'info',job,...counts,ms:now()-t0});return counts},
    e=>{options.log({level:'error',job,error:String((e as Error)?.message??e).slice(0,500),ms:now()-t0});return null},
   ).finally(()=>running.delete(job));
   running.set(job,p);
  }
  return p;
 }

 async function tick(job:Job){
  await run(job);
  if(!stopped)timers.set(job,setTimeout(()=>void tick(job),every[job]));
 }

 return {
  start(){
   if(started||stopped)return;
   started=true;
   void tick('sync').then(()=>{if(!stopped){void tick('intake');void tick('publish')}});
  },
  async stop(){
   stopped=true;
   for(const t of timers.values())clearTimeout(t);
   timers.clear();
   options.onStop?.();
   await Promise.all(running.values());
  },
  sync:()=>run('sync'),
  intake:()=>run('intake'),
  publish:()=>run('publish'),
 };
}
