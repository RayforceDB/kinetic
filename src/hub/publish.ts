import {GitHubError,type GitHubApp} from './github-app';
import {Refused,type Coordinator,type Task} from './coordinator';
import {applyPatch,blobId,patchContained,PatchError} from './patch';
import {linkedIssues} from './prs';
import {roleFor} from './github-events';
import type {Store} from './store';

// Publishing a finished task, as soon as task.done is in the log. A non-empty
// final patch becomes a branch and a pull request opened by the App, with a
// Co-authored-by trailer for every contributor so GitHub credits each of them.
// The final text is posted as a comment on the PR or issue, crediting the same
// people. Both steps are idempotent: the branch is named after the task and
// the comment carries a marker, so a crash between them never posts twice.

export const maxTries=5;
// A failed publication is tried again once per failure, after these waits: 1 min, 5 min, 30 min, 2 h.
export const retryDelays=[60_000,300_000,1_800_000,7_200_000];
// A retry, or the resumption at start, of a task that finished longer ago than this waits for task_republish.
export const autoMaxAgeMs=24*3600_000;
// Why a publication was skipped rather than tried (task.publish_skipped).
export type SkipReason='stale'|'superseded'|'item-closed'|'fixed-elsewhere'|'too-old'|'already-applied';
export class Skipped extends Error{constructor(readonly reason:SkipReason,detail:string){super(detail)}}
// first: the moment the task is done; auto: a retry after a failure, or the resumption at start;
// explicit: task_republish (force: also publish a patch the target branch seems to have already).
type Mode='first'|'auto'|'explicit';
// Reading a commit, a directory or a file of the repository: larger than the API's usual limit.
export const bigBytes=32*1024*1024;
const maxQuoted=60000;
// publish_error of a task whose comment went out but whose non-empty patch could not become a commit
// (binary files, a hunk that does not apply, ...): written with task.patch_rejected, never retried by
// itself, and published again (the pull request only) by task_republish.
export const rejectedPrefix='Patch rejected: ';
// A published task (its comment is out) that still owes something: the pull request of its non-empty
// patch (rejected, a later try failed, or published before rejections were recorded, with no error), or
// the correction of its comment once that pull request was opened (publish_error says why it failed).
const owes=(t:Task)=>t.published_at!==null&&(!t.pull_url&&!!t.patch.trim()||!!t.pull_url&&t.publish_error!==null);
// What a retry or the resumption at start may take up of a published task: only what a failure left. A
// rejected patch would be rejected again, a skipped one was not wanted, and one without an error was
// published before rejections were recorded: those wait for task_republish.
const retriable=(t:Task)=>owes(t)&&t.publish_error!==null&&!t.publish_error.startsWith(rejectedPrefix)&&!t.publish_error.startsWith('Skipped (');
// publish_error of a published task whose pull request was just opened, until its comment says so.
export const pendingCorrection='Pull request opened; its comment is not yet corrected';
// The most pages of 100 comments read when looking for a task's comment by its marker (findComment).
export const commentPages=100;
export const marker=(id:number)=>`<!-- kinetic:task:${id} -->`;
export const branchName=(id:number)=>`kinetic/task-${id}`;
// Model output cannot mention people, link issues or close comments early.
export const neutral=(text:string)=>text.replace(/@(?=[A-Za-z0-9-])/g,'@​').replace(/#(?=\d)/g,'#​').replace(/<!--|-->/g,'');
const credit=(people:{login:string}[])=>people.length?people.map(p=>'@'+p.login).join(', '):'Kinetic contributors';
export const trailer=(p:{login:string,account:number})=>`Co-authored-by: ${p.login} <${p.account}+${p.login}@users.noreply.github.com>`;
const record=(v:unknown):Record<string,any>|null=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,any>:null;

// rejected: why the task's patch could not be proposed; the comment says so instead of passing for a delivery.
export function commentBody(t:Task,people:{login:string}[],pull:string|null,rejected:string|null=null){
 let text=(t.output??'').trim()||'(The agent finished without a message.)';
 if(text.length>maxQuoted)text=text.slice(0,maxQuoted)+'\n\n… (truncated)';
 const who=people.length===1?`@${people[0]!.login}'s coding agent`:people.length?`the coding agents of ${credit(people)}, each continuing where the last one stopped`:'volunteer coding agents';
 return [
  `### Kinetic ${t.role} · contributed by ${credit(people)}`,
  '',
  // A result for a head the pull request has moved past (rules.ts, headMoved): said first, so nobody takes it for the current one.
  ...t.stale_at!==null&&t.stale_at!==undefined?[`> **Stale:** this was written for \`${t.ref.slice(0,12)}\`, and the pull request has moved to a newer head since. It may no longer apply.`,'']:[],
  neutral(text),
  '',
  ...pull?[`Proposed change: ${pull}`,'']:[],
  ...!pull&&rejected?[`> **No pull request:** the patch with this result could not be published (${neutral(rejected).replace(/\s+/g,' ').slice(0,200)}). None of its files reached GitHub.`,'']:[],
  `<sub>Written by ${who} at \`${t.ref.slice(0,12)}\` and shared through [Kinetic](https://github.com/RayforceDB/kinetic), volunteer agents for open source. This is model output: treat it as advice, not approval.</sub>`,
  marker(t.id),
 ].join('\n');
}

export function publisher(store:Store,coord:Coordinator,app:GitHubApp|null,log:(line:Record<string,unknown>)=>void=()=>{},
 options:{delays?:number[]}={}){
 // The publication in flight for each task, with how it was asked for: task_republish joins one it asked for itself.
 const {db}=store,running=new Map<number,{p:Promise<void>,mode:Mode,force:boolean}>(),retries=new Map<number,ReturnType<typeof setTimeout>>();
 const delays=options.delays??retryDelays;
 let stopped=false;
 // One retry per failure, scheduled when it fails: nothing polls.
 const later=(id:number,tries:number)=>{
  const wait=delays[Math.min(tries,delays.length)-1];
  if(stopped||tries>=maxTries||wait===undefined)return null;
  clearTimeout(retries.get(id));
  const timer=setTimeout(()=>{retries.delete(id);void publish(id,'auto')},wait);
  (timer as {unref?:()=>void}).unref?.();
  retries.set(id,timer);
  return store.now()+wait;
 };
 const installation=(repo:string)=>db.query<{installation_id:number},[string]>('SELECT installation_id FROM projects WHERE lower(full_name)=lower(?) AND active=1').get(repo)?.installation_id??null;

 async function call(inst:number,method:'GET'|'POST'|'PATCH'|'DELETE',path:string,body?:unknown,expect:number[]=[200,201],maxBytes?:number){
  const r=await app!.installationCall(inst,method,path,body,maxBytes);
  if(!expect.includes(r.status))throw new GitHubError(r.status,path.split('?')[0]!);
  return r;
 }

 // Reads files of the repository's trees: only the paths asked for, one directory at a time (a large
 // repository's whole tree, ?recursive=1, is more than GitHub sends in one response), each directory and
 // file once.
 function reader(inst:number,repo:string){
  const dirs=new Map<string,Promise<Map<string,{sha:string,mode:string,type:string}>>>(),blobs=new Map<string,Promise<string>>();
  const dir=(sha:string)=>{
   let d=dirs.get(sha);
   if(!d){d=(async()=>{
    const tree=record((await call(inst,'GET',`/repos/${repo}/git/trees/${sha}`,undefined,[200,201],bigBytes)).body);
    if(!tree||!Array.isArray(tree.tree)||tree.truncated)throw Error('A directory of the repository is too large to read');
    const out=new Map<string,{sha:string,mode:string,type:string}>();
    for(const e of tree.tree)if(typeof e?.path==='string'&&typeof e.sha==='string')out.set(e.path,{sha:e.sha,mode:String(e.mode),type:String(e.type)});
    return out;
   })();dirs.set(sha,d)}
   return d;
  };
  const lookup=async(root:string,path:string)=>{
   const parts=path.split('/');let tree=root;
   for(const [i,name] of parts.entries()){
    const e=(await dir(tree)).get(name);
    if(!e)return null;
    if(i===parts.length-1)return e.type==='blob'?e:null;
    if(e.type!=='tree')return null;
    tree=e.sha;
   }
   return null;
  };
  return (root:string)=>async(path:string)=>{
   const e=await lookup(root,path);
   if(!e)return null;
   let b=blobs.get(e.sha);
   if(!b){b=(async()=>{
    const blob=record((await call(inst,'GET',`/repos/${repo}/git/blobs/${e.sha}`,undefined,[200,201],bigBytes)).body);
    if(typeof blob?.content!=='string')throw Error('Invalid blob response');
    try{return new TextDecoder('utf-8',{fatal:true}).decode(Buffer.from(blob.content,blob.encoding==='base64'?'base64':'utf8'))}
    catch{throw new PatchError(`${path} is not text`)}
   })();blobs.set(e.sha,b)}
   return {content:await b,mode:e.mode};
  };
 }
 // The commit and its tree; the commit alone (git/commits), not /commits/REF: that one also carries the commit's whole diff.
 async function commitAt(inst:number,repo:string,ref:string){
  const commit=record((await call(inst,'GET',/^[0-9a-f]{40}$/.test(ref)?`/repos/${repo}/git/commits/${ref}`:`/repos/${repo}/commits/${ref}`,undefined,[200,201],bigBytes)).body);
  const sha=commit?.sha,tree=commit?.tree?.sha??commit?.commit?.tree?.sha;
  if(typeof sha!=='string'||typeof tree!=='string')throw Error('Invalid commit response');
  return {sha,tree};
 }

 // The task's pull request if one was opened already (found by its branch), open or not.
 async function findPull(t:Task,inst:number):Promise<string|null>{
  const existing=await call(inst,'GET',`/repos/${t.repo}/pulls?head=${t.repo.split('/')[0]!}:${branchName(t.id)}&state=all&per_page=1`);
  const found=Array.isArray(existing.body)?record(existing.body[0]):null;
  return typeof found?.html_url==='string'?found.html_url:null;
 }
 // looked: findPull already found none during this try.
 async function openPull(t:Task,inst:number,people:{login:string,account:number}[],force:boolean,looked=false):Promise<string>{
  const repo=t.repo,branch=branchName(t.id);
  const found=looked?null:await findPull(t,inst);
  if(found)return found;
  let target=t.target??t.base;
  if(!target)target=record((await call(inst,'GET',`/repos/${repo}`)).body)?.default_branch;
  if(typeof target!=='string')throw Error('No branch to open the pull request against');
  const ref=await call(inst,'GET',`/repos/${repo}/git/ref/heads/${branch}`,undefined,[200,404]);
  if(ref.status===404){
   const files=reader(inst,repo);
   const {sha:parent,tree:baseTree}=await commitAt(inst,repo,t.ref);
   // Work that already reached the target branch another way (another pull request, a push) is not
   // proposed again: when the branch has moved past the task's commit and has every hunk already.
   // The target goes into the ref path as is (a '/' as in kinetic/task-N is part of the ref there; the
   // App's path check refuses any '%'), so a target with characters that would need encoding is not
   // looked up, and its work is proposed as when the target is not found.
   if(!force&&/^[A-Za-z0-9._/-]+$/.test(target)){
    const at=await call(inst,'GET',`/repos/${repo}/git/ref/heads/${target}`,undefined,[200,404]);
    const head=record(record(at.body)?.object)?.sha;
    if(at.status===200&&typeof head==='string'&&head!==parent){
     const there=await commitAt(inst,repo,head);
     let contained=false;
     try{contained=await patchContained(t.patch,files(there.tree))}catch(e){if(!(e instanceof PatchError))throw e}
     if(contained)throw new Skipped('already-applied',`${target} at ${head.slice(0,12)} already has every change of the patch`);
    }
   }
   const changes=await applyPatch(t.patch,files(baseTree));
   if(!changes.length)throw new PatchError('The patch changes nothing');
   const items=[];
   for(const c of changes){
    if(c.content===null){items.push({path:c.path,mode:'100644',type:'blob',sha:null});continue}
    const blob=record((await call(inst,'POST',`/repos/${repo}/git/blobs`,{content:c.content,encoding:c.encoding??'utf-8'})).body);
    // A binary literal's blob id was checked against the patch: GitHub must have stored exactly those bytes.
    if(c.encoding==='base64'&&blob?.sha!==blobId(Buffer.from(c.content,'base64')))throw Error(`GitHub stored ${c.path} with another blob id`);
    items.push({path:c.path,mode:c.mode,type:'blob',sha:blob?.sha});
   }
   const newTree=record((await call(inst,'POST',`/repos/${repo}/git/trees`,{base_tree:baseTree,tree:items})).body);
   const message=[`${t.kind==='issue'?'Fix':'Follow up on'} #${t.number}: ${t.title}`.slice(0,200),'',
    `Kinetic ${t.role} task ${t.id}, written by volunteer coding agents.`,'',...people.map(trailer)].join('\n');
   const made=record((await call(inst,'POST',`/repos/${repo}/git/commits`,{message,tree:newTree?.sha,parents:[parent]})).body);
   await call(inst,'POST',`/repos/${repo}/git/refs`,{ref:`refs/heads/${branch}`,sha:made?.sha});
  }
  const title=`${t.kind==='issue'?'Fix':'Follow-up to'} #${t.number}: ${t.title}`.slice(0,250);
  const body=[`${t.kind==='issue'?'Fixes':'Follows up on'} #${t.number}.`,'',`Proposed by the coding agents of ${credit(people)} through Kinetic (task ${t.id}, role ${t.role}). Review it like any contribution.`,'',marker(t.id)].join('\n');
  const pull=record((await call(inst,'POST',`/repos/${repo}/pulls`,{title,head:branch,base:target,body})).body);
  if(typeof pull?.html_url!=='string')throw Error('Invalid pull request response');
  return pull.html_url;
 }

 // The task's comment, found by its marker. GitHub lists an item's comments oldest first, 100 a page; every
 // page is read up to the first that is not full (an empty one after an exact multiple of 100), so null means
 // GitHub has no such comment. A search that cannot finish (a page that is not a list, or the scan limit:
 // commentPages full pages read without the marker) is never taken for absence: it throws, the try fails and
 // is retried, and no second comment is posted nor a stale task skipped on it.
 async function findComment(t:Task,inst:number):Promise<Record<string,any>|null>{
  const path=`/repos/${t.repo}/issues/${t.number}/comments`;
  for(let page=1;page<=commentPages;page++){
   const list=(await call(inst,'GET',`${path}?per_page=100&page=${page}`)).body;
   if(!Array.isArray(list))throw Error(`Invalid comments response for ${t.repo}#${t.number}, page ${page}`);
   const found=list.find(c=>typeof c?.body==='string'&&c.body.includes(marker(t.id)));
   if(found)return record(found);
   if(list.length<100)return null;
  }
  // Every page read was full: the item may have exactly commentPages*100 comments or more, which is not known.
  throw Error(`Comment lookup scan limit reached for task ${t.id} on ${t.repo}#${t.number}: ${commentPages} full pages (${commentPages*100} comments) read without its marker`);
 }

 async function comment(t:Task,inst:number,people:{login:string}[],pull:string|null,rejected:string|null):Promise<string>{
  const path=`/repos/${t.repo}/issues/${t.number}/comments`;
  const found=await findComment(t,inst);
  if(found)return String(found.html_url??'');
  const posted=record((await call(inst,'POST',path,{body:commentBody(t,people,pull,rejected)})).body);
  return typeof posted?.html_url==='string'?posted.html_url:'';
 }

 // A comment that is already out says what its task's latest try left: the pull request once it is opened
 // (instead of "No pull request"), or why the patch was rejected again (also on a comment written before
 // rejections were reported). Edited in place, never posted twice; a comment that is gone is left gone.
 async function correctComment(t:Task,inst:number,people:{login:string}[],pull:string|null,rejected:string|null){
  const found=await findComment(t,inst),body=commentBody(t,people,pull,rejected);
  if(!found||found.body===body)return;
  if(typeof found.id!=='number')throw Error('Invalid comment response');
  await call(inst,'PATCH',`/repos/${t.repo}/issues/comments/${found.id}`,{body});
 }

 // The label is left on while a newer task of the same role on the item is live: it asked for that work
 // (added again after this task was done), and removing it would cancel it (github-events.ts, unlabeled).
 async function unlabel(t:Task,inst:number){
  const newer=db.query<{id:number},[string,number,string,number]>(`SELECT id FROM task WHERE lower(repo)=lower(?) AND number=? AND role=? AND parent IS NULL AND id>?
   AND state IN ('open','assigned','waiting') LIMIT 1`).get(t.repo,t.number,t.role,t.id);
  if(newer){log({level:'info',job:'publish',task:t.id,labels:'kept',newer:newer.id});return}
  for(const name of [`kinetic:${t.role}`,...(roleFor('kinetic','issue')===t.role?['kinetic']:[])]){
   const r=await app!.installationCall(inst,'DELETE',`/repos/${t.repo}/issues/${t.number}/labels/${name}`); // role names are [a-z0-9-]: safe in a path
   if(r.status!==200&&r.status!==404)log({level:'warn',job:'publish',task:t.id,label:name,status:r.status});
  }
 }
 // Why a retry or a resumption at start would publish something nobody wants any more: the result is
 // for an older head, a newer task on the item replaced it, the item is closed, the issue already has a
 // pull request that fixes it (open or merged), or it finished too long ago. Only task_republish
 // publishes such a task.
 async function stale(t:Task,inst:number):Promise<Skipped|null>{
  if(t.stale_at!==null)return new Skipped('stale',`Done for ${t.ref.slice(0,12)}; ${t.repo}#${t.number} has moved to a newer head since`);
  const newer=db.query<{id:number,state:string},[string,number,string,number]>(`SELECT id,state FROM task WHERE lower(repo)=lower(?) AND number=? AND role=? AND parent IS NULL AND id>?
   AND (state IN ('open','assigned','waiting') OR published_at IS NOT NULL) ORDER BY id LIMIT 1`).get(t.repo,t.number,t.role,t.id);
  if(newer)return new Skipped('superseded',`Task ${newer.id}, newer ${t.role} work on ${t.repo}#${t.number}, is ${newer.state==='done'?'published':newer.state}`);
  const item=db.query<{state:string,merged:number},[string,number]>('SELECT state,merged FROM item WHERE lower(repo)=lower(?) AND number=?').get(t.repo,t.number);
  if(item?.state==='closed')return new Skipped('item-closed',`${t.repo}#${t.number} is ${item.merged?'merged':'closed'}`);
  if(t.ended_at!==null&&store.now()-t.ended_at>autoMaxAgeMs)return new Skipped('too-old',`Finished ${Math.round((store.now()-t.ended_at)/3600_000)} h ago; publish it with task_republish`);
  if(t.kind!=='issue'||!t.patch.trim())return null;
  const other=db.query<{id:number,pull_url:string,merged_at:number|null},[string,number,number]>(`SELECT id,pull_url,merged_at FROM task WHERE lower(repo)=lower(?) AND number=? AND kind='issue'
   AND parent IS NULL AND id<>? AND pull_url IS NOT NULL AND closed_at IS NULL ORDER BY merged_at IS NULL,id DESC LIMIT 1`).get(t.repo,t.number,t.id);
  if(other)return new Skipped('fixed-elsewhere',`Task ${other.id}'s pull request ${other.pull_url} (${other.merged_at?'merged':'open'}) already fixes ${t.repo}#${t.number}`);
  // A pull request by anyone that says it fixes the issue: GitHub's timeline names those that mention it.
  try{
   const r=await app!.installationCall(inst,'GET',`/repos/${t.repo}/issues/${t.number}/timeline?per_page=100`);
   for(const e of r.status===200&&Array.isArray(r.body)?r.body as any[]:[]){
    const i=record(record(e?.source)?.issue);
    if(e?.event!=='cross-referenced'||!i?.pull_request||typeof i.body!=='string'&&i.body!==null)continue;
    const from=record(i.repository)?.full_name;
    if(typeof from==='string'&&from.toLowerCase()!==t.repo.toLowerCase())continue;
    if(String(i.body??'').includes(marker(t.id)))continue;
    const merged=!!record(i.pull_request)?.merged_at;
    if(!merged&&i.state!=='open')continue;
    if(!linkedIssues(i.body,0).includes(t.number))continue;
    return new Skipped('fixed-elsewhere',`${String(i.html_url??`#${i.number}`)} (${merged?'merged':'open'}) already fixes ${t.repo}#${t.number}`);
   }
  }catch(e){log({level:'warn',job:'publish',task:t.id,timeline:String((e as Error)?.message??e).slice(0,200)})}
  return null;
 }
 // A skipped task is not tried again by itself (its tries are used up); task_republish starts it over.
 const skip=(t:Task,s:Skipped)=>{
  store.write(emit=>{
   db.run('UPDATE task SET publish_tries=?,publish_error=? WHERE id=?',[maxTries,`Skipped (${s.reason}): ${s.message}`.slice(0,300),t.id]);
   emit('task.publish_skipped',String(t.id),{reason:s.reason,detail:s.message.slice(0,300)},false);
  });
  log({level:'info',job:'publish',task:t.id,skipped:s.reason,detail:s.message.slice(0,300)});
 };
 async function run(id:number,mode:Mode,force:boolean){
  const t=coord.task(id);
  // Subtasks return to their parent; only the top-level result goes to GitHub.
  // A published task goes on only for what it still owes (owes): never at the first try, by itself
  // (a retry, the resumption at start) only after a failure (retriable), else when asked (task_republish).
  if(!t||t.parent!==null||t.state!=='done'||t.publish_tries>=maxTries)return;
  if(t.published_at!==null&&(mode==='first'||!owes(t)||mode==='auto'&&!retriable(t)))return;
  const fail=(error:string)=>{
   const tries=t.publish_tries+1,retry_at=later(id,tries);
   store.write(emit=>{
    db.run('UPDATE task SET publish_tries=?,publish_error=? WHERE id=?',[tries,error.slice(0,300),id]);
    emit('task.publish_failed',String(id),{error:error.slice(0,300),tries,...retry_at?{retry_at}:{}},false);
   });
   log({level:'error',job:'publish',task:id,error:error.slice(0,300),tries,...retry_at?{retry_at}:{}});
  };
  if(!app)return;
  const inst=installation(t.repo);
  if(inst===null)return fail('The project is not registered');
  const people=coord.contributors(id);
  try{
   // out: the task's comment once it is known to be out (recorded, or found by its marker after a restart).
   let pull=t.pull_url,rejected:string|null=null,looked=false,out=t.comment_url;
   // By itself, a try publishes nothing new for work nobody wants any more (stale). With no comment out
   // yet, that holds whatever GitHub already has: a pull request opened for the task (recorded, or found
   // by its branch after a crash or a lost answer) is no reason to post a first comment on stale, superseded
   // or closed work. A task whose comment is out and that owes only its pull request opens none for such
   // work either, but a pull request already open for it is not new: it is taken up, and its comment corrected.
   if(mode==='auto'&&out===null){
    const s=await stale(t,inst);
    if(s){
     // A comment GitHub has although none is recorded (a hub stopped after posting it, before recording it)
     // is delivered all the same: recorded, never posted again. Looked up before skipping: a lookup that
     // fails is a failure (retried), not a reason to skip. With no such comment, the task is skipped.
     const found=await findComment(t,inst);
     if(!found)return skip(t,s);
     out=String(found.html_url??'');
     if(!pull&&t.patch.trim()){pull=await findPull(t,inst);looked=true}
     // Its pull request (rejected, or skipped for an issue's pull request) is not opened now for unwanted
     // work: the delivery is recorded and the pull request skipped, the comment left as it was posted.
     if(!pull){
      const url=out;
      store.write(emit=>{
       db.run('UPDATE task SET comment_url=?,published_at=coalesce(published_at,?),publish_error=NULL WHERE id=?',[url,store.now(),id]);
       emit('task.published',String(id),{url,kind:'comment'},true);
      });
      if(t.patch.trim())skip(t,s);
      return;
     }
     // With a pull request, it goes on as a task whose comment is out: taken up, the comment corrected
     // to link it, the issue's labels cleaned up (unlabel), and the delivery recorded.
    }
   }else if(mode==='auto'&&!pull){
    if(t.patch.trim()){pull=await findPull(t,inst);looked=true}
    if(!pull){
     const s=await stale(t,inst);
     if(s)return skip(t,s);
    }
   }
   const recordPull=(url:string)=>store.write(emit=>{
    // A comment that is out still has to be corrected: until it is, the error says so, and is retriable (a
    // restart before the correction makes it, not the rejection the comment still reports, or no error).
    db.run('UPDATE task SET pull_url=?,publish_error=? WHERE id=?',[url,out!==null?pendingCorrection:t.publish_error,id]);
    emit('task.published',String(id),{url,kind:'pull_request'},true);
   });
   if(pull&&!t.pull_url)recordPull(pull);
   if(!pull&&t.patch.trim()){
    try{
     pull=await openPull(t,inst,people,force,looked);
     recordPull(pull);
    }catch(e){
     // An issue's fix the default branch already has is not published at all; a pull request's
     // result still leaves its comment, as does a patch that cannot become a commit.
     if(e instanceof Skipped){
      if(t.kind==='issue')return skip(t,e);
      store.write(emit=>emit('task.publish_skipped',String(id),{reason:e.reason,detail:e.message.slice(0,300),step:'pull_request'},false));
     }
     else if(!(e instanceof PatchError))throw e;
     else{rejected=e.message.slice(0,300-rejectedPrefix.length);log({level:'warn',job:'publish',task:id,patch:rejected})}
    }
   }
   const url=out??await comment(t,inst,people,pull,rejected);
   // A comment that went out before: brought up to date before the task is said to be published in full
   // (a failure here is retried, with the pull request already recorded).
   if(out!==null)await correctComment(t,inst,people,pull,rejected);
   // An issue's label asked for this work; with a pull request opened the request is met, so the
   // label comes off (merging closes the issue: the pull request says "Fixes #N"). A pull request
   // keeps its label, so a new push gets a fresh review.
   if(t.kind==='issue'&&pull)await unlabel(t,inst);
   store.write(emit=>{
    // The comment is delivered either way; a rejected patch stays on the task as its error, and is not
    // tried again by itself (not retriable: neither a retry nor the resumption at start picks it up).
    db.run('UPDATE task SET comment_url=?,published_at=coalesce(published_at,?),publish_error=? WHERE id=?',[url,store.now(),rejected?rejectedPrefix+rejected:null,id]);
    if(rejected)emit('task.patch_rejected',String(id),{error:rejected,step:'pull_request',comment:url},false);
    if(!t.comment_url)emit('task.published',String(id),{url,kind:'comment'},true);
   });
  }catch(e){fail(String((e as Error)?.message??e))}
 }

 const publish=(id:number,mode:Mode='first',force=false)=>{
  const r=running.get(id);
  if(r)return r.p;
  const p=run(id,mode,force).finally(()=>running.delete(id));
  running.set(id,{p,mode,force});
  return p;
 };
 store.listen(e=>{if(e.type==='task.done')void publish(Number(e.subject))});
 return {
  publish,
  // At start: everything finished but not yet published, unless it is no longer wanted (stale).
  // Also a published task whose pull request or comment correction failed after its comment went out
  // (run() takes up only what is retriable: not a rejected patch, nor one published without an error).
  pending:()=>Promise.all(db.query<{id:number},[number]>("SELECT id FROM task WHERE state='done' AND parent IS NULL AND (published_at IS NULL OR publish_error IS NOT NULL) AND publish_tries<? ORDER BY id").all(maxTries).map(r=>publish(r.id,'auto'))),
  // Publishes a finished task again from the start (task_republish): its tries and error are reset.
  // Refused, with the reason, for a task that is not a finished top-level one, or (unless force) whose
  // pull request moved past the head it was done for.
  async republish(id:number,o:{force?:boolean}={}){
   const force=o.force===true;
   const check=()=>{
    const t=coord.task(id);
    if(!t)throw new Refused('not-found',`No task ${id}`);
    if(t.parent!==null)throw new Refused('invalid',`Task ${id} is a subtask: its result went to task ${t.parent}, not to GitHub`);
    if(t.state!=='done')throw new Refused('invalid',`Task ${id} is ${t.state}${t.state==='superseded'?': a newer task for a newer head replaced it':''}; only a finished task is published`);
    if(!app)throw new Refused('invalid','This hub does not act as a GitHub App');
    if(t.stale_at!==null&&!force){
     const head=db.query<{head:string|null},[string,number]>('SELECT head FROM item WHERE lower(repo)=lower(?) AND number=?').get(t.repo,t.number)?.head;
     throw new Refused('stale',`Task ${id} is stale: it was done for ${t.ref.slice(0,12)}, and ${t.repo}#${t.number} moved to ${head?head.slice(0,12):'a newer head'}. Open the work again at the new head, or pass force: true to publish it as it is (marked stale)`);
    }
    return t;
   };
   check();
   // A publication in flight (the first one, a retry, another task_republish) is waited for: what it
   // leaves (published, rejected, failed, skipped) is what this starts from. Another task_republish
   // asked with at least this force is joined instead of being run twice.
   let joined:Promise<void>|null=null;
   for(let r=running.get(id);r;r=running.get(id)){
    if(r.mode==='explicit'&&(r.force||!force)){joined=r.p;break}
    await r.p;
   }
   // Read again after the wait, and from here to publish() without a pause: nothing else starts meanwhile.
   const t=check();
   // A published task that still owes its pull request (a rejected patch, one published before rejections
   // were recorded) or its comment's correction is tried again, its comment kept.
   const owed=owes(t),was=t.published_at!==null&&!owed;
   if(!joined){
    clearTimeout(retries.get(id));retries.delete(id);
    if(!was)store.write(emit=>{
     // Owed work keeps its error until it is done: a restart during this try finds the task as it was (a
     // rejected patch still waiting for task_republish, a failure still retried by itself).
     db.run(`UPDATE task SET publish_tries=0${owed?'':',publish_error=NULL'} WHERE id=?`,[id]);
     emit('task.republish',String(id),{tries:t.publish_tries,...t.publish_error?{error:t.publish_error}:{}},false);
    });
    joined=publish(id,'explicit',force);
   }
   await joined;
   const n=coord.task(id)!;
   return {task:String(id),published:n.published_at!==null,...n.publish_error?.startsWith(rejectedPrefix)?{rejected:n.publish_error.slice(rejectedPrefix.length)}:{},already:was,pull_url:n.pull_url,comment_url:n.comment_url,...n.publish_error?{error:n.publish_error}:{},
    ...n.publish_error?.startsWith('Skipped (')?{skipped:/^Skipped \(([^)]+)\)/.exec(n.publish_error)![1]}:{},
    ...retries.has(id)?{retrying:true}:{},...n.stale_at!==null?{stale:true}:{}};
  },
  idle:()=>Promise.all([...running.values()].map(r=>r.p)),
  stop(){stopped=true;for(const t of retries.values())clearTimeout(t);retries.clear()},
 };
}
