import {GitHubError,type GitHubApp} from './github-app';
import {Refused,type Coordinator,type Task} from './coordinator';
import {applyPatch,PatchError} from './patch';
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
// Reading a commit, a directory or a file of the repository: larger than the API's usual limit.
export const bigBytes=32*1024*1024;
const maxQuoted=60000;
export const marker=(id:number)=>`<!-- kinetic:task:${id} -->`;
export const branchName=(id:number)=>`kinetic/task-${id}`;
// Model output cannot mention people, link issues or close comments early.
export const neutral=(text:string)=>text.replace(/@(?=[A-Za-z0-9-])/g,'@​').replace(/#(?=\d)/g,'#​').replace(/<!--|-->/g,'');
const credit=(people:{login:string}[])=>people.length?people.map(p=>'@'+p.login).join(', '):'Kinetic contributors';
export const trailer=(p:{login:string,account:number})=>`Co-authored-by: ${p.login} <${p.account}+${p.login}@users.noreply.github.com>`;
const record=(v:unknown):Record<string,any>|null=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,any>:null;

export function commentBody(t:Task,people:{login:string}[],pull:string|null){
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
  `<sub>Written by ${who} at \`${t.ref.slice(0,12)}\` and shared through [Kinetic](https://github.com/RayforceDB/kinetic), volunteer agents for open source. This is model output: treat it as advice, not approval.</sub>`,
  marker(t.id),
 ].join('\n');
}

