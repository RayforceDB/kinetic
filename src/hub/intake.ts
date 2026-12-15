import type {Database} from 'bun:sqlite';
import type {GitHubApp} from './github-app';
import {addWork} from './open-queue';
import {publicPacket,publicReviewSource} from './project-source';
import {listProjects,repoName,type Project} from './registry';
import {planSteps} from '../shared/step-packet';

// Intake: a maintainer opts a pull request in by labelling it `kinetic`.
// Each run reads the labelled open PRs of every active project through the
// project's installation and queues a review of each PR head as open work.
// The PR author's GitHub account goes with the work, so the queue can keep
// authors off their own PRs.

export const LABEL='kinetic';
export type IntakeSummary={projects:number,seen:number,added:number,existing:number,skipped:number,failed:number,errors:string[]};
export type SkipReason='oversize'|'unsupported-patch';

const PAGE=100,MAX_PAGES=10,MAX_ERRORS=10;
const sha=/^[0-9a-f]{40}$/;

export function initIntake(db:Database){
 db.exec(`
  CREATE TABLE IF NOT EXISTS intake_skips (
   repo TEXT NOT NULL,
   number INTEGER NOT NULL,
   head TEXT NOT NULL,
   reason TEXT NOT NULL,
   at INTEGER NOT NULL,
   PRIMARY KEY (repo, number, head)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS intake_queued (
   repo TEXT NOT NULL,
   number INTEGER NOT NULL,
   head TEXT NOT NULL,
   at INTEGER NOT NULL,
   PRIMARY KEY (repo, number, head)
  ) STRICT;
 `);
}

// Patch failures that hold for this head however often it is fetched. Other
// failures, such as a push racing the read or a GitHub outage, are retried.
function skipReason(e:unknown):SkipReason|null{
 const m=String((e as Error)?.message??e);
 if(/^Oversize/.test(m))return 'oversize';
 if(m==='Unsupported file count'||m==='Unsupported path'||m==='Unsupported file status')return 'unsupported-patch';
 if(m==='Incomplete or unsupported patch')return 'unsupported-patch';
 return null;
}

const record=(v:unknown):Record<string,any>|null=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,any>:null;

async function labelled(app:GitHubApp,p:Project):Promise<number[]>{
 const numbers:number[]=[];
 for(let page=1;page<=MAX_PAGES;page++){
  const items=await app.installationJson(p.installationId,`/repos/${p.fullName}/issues?labels=${LABEL}&state=open&per_page=${PAGE}&page=${page}`);
  if(!Array.isArray(items))throw Error('Invalid issues response');
  for(const item of items){
   const i=record(item);
   if(i?.pull_request&&Number.isSafeInteger(i.number)&&i.number>0)numbers.push(i.number);
  }
  if(items.length<PAGE)break;
 }
 return numbers;
}

export async function runIntake(db:Database,app:GitHubApp,now=Date.now()):Promise<IntakeSummary>{
 initIntake(db);
 const summary:IntakeSummary={projects:0,seen:0,added:0,existing:0,skipped:0,failed:0,errors:[]};
 const fail=(where:string,e:unknown)=>{
  summary.failed++;
  if(summary.errors.length<MAX_ERRORS)summary.errors.push(`${where}: ${String((e as Error)?.message??e).slice(0,200)}`);
 };
 const known=(table:'intake_skips'|'intake_queued',repo:string,number:number,head:string)=>
  db.query(`SELECT 1 FROM ${table} WHERE repo=? AND number=? AND head=?`).get(repo,number,head)!==null;

 for(const project of listProjects(db)){
  summary.projects++;
  let numbers:number[];
  try{numbers=await labelled(app,project)}catch(e){fail(project.fullName,e);continue}
  const reader=app.request(project.installationId);
  for(const number of numbers){
   summary.seen++;
   const where=`${project.fullName}#${number}`;
   try{
    const pr=record(await app.installationJson(project.installationId,`/repos/${project.fullName}/pulls/${number}`));
    if(!pr)throw Error('Invalid pull request response');
    const baseRepo=record(pr.base?.repo),headRepo=record(pr.head?.repo);
    // Only open, ready, public PRs into this very project. A head repository
    // that is gone or private has no public patch.
    if(pr.state!=='open'||pr.draft!==false||baseRepo?.id!==project.repoId||baseRepo.private!==false||
       !headRepo||headRepo.private!==false){summary.skipped++;continue}
    const repo=baseRepo.full_name,base=pr.base.sha,head=pr.head.sha,authorId=pr.user?.id;
    if(typeof repo!=='string'||!repoName.test(repo)||pr.number!==number||!sha.test(base)||!sha.test(head)||
       !Number.isSafeInteger(authorId)||authorId<1)throw Error('Invalid pull request');
    if(known('intake_skips',repo,number,head)){summary.skipped++;continue}
    if(known('intake_queued',repo,number,head)){summary.existing++;continue}
    let source:string;
    try{
     const pick={repo,number,base,head,role:'review' as const,round:1};
     // A patch over 64 KiB is read in full (up to 2 MiB, checked file by file
     // against GitHub's inventory) and reviewed in steps.
     try{source=(await publicPacket(pick,reader)).task.source}
     catch(e){if(skipReason(e)!=='oversize')throw e;source=(await publicReviewSource(pick,reader)).source}
     planSteps(source);
    }catch(e){
     const reason=skipReason(e);
     if(!reason)throw e;
     db.run('INSERT OR REPLACE INTO intake_skips (repo,number,head,reason,at) VALUES (?,?,?,?,?)',[repo,number,head,reason,now]);
     summary.skipped++;continue;
    }
    const result=addWork(db,{repo,number,base,head,role:'review',source,authorId},now);
    db.run('INSERT OR IGNORE INTO intake_queued (repo,number,head,at) VALUES (?,?,?,?)',[repo,number,head,now]);
    if(result==='added')summary.added++;else summary.existing++;
   }catch(e){fail(where,e)}
  }
 }
 return summary;
}
