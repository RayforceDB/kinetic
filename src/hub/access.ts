import {ci,oneOf,type Rdb} from './rdb';
import type {GitHubApp} from './github-app';

// Who may see the private side of a task (its item's room or its #task/ID thread, its journal and
// checkpoints) and who may decide its approval requests (HUB.md, Permissions).
//
// - Tokens (the lead's and operators') see and decide everything.
// - Operators: the GitHub logins in KINETIC_HUB_OPERATORS, signed in on the board.
// - Maintainers: people with write, maintain or admin permission on the task's
//   repository. The hub asks GitHub through the App's installation token (never
//   the person's own token) and remembers the answer for a few minutes.
// - Contributors whose agents worked on the task see it, but do not decide.
// - An agent sees its own task.
// Everyone else sees the public side only: task cards, public rooms and public events.

export type Who=
 |{kind:'anonymous'}
 |{kind:'agent',task:number}
 |{kind:'person',login:string,account:number|null}
 |{kind:'lead'};   // a token: the lead's or an operator's

const positiveMs=5*60_000,negativeMs=60_000,errorMs=15_000;
const loginPattern=/^[A-Za-z0-9-]{1,39}$/,repoPattern=/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

export function access(db:Rdb,app:GitHubApp|null,operators:ReadonlySet<string>=new Set(),options:{now?:()=>number,log?:(line:Record<string,unknown>)=>void}={}){
 const now=options.now??Date.now,log=options.log??(()=>{});
 // failed: GitHub did not answer; refused: nor did it then, but it had refused the person before.
 const cache=new Map<string,{ok:boolean,until:number,failed?:true,refused?:true,id?:number}>();
 const pending=new Map<string,Promise<boolean>>();
 const key=(login:string,repo:string)=>`${login.toLowerCase()}\n${repo.toLowerCase()}`;
 const repoOf=(task:number)=>db.get<{repo:string}>('task',{id:task},{cols:['repo']})?.repo??null;
 const worked=(task:number,account:number|null)=>account!==null&&db.exists('attempt',{task,account});
 const workedItem=(repo:string,number:number,account:number|null)=>account!==null&&db.exists('attempt',{task:oneOf(db.find<{id:number}>('task',{repo:ci(repo),number},{cols:['id']}).map(t=>t.id)),account});
 const operator=(who:Who)=>who.kind==='lead'||(who.kind==='person'&&operators.has(who.login.toLowerCase()));

 // What GitHub said last, while it is fresh; false when unknown.
 function known(login:string,repo:string):boolean{
  const c=cache.get(key(login,repo));
  return !!c&&c.until>now()&&c.ok;
 }
 // id: the GitHub account that has this login now, where GitHub says.
 async function ask(login:string,repo:string):Promise<{ok:boolean,id?:number}>{
  if(!app||!loginPattern.test(login)||!repoPattern.test(repo))return {ok:false};
  const inst=db.get<{installation_id:number}>('projects',{full_name:ci(repo),active:1})?.installation_id;
  if(!inst)return {ok:false};
  const r=await app.installationCall(inst,'GET',`/repos/${repo}/collaborators/${login}/permission`,undefined,64*1024);
  if(r.status===404)return {ok:false};
  if(r.status!==200)throw Error(`GitHub answered ${r.status}`);
  const b=r.body as {permission?:unknown,role_name?:unknown,user?:{id?:unknown}|null}|null,id=b?.user?.id;
  return {ok:['admin','write'].includes(String(b?.permission))||['admin','maintain','write'].includes(String(b?.role_name)),...typeof id==='number'?{id}:{}};
 }
 // Whether login maintains repo, asking GitHub when the answer is not fresh.
 function maintainer(login:string,repo:string):Promise<boolean>{
  const k=key(login,repo),c=cache.get(k);
  if(c&&c.until>now())return Promise.resolve(c.ok);
  let p=pending.get(k);
  if(!p){
   p=ask(login,repo).then(({ok,id})=>{cache.set(k,{ok,until:now()+(ok?positiveMs:negativeMs),...id!==undefined?{id}:{}});return ok},e=>{
    log({level:'warn',job:'permission',repo,error:String((e as Error)?.message??e).slice(0,200)});
    cache.set(k,{ok:false,until:now()+errorMs,failed:true,...c&&!c.ok&&(!c.failed||c.refused)?{refused:true}:{}});
    return false;
   }).finally(()=>pending.delete(k));
   pending.set(k,p);
   if(cache.size>20000)for(const [x,v] of cache)if(v.until<=now())cache.delete(x);
  }
  return p;
 }

 const api={
  operator,
  repoOf,
  // Synchronous answers from what is known now; prepare() fills in what GitHub knows.
  seesTask(who:Who,task:number):boolean{
   if(operator(who))return true;
   if(who.kind==='agent')return who.task===task;
   if(who.kind!=='person')return false;
   if(worked(task,who.account))return true;
   const repo=repoOf(task);
   return !!repo&&known(who.login,repo);
  },
  // An item's room (#owner/repo/N): what seesTask is for a task, for every task on the item. An agent
  // sees the room of its own task's item.
  seesItem(who:Who,repo:string,number:number):boolean{
   if(operator(who))return true;
   if(who.kind==='agent'){const t=db.get<{repo:string,number:number}>('task',{id:who.task},{cols:['repo','number']});return !!t&&t.repo.toLowerCase()===repo.toLowerCase()&&t.number===number}
   if(who.kind!=='person')return false;
   if(workedItem(repo,number,who.account))return true;
   return known(who.login,repo);
  },
  approves(who:Who,task:number):boolean{
   if(operator(who))return true;
   if(who.kind!=='person')return false;
   const repo=repoOf(task);
   return !!repo&&known(who.login,repo);
  },
  maintains:(who:Who,repo:string)=>operator(who)||(who.kind==='person'&&known(who.login,repo)),
  // Whether GitHub says this person maintains repo, operator or not: who @maintainers addresses.
  isMaintainer:(who:Who,repo:string)=>who.kind==='person'&&known(who.login,repo),
  // Whether a "no" for this person is only for want of an answer: GitHub was never asked or has yet to
  // answer, or a grant or a failed lookup has run out. prepare() settles it, one lookup for everyone who waits on it; ask again
  // what they may see after that. A refusal stands until a request of theirs asks anew: events ask nothing for it.
  unsettled(who:Who,repo:string):boolean{
   if(who.kind!=='person'||operator(who))return false;
   const c=cache.get(key(who.login,repo));
   return !c||(c.until<=now()&&(c.ok||(!!c.failed&&!c.refused)));
  },
  // Whether the last answer about this person is missing because GitHub could not be asked: neither a yes nor a no (push.ts asks again).
  unsure:(who:Who,repo:string)=>who.kind==='person'&&!operator(who)&&cache.get(key(who.login,repo))?.failed===true,
  // Whether what GitHub last said of this login is not about this person's account: another's, or a yes that names none.
  // Permissions are kept by login, a person is their account (push.ts sends nothing on such an answer).
  otherAccount(who:Who,repo:string):boolean{
   if(who.kind!=='person'||operator(who))return false;
   const c=cache.get(key(who.login,repo));
   return !!c&&(c.ok||c.id!==undefined)&&c.id!==who.account;
  },
  // Whether GitHub's last word on this person still holds, a yes or a no: without it, "no" above may only be for want of an answer.
  certain(who:Who,repo:string):boolean{
   if(who.kind!=='person'||operator(who))return true;
   const c=cache.get(key(who.login,repo));
   return !!c&&c.until>now()&&!c.failed;
  },
  // Asks GitHub about the repositories given (or every active project) for this person.
  async prepare(who:Who,repos?:string[]){
   if(who.kind!=='person'||operator(who))return;
   const list=repos??db.find<{full_name:string}>('projects',{active:1},{order:'full_name',limit:100,cols:['full_name']}).map(r=>r.full_name);
   await Promise.all([...new Set(list)].map(r=>maintainer(who.login,r)));
  },
  prepareTask:(who:Who,task:number)=>{const repo=repoOf(task);return repo?api.prepare(who,[repo]):Promise.resolve()},
  maintainer,
  forget:()=>cache.clear(),
 };
 return api;
}
export type Access=ReturnType<typeof access>;