export function publisher(store:Store,coord:Coordinator,app:GitHubApp|null,log:(line:Record<string,unknown>)=>void=()=>{},
 options:{delays?:number[]}={}){
 const {db}=store,running=new Map<number,Promise<void>>(),retries=new Map<number,ReturnType<typeof setTimeout>>();
 const delays=options.delays??retryDelays;
 let stopped=false;
 // One retry per failure, scheduled when it fails: nothing polls.
 const later=(id:number,tries:number)=>{
  const wait=delays[Math.min(tries,delays.length)-1];
  if(stopped||tries>=maxTries||wait===undefined)return null;
  clearTimeout(retries.get(id));
  const timer=setTimeout(()=>{retries.delete(id);void publish(id)},wait);
  (timer as {unref?:()=>void}).unref?.();
  retries.set(id,timer);
  return store.now()+wait;
 };
 const installation=(repo:string)=>db.query<{installation_id:number},[string]>('SELECT installation_id FROM projects WHERE lower(full_name)=lower(?) AND active=1').get(repo)?.installation_id??null;

 async function call(inst:number,method:'GET'|'POST'|'DELETE',path:string,body?:unknown,expect:number[]=[200,201],maxBytes?:number){
  const r=await app!.installationCall(inst,method,path,body,maxBytes);
  if(!expect.includes(r.status))throw new GitHubError(r.status,path.split('?')[0]!);
  return r;
 }

 async function openPull(t:Task,inst:number,people:{login:string,account:number}[]):Promise<string>{
  const repo=t.repo,branch=branchName(t.id),owner=repo.split('/')[0]!;
  const existing=await call(inst,'GET',`/repos/${repo}/pulls?head=${owner}:${branch}&state=all&per_page=1`);
  const found=Array.isArray(existing.body)?record(existing.body[0]):null;
  if(typeof found?.html_url==='string')return found.html_url;
  const ref=await call(inst,'GET',`/repos/${repo}/git/ref/heads/${branch}`,undefined,[200,404]);
  if(ref.status===404){
   // The commit alone (git/commits), not /commits/REF: that one also carries the commit's whole diff.
   const commit=record((await call(inst,'GET',/^[0-9a-f]{40}$/.test(t.ref)?`/repos/${repo}/git/commits/${t.ref}`:`/repos/${repo}/commits/${t.ref}`,undefined,[200,201],bigBytes)).body);
   const parent=commit?.sha,baseTree=commit?.tree?.sha??commit?.commit?.tree?.sha;
   if(typeof parent!=='string'||typeof baseTree!=='string')throw Error('Invalid commit response');
   // Only the paths the patch touches are looked up, one directory at a time: a large repository's
   // whole tree (?recursive=1) is more than GitHub sends in one response.
   const dirs=new Map<string,Promise<Map<string,{sha:string,mode:string,type:string}>>>();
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
   const lookup=async(path:string)=>{
    const parts=path.split('/');let tree=baseTree;
    for(const [i,name] of parts.entries()){
     const e=(await dir(tree)).get(name);
     if(!e)return null;
     if(i===parts.length-1)return e.type==='blob'?e:null;
     if(e.type!=='tree')return null;
     tree=e.sha;
    }
    return null;
   };
   const changes=await applyPatch(t.patch,async path=>{
    const e=await lookup(path);
    if(!e)return null;
    const blob=record((await call(inst,'GET',`/repos/${repo}/git/blobs/${e.sha}`,undefined,[200,201],bigBytes)).body);
    if(typeof blob?.content!=='string')throw Error('Invalid blob response');
    let content:string;
    try{content=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.from(blob.content,blob.encoding==='base64'?'base64':'utf8'))}
    catch{throw new PatchError(`${path} is not text`)}
    return {content,mode:e.mode};
   });
   if(!changes.length)throw new PatchError('The patch changes nothing');
   const items=[];
   for(const c of changes){
    if(c.content===null){items.push({path:c.path,mode:'100644',type:'blob',sha:null});continue}
    const blob=record((await call(inst,'POST',`/repos/${repo}/git/blobs`,{content:c.content,encoding:'utf-8'})).body);
    items.push({path:c.path,mode:c.mode,type:'blob',sha:blob?.sha});
   }
   const newTree=record((await call(inst,'POST',`/repos/${repo}/git/trees`,{base_tree:baseTree,tree:items})).body);
   const message=[`${t.kind==='issue'?'Fix':'Follow up on'} #${t.number}: ${t.title}`.slice(0,200),'',
    `Kinetic ${t.role} task ${t.id}, written by volunteer coding agents.`,'',...people.map(trailer)].join('\n');
   const made=record((await call(inst,'POST',`/repos/${repo}/git/commits`,{message,tree:newTree?.sha,parents:[parent]})).body);
   await call(inst,'POST',`/repos/${repo}/git/refs`,{ref:`refs/heads/${branch}`,sha:made?.sha});
  }
  let target=t.target??t.base;
  if(!target)target=record((await call(inst,'GET',`/repos/${repo}`)).body)?.default_branch;
  if(typeof target!=='string')throw Error('No branch to open the pull request against');
  const title=`${t.kind==='issue'?'Fix':'Follow-up to'} #${t.number}: ${t.title}`.slice(0,250);
  const body=[`${t.kind==='issue'?'Fixes':'Follows up on'} #${t.number}.`,'',`Proposed by the coding agents of ${credit(people)} through Kinetic (task ${t.id}, role ${t.role}). Review it like any contribution.`,'',marker(t.id)].join('\n');
  const pull=record((await call(inst,'POST',`/repos/${repo}/pulls`,{title,head:branch,base:target,body})).body);
  if(typeof pull?.html_url!=='string')throw Error('Invalid pull request response');
  return pull.html_url;
 }

 async function comment(t:Task,inst:number,people:{login:string}[],pull:string|null):Promise<string>{
  const path=`/repos/${t.repo}/issues/${t.number}/comments`;
  for(let page=1;page<=10;page++){
   const list=(await call(inst,'GET',`${path}?per_page=100&page=${page}`)).body;
   if(!Array.isArray(list))break;
   const found=list.find(c=>typeof c?.body==='string'&&c.body.includes(marker(t.id)));
   if(found)return String(found.html_url??'');
   if(list.length<100)break;
  }
  const posted=record((await call(inst,'POST',path,{body:commentBody(t,people,pull)})).body);
  return typeof posted?.html_url==='string'?posted.html_url:'';
 }

 async function unlabel(t:Task,inst:number){
  for(const name of [`kinetic:${t.role}`,...(roleFor('kinetic','issue')===t.role?['kinetic']:[])]){
   const r=await app!.installationCall(inst,'DELETE',`/repos/${t.repo}/issues/${t.number}/labels/${name}`); // role names are [a-z0-9-]: safe in a path
   if(r.status!==200&&r.status!==404)log({level:'warn',job:'publish',task:t.id,label:name,status:r.status});
  }
 }
 async function run(id:number){
  const t=coord.task(id);
  // Subtasks return to their parent; only the top-level result goes to GitHub.
  if(!t||t.parent!==null||t.state!=='done'||t.published_at!==null||t.publish_tries>=maxTries)return;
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
   let pull=t.pull_url;
   if(!pull&&t.patch.trim()){
    try{
     pull=await openPull(t,inst,people);
     store.write(emit=>{db.run('UPDATE task SET pull_url=? WHERE id=?',[pull,id]);emit('task.published',String(id),{url:pull,kind:'pull_request'},true)});
    }catch(e){
     // A patch that cannot become a commit still leaves the comment.
     if(!(e instanceof PatchError))throw e;
     log({level:'warn',job:'publish',task:id,patch:e.message});
    }
   }
   const url=t.comment_url??await comment(t,inst,people,pull);
   // An issue's label asked for this work; with a pull request opened the request is met, so the
   // label comes off (merging closes the issue: the pull request says "Fixes #N"). A pull request
   // keeps its label, so a new push gets a fresh review.
   if(t.kind==='issue'&&pull)await unlabel(t,inst);
   store.write(emit=>{
    db.run('UPDATE task SET comment_url=?,published_at=?,publish_error=NULL WHERE id=?',[url,store.now(),id]);
    if(!t.comment_url)emit('task.published',String(id),{url,kind:'comment'},true);
   });
  }catch(e){fail(String((e as Error)?.message??e))}
 }

 const publish=(id:number)=>{
  let p=running.get(id);
  if(!p){p=run(id).finally(()=>running.delete(id));running.set(id,p)}
  return p;
 };
 store.listen(e=>{if(e.type==='task.done')void publish(Number(e.subject))});
 return {
  publish,
  // At start: everything finished but not yet published.
  pending:()=>Promise.all(db.query<{id:number},[number]>("SELECT id FROM task WHERE state='done' AND parent IS NULL AND published_at IS NULL AND publish_tries<? ORDER BY id").all(maxTries).map(r=>publish(r.id))),
  // Publishes a finished task again from the start (task_republish): its tries and error are reset.
  // Refused, with the reason, for a task that is not a finished top-level one, or (unless force) whose
  // pull request moved past the head it was done for.
  async republish(id:number,o:{force?:boolean}={}){
   const t=coord.task(id);
   if(!t)throw new Refused('not-found',`No task ${id}`);
   if(t.parent!==null)throw new Refused('invalid',`Task ${id} is a subtask: its result went to task ${t.parent}, not to GitHub`);
   if(t.state!=='done')throw new Refused('invalid',`Task ${id} is ${t.state}${t.state==='superseded'?': a newer task for a newer head replaced it':''}; only a finished task is published`);
   if(!app)throw new Refused('invalid','This hub does not act as a GitHub App');
   if(t.stale_at!==null&&o.force!==true){
    const head=db.query<{head:string|null},[string,number]>('SELECT head FROM item WHERE lower(repo)=lower(?) AND number=?').get(t.repo,t.number)?.head;
    throw new Refused('stale',`Task ${id} is stale: it was done for ${t.ref.slice(0,12)}, and ${t.repo}#${t.number} moved to ${head?head.slice(0,12):'a newer head'}. Open the work again at the new head, or pass force: true to publish it as it is (marked stale)`);
   }
   await running.get(id);
   clearTimeout(retries.get(id));retries.delete(id);
   const was=t.published_at!==null;
   if(!was)store.write(emit=>{
    db.run('UPDATE task SET publish_tries=0,publish_error=NULL WHERE id=?',[id]);
    emit('task.republish',String(id),{tries:t.publish_tries,...t.publish_error?{error:t.publish_error}:{}},false);
   });
   await publish(id);
   const n=coord.task(id)!;
   return {task:String(id),published:n.published_at!==null,already:was,pull_url:n.pull_url,comment_url:n.comment_url,...n.publish_error?{error:n.publish_error}:{},
    ...retries.has(id)?{retrying:true}:{},...n.stale_at!==null?{stale:true}:{}};
  },
  idle:()=>Promise.all([...running.values()]),
  stop(){stopped=true;for(const t of retries.values())clearTimeout(t);retries.clear()},
 };
}
