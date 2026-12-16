import type {Database} from 'bun:sqlite';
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

export function access(db:Database,app:GitHubApp|null,operators:ReadonlySet<string>=new Set(),options:{now?:()=>number,log?:(line:Record<string,unknown>)=>void}={}){
 const now=options.now??Date.now,log=options.log??(()=>{});
 const cache=new Map<string,{ok:boolean,until:number}>();
 const pending=new Map<string,Promise<boolean>>();
 const key=(login:string,repo:string)=>`${login.toLowerCase()}\n${repo.toLowerCase()}`;
 const repoOf=(task:number)=>db.query<{repo:string},[number]>('SELECT repo FROM task WHERE id=?').get(task)?.repo??null;
 const worked=(task:number,account:number|null)=>account!==null&&!!db.query('SELECT 1 FROM attempt WHERE task=? AND account=?').get(task,account);
 const workedItem=(repo:string,number:number,account:number|null)=>account!==null&&!!db.query('SELECT 1 FROM attempt a JOIN task t ON t.id=a.task WHERE lower(t.repo)=lower(?) AND t.number=? AND a.account=?').get(repo,number,account);
 const operator=(who:Who)=>who.kind==='lead'||(who.kind==='person'&&operators.has(who.login.toLowerCase()));

 // What GitHub said last, while it is fresh; false when unknown.
 function known(login:string,repo:string):boolean{
  const c=cache.get(key(login,repo));
  return !!c&&c.until>now()&&c.ok;
 }
 async function ask(login:string,repo:string):Promise<boolean>{
  if(!app||!loginPattern.test(login)||!repoPattern.test(repo))return false;
  const inst=db.query<{installation_id:number},[string]>('SELECT installation_id FROM projects WHERE lower(full_name)=lower(?) AND active=1').get(repo)?.installation_id;
  if(!inst)return false;
  const r=await app.installationCall(inst,'GET',`/repos/${repo}/collaborators/${login}/permission`,undefined,64*1024);
  if(r.status===404)return false;
  if(r.status!==200)throw Error(`GitHub answered ${r.status}`);
  const b=r.body as {permission?:unknown,role_name?:unknown}|null;
  return ['admin','write'].includes(String(b?.permission))||['admin','maintain','write'].includes(String(b?.role_name));
 }
 // Whether login maintains repo, asking GitHub when the answer is not fresh.
 function maintainer(login:string,repo:string):Promise<boolean>{
  const k=key(login,repo),c=cache.get(k);
  if(c&&c.until>now())return Promise.resolve(c.ok);
  let p=pending.get(k);
  if(!p){
   p=ask(login,repo).then(ok=>{cache.set(k,{ok,until:now()+(ok?positiveMs:negativeMs)});return ok},e=>{
    log({level:'warn',job:'permission',repo,error:String((e as Error)?.message??e).slice(0,200)});
    cache.set(k,{ok:false,until:now()+errorMs});
    return false;
   }).finally(()=>pending.delete(k));
   pending.set(k,p);
   if(cache.size>20000)for(const [x,v] of cache)if(v.until<=now())cache.delete(x);
  }
  return p;
 }

 const api={
  operator,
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
   if(who.kind==='agent'){const t=db.query<{repo:string,number:number},[number]>('SELECT repo,number FROM task WHERE id=?').get(who.task);return !!t&&t.repo.toLowerCase()===repo.toLowerCase()&&t.number===number}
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
  // Asks GitHub about the repositories given (or every active project) for this person.
  async prepare(who:Who,repos?:string[]){
   if(who.kind!=='person'||operator(who))return;
   const list=repos??db.query<{full_name:string},[]>('SELECT full_name FROM projects WHERE active=1 ORDER BY full_name LIMIT 100').all().map(r=>r.full_name);
   await Promise.all([...new Set(list)].map(r=>maintainer(who.login,r)));
  },
  prepareTask:(who:Who,task:number)=>{const repo=repoOf(task);return repo?api.prepare(who,[repo]):Promise.resolve()},
  maintainer,
  forget:()=>cache.clear(),
 };
 return api;
}
export type Access=ReturnType<typeof access>;
