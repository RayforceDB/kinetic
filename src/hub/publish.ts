import {GitHubError,type GitHubApp} from './github-app';
import type {Coordinator,Task} from './coordinator';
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

export function publisher(store:Store,coord:Coordinator,app:GitHubApp|null,log:(line:Record<string,unknown>)=>void=()=>{}){
 const {db}=store,running=new Map<number,Promise<void>>();
 const installation=(repo:string)=>db.query<{installation_id:number},[string]>('SELECT installation_id FROM projects WHERE lower(full_name)=lower(?) AND active=1').get(repo)?.installation_id??null;

 async function call(inst:number,method:'GET'|'POST'|'DELETE',path:string,body?:unknown,expect:number[]=[200,201]){
  const r=await app!.installationCall(inst,method,path,body);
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
   const commit=record((await call(inst,'GET',`/repos/${repo}/commits/${t.ref}`)).body);
   const parent=commit?.sha,baseTree=commit?.commit?.tree?.sha;
   if(typeof parent!=='string'||typeof baseTree!=='string')throw Error('Invalid commit response');
   const tree=record((await call(inst,'GET',`/repos/${repo}/git/trees/${baseTree}?recursive=1`)).body);
   if(!tree||!Array.isArray(tree.tree)||tree.truncated)throw Error('The repository tree is too large to read');
   const entries=new Map<string,{sha:string,mode:string}>();
   for(const e of tree.tree)if(e?.type==='blob'&&typeof e.path==='string')entries.set(e.path,{sha:e.sha,mode:e.mode});
   const changes=await applyPatch(t.patch,async path=>{
    const e=entries.get(path);
    if(!e)return null;
    const blob=record((await call(inst,'GET',`/repos/${repo}/git/blobs/${e.sha}`)).body);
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
   db.run('UPDATE task SET publish_tries=publish_tries+1,publish_error=? WHERE id=?',[error.slice(0,300),id]);
   log({level:'error',job:'publish',task:id,error:error.slice(0,300)});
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
  idle:()=>Promise.all([...running.values()]),
 };
}
