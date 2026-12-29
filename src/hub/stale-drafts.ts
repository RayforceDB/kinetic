import {latestRevision,type Draft} from './drafts';
import type {GitHubApp} from './github-app';
import {overlap} from './quality';
import {ci,ne} from './rdb';
import type {Store} from './store';

// A pull request merged into a project's default branch may change what an open draft of another issue was written
// against, without any conflict (HUB.md, Drafts behind a merge): the same files, changed underneath it. The hub
// records it, once per merge, with the files both touch, and says nothing: a draft still in work is checked against the new
// base by its next review, and one that is approved and waits is the lead's follow-up (lead-actions.ts, overtaken).
// A private draft.behind {repo, number, draft, revision, merged: {repo, number}, files}.

const record=(v:unknown):Record<string,any>|null=>typeof v==='object'&&v!==null&&!Array.isArray(v)?v as Record<string,any>:null;

export function staleDrafts(store:Store,o:{app:GitHubApp|null,log?:(line:Record<string,unknown>)=>void}){
 const {db}=store;
 const log=o.log??(()=>{});
 let stopped=false;
 const work=new Set<Promise<void>>();
 async function files(inst:number,repo:string,number:number):Promise<string[]|null>{
  const out:string[]=[];
  for(let page=1;page<=3;page++){
   const list=await o.app!.installationJson(inst,`/repos/${repo}/pulls/${number}/files?per_page=100&page=${page}`);
   if(!Array.isArray(list))return null;
   for(const f of list){
    if(typeof f?.filename==='string')out.push(f.filename);
    if(typeof f?.previous_filename==='string')out.push(f.previous_filename);
   }
   if(list.length<100)break;
  }
  return out;
 }
 async function merged(repo:string,number:number){
  if(!o.app)return;
  const inst=db.get<{installation_id:number}>('projects',{full_name:ci(repo),active:1},{cols:['installation_id']})?.installation_id;
  if(!inst)return;
  // The live drafts of other issues: the merged pull request's own draft is closed by the merge.
  const pull=`https://github.com/${repo}/pull/${number}`;
  const drafts=db.find<Draft>('draft',{repo:ci(repo),state:ne('closed')}).filter(d=>(d.pull_url??'').toLowerCase()!==pull.toLowerCase());
  if(!drafts.length)return;
  const pr=record(await o.app.installationJson(inst,`/repos/${repo}/pulls/${number}`));
  const base=record(pr?.base),def=record(base?.repo)?.default_branch;
  // Into the default branch only: a step of a stack changes a branch the drafts are not written against.
  if(!pr?.merged||typeof base?.ref!=='string'||typeof def!=='string'||base.ref!==def)return;
  const changed=await files(inst,repo,number);
  if(!changed?.length||stopped)return;
  for(const d of drafts){
   const rev=latestRevision(db,d.id);
   if(!rev)continue;
   let mine:string[]=[];
   try{mine=JSON.parse(rev.files)}catch{continue}
   const both=overlap(mine,changed);
   if(!both.length)continue;
   store.write(emit=>{
    // Once per merge and draft.
    if(db.find<{data:string}>('event',{type:'draft.behind',subject:`${d.repo}#${d.number}`},{cols:['data']}).some(e=>{const x=JSON.parse(e.data);return x.draft===d.id&&x.merged?.number===number}))return;
    emit('draft.behind',`${d.repo}#${d.number}`,{repo:d.repo,number:d.number,draft:d.id,revision:rev.n,merged:{repo,number},files:both},false);
   });
  }
 }
 const off=store.listen(e=>{
  if(e.type!=='item.closed'||e.data?.kind!=='pr'||!e.data.merged||typeof e.data.repo!=='string'||!Number.isSafeInteger(e.data.number))return;
  const p=merged(e.data.repo,e.data.number).catch(err=>log({level:'warn',job:'stale-drafts',repo:e.data.repo,number:e.data.number,error:String((err as Error)?.message??err).slice(0,200)}));
  work.add(p);void p.finally(()=>work.delete(p));
 });
 return {idle:()=>Promise.all([...work]).then(()=>{}),stop(){stopped=true;off()}};
}
export type StaleDrafts=ReturnType<typeof staleDrafts>;
