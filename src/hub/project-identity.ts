import type {GitHubApp} from './github-app';
import {keptEvents} from './kept-events';
import {ci,raw,type Rdb,type Where} from './rdb';
import {itemOf,itemRoom,projectRoom} from './room-names';

// A project's fixed key and its current name (ARCHITECTURE.md, Project names). The key is what the hub stores: tasks, items,
// drafts, settings and rooms are kept by it, and it never changes. The current name is what GitHub calls the repository:
// requests, links and the name a node clones use it. People may type either. This is the one place that maps them.
//
// project.identity  subject KEY, private, data {key, name, repository_id?}: from here on the project KEY is called name.
//                   The latest one holds; the names before it still tell the project's own pull requests.
//
// A project with no such event is called what it is stored as, so every answer here is the name that was asked with. It is
// read from the event log alone: nothing here needs GitHub, and a project need not be on it.

export const IDENTITY_TYPE='project.identity';
export type ProjectIdentity={key:string,name:string,repository_id?:number|null};
/** A project as the mapping knows it: names is every name it has had (the key and the current one among them). */
export type KnownProject={key:string,name:string,names:readonly string[],repository_id:number|null};
type Fold={by:ReadonlyMap<string,KnownProject>,called:ReadonlyMap<string,readonly string[]>};

const nameOf=/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const low=(s:string)=>s.toLowerCase();
const same=(a:string,b:string)=>low(a)===low(b);
const parsed=(d:any):ProjectIdentity|null=>d&&typeof d.key==='string'&&typeof d.name==='string'&&nameOf.test(d.key)&&nameOf.test(d.name)
 ?{key:d.key,name:d.name,repository_id:Number.isSafeInteger(d.repository_id)?d.repository_id:null}:null;

// Identity events of the transaction still open: on a database on disk the history shows an event only once its transaction
// committed. They are read while that transaction runs (Rdb.transaction) and never after it: then the history has them, or
// they were undone.
type Open={tx:object,rows:{seq:number,of:ProjectIdentity}[]};
const opened=new WeakMap<Rdb,Open>();
/** Called by the store for each event as it is written (store.ts). */
export function noteIdentity(db:Rdb,e:{seq:number,type:string,data:unknown}){
 const tx=db.transaction,of=e.type===IDENTITY_TYPE?parsed(e.data):null;
 if(!of||!tx)return;
 const had=opened.get(db);
 if(had?.tx===tx)had.rows.push({seq:e.seq,of});else opened.set(db,{tx,rows:[{seq:e.seq,of}]});
}

function fold(rows:readonly ProjectIdentity[]):Fold{
 const by=new Map<string,KnownProject>(),called=new Map<string,string[]>();
 for(const r of rows){
  const had=by.get(low(r.key)),names=had?[...had.names]:[r.key];
  if(!names.some(n=>same(n,r.name)))names.push(r.name);
  by.set(low(r.key),{key:had?.key??r.key,name:r.name,names,repository_id:r.repository_id??had?.repository_id??null});
 }
 for(const p of by.values())called.set(low(p.name),[...called.get(low(p.name))??[],p.key]);
 return {by,called};
}
const none=fold([]);
const folded=new WeakMap<Rdb,{all:readonly ProjectIdentity[],length:number,fold:Fold}>();
function known(db:Rdb):Fold{
 const {all}=keptEvents<ProjectIdentity>(db,IDENTITY_TYPE,[IDENTITY_TYPE],e=>parsed(JSON.parse(e.data)));
 const open=opened.get(db),newest=db.newestEvent;
 const extra=open&&open.tx===db.transaction?open.rows.filter(r=>r.seq>newest).map(r=>r.of):[];
 if(extra.length)return fold([...all,...extra]);
 if(!all.length)return none;
 const had=folded.get(db);
 if(had?.all===all&&had.length===all.length)return had.fold;
 const f=fold(all);
 folded.set(db,{all,length:all.length,fold:f});
 return f;
}

// ---------- key to name ----------

/** The project recorded under this key, or null when none is. */
export const identityOf=(db:Rdb,key:string):KnownProject|null=>known(db).by.get(low(key))??null;
/** What GitHub calls the project now: the key itself, as given, when nothing is recorded. */
export const currentName=(db:Rdb,key:string):string=>{const p=identityOf(db,key);return !p||same(p.name,key)?key:p.name};
/** owner and name apart, as GraphQL and a branch's head filter take them. */
export const ownerAndName=(db:Rdb,key:string)=>{const [owner,name]=currentName(db,key).split('/') as [string,string];return {owner,name}};
/** Whether GitHub's full_name is this project's. */
export const isNamed=(db:Rdb,key:string,fullName:unknown)=>typeof fullName==='string'&&same(fullName,currentName(db,key));
/** The address on GitHub of the project, or of what path names in it (/pull/7). */
export const githubUrl=(db:Rdb,key:string,path='')=>`https://github.com/${currentName(db,key)}${path}`;

/** The app as the hub's own code asks it: a path names the project by its key (/repos/KEY/...), and the request by its current name. */
export function appByKey(db:Rdb,app:GitHubApp):GitHubApp{
 const at=(path:string)=>path.replace(/^\/repos\/([^/?]+\/[^/?]+)/,(_,key:string)=>`/repos/${currentName(db,key)}`);
 const own:Partial<GitHubApp>={
  installationJson:(id,path,max)=>app.installationJson(id,at(path),max),
  installationPost:(id,path,body,max)=>app.installationPost(id,at(path),body,max),
  installationCall:(id,method,path,...rest)=>app.installationCall(id,method,at(path),...rest),
  installationLog:(id,path,...rest)=>app.installationLog!(id,at(path),...rest),
  request:id=>{const read=app.request(id);return (path,accept,max)=>read(at('/repos/'+path).slice('/repos/'.length),accept,max)},
 };
 // What the app does not have (installationLog is optional) it does not get.
 return new Proxy(app,{get:(t,k)=>{const v=Reflect.get(t,k,t);return v!==undefined&&Object.hasOwn(own,k)?own[k as keyof GitHubApp]:typeof v==='function'?v.bind(t):v}});
}

// ---------- a project's own pull requests ----------

const pullUrl=/^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)$/i;
/** Every name the project has had, its key among them: what an address or a reference on GitHub may call it. */
export const namesOf=(db:Rdb,key:string):readonly string[]=>identityOf(db,key)?.names??[key];
/** The pull request an address names, its repo as the project's key where it is one of the project's names. */
export function pullIn(db:Rdb,key:string,url:unknown):{repo:string,number:number}|null{
 const m=typeof url==='string'?pullUrl.exec(url):null;
 return m?{repo:namesOf(db,key).some(n=>same(n,m[1]!))?key:m[1]!,number:Number(m[2])}:null;
}
/** Whether two addresses are one pull request of the project, under any of its names. Anything else is compared as text. */
export function samePull(db:Rdb,key:string,a:unknown,b:unknown):boolean{
 if(typeof a!=='string'||typeof b!=='string')return false;
 if(same(a,b))return true;
 const x=pullIn(db,key,a),y=pullIn(db,key,b);
 return !!x&&!!y&&same(x.repo,y.repo)&&x.number===y.number;
}
/** Whether an address is this project's pull request number. */
export const isPull=(db:Rdb,key:string,number:number,url:unknown)=>{const p=pullIn(db,key,url);return !!p&&same(p.repo,key)&&p.number===number};
// Where another project goes or went by one of the same names, an address alone does not tell whose pull request it is.
const shared=(db:Rdb,key:string)=>{const names=namesOf(db,key);return [...known(db).by.values()].some(p=>!same(p.key,key)&&p.names.some(n=>names.some(x=>same(n,x))))};
/** The addresses of the project's pull request number, lower case: one for every name it has had. */
export const pullUrls=(db:Rdb,key:string,number:number)=>namesOf(db,key).map(n=>low(`https://github.com/${n}/pull/${number}`));
/** The rows (task, draft) whose pull_url is the project's pull request number, under any of its names. */
export function pullWhere(db:Rdb,key:string,number:number):Where{
 const urls=pullUrls(db,key,number);
 return {...urls.length===1?{pull_url:ci(urls[0]!)}:raw('(in (lower pull_url) @pulls)',{pulls:urls}),...shared(db,key)?{repo:ci(key)}:{}};
}
/** What a row of the project key with this pull_url is found by in an index of rows, and what one looks its pull request up by. */
export const pullKeys=(key:string,url:string)=>[low(url),low(`${url} ${key}`)];
export const pullKeysOf=(db:Rdb,key:string,number:number)=>pullUrls(db,key,number).map(u=>shared(db,key)?low(`${u} ${key}`):u);

// ---------- name to key ----------

/** A typed name that cannot be taken: it fits several projects, or none the asker may see. */
export class ProjectNameError extends Error{constructor(readonly code:'invalid'|'not-found',message:string,readonly room=false){super(message)}}
/** Whether the asker may see the project of this key. */
export type Sees=(key:string)=>boolean;

/** The keys of the projects this name fits: its key, or its current name. None known: the name as given. */
export function keysOf(db:Rdb,name:string):string[]{
 const f=known(db),called=f.called.get(low(name))??[];
 if(!called.length)return [name];
 const own=called.find(k=>same(k,name));
 if(own!==undefined)return [name,...called.filter(k=>k!==own)];
 const stored=f.by.has(low(name))||db.exists('projects',{full_name:ci(name)})||db.exists('task',{repo:ci(name)});
 return stored?[name,...called]:[...called];
}
/** The key a name in a text or in GitHub's answer stands for: the name itself where it fits several. */
export const keyNamed=(db:Rdb,name:string)=>{const keys=keysOf(db,name);return keys.length===1?keys[0]!:name};
/** The key of the project a person or an agent named. Refused when the name fits several, naming only those the asker sees. */
export function keyOf(db:Rdb,name:string,sees:Sees):string{
 const keys=keysOf(db,name);
 if(keys.length===1)return keys[0]!;
 const seen=keys.filter(sees).map(k=>{
  const now=currentName(db,k),use=[k,now].find(n=>keysOf(db,n).length===1);
  return {said:same(now,k)?k:`${k} (${now} on GitHub)`,use};
 });
 if(!seen.length)throw new ProjectNameError('not-found',`${name} is not a project on this hub`);
 const use=seen.flatMap(s=>s.use??[]),how=use.length?`name it ${use.join(' or ')}`:'ask the hub\'s operators how to name it';
 throw new ProjectNameError('invalid',seen.length===1?`${name} cannot be used for ${seen[0]!.said}: ${how}`:`${name} fits ${seen.map(s=>s.said).join(' and ')}: ${how}`);
}

const ROOM=/^#(lead\/follow-ups\/)?([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}?)(?:\/(\d{1,15}))?$/;
const ITEM=/^(?:(?:item|checks|hold):)?([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100})#(\d{1,15})$/;
/** The project a typed room, item (OWNER/NAME#N) or name is of, as typed; null for what names none. */
export function projectIn(text:string):string|null{
 if(text.startsWith('#')){
  const m=ROOM.exec(text);
  return m&&(m[1]||!/^(task|lead)\//.test(m[2]!))?m[2]!:null;
 }
 return ITEM.exec(text)?.[1]??(nameOf.test(text)?text:null);
}
/**
 * Names of one request that fit several projects, none of which the asker may see. The request is answered under a name no
 * project has in their place (typedIn gives it), so each method says what it says of an unknown project; answer puts the
 * names as typed back into what it gave or threw.
 */
export class Unseen{
 private readonly names=new Map<string,string>();
 private readonly of=new Map<string,string>();
 /** Whether the request has such a name. */
 get any(){return this.names.size>0}
 standIn(name:string):string{
  let as=this.names.get(name);
  if(as===undefined){
   const [owner,own]=name.split('/') as [string,string],other=`Unseen-${crypto.randomUUID()}`;
   this.names.set(name,as=`${owner}/${other}`);
   // Where the hub shows a name in lower case, it shows the typed one so.
   this.of.set(other,own).set(low(other),low(own));
  }
  return as;
 }
 answer<R>(ask:()=>R):R{
  const thrown=(e:unknown)=>{if(this.of.size&&e instanceof Error)e.message=this.back(e.message);return e};
  let r:R;
  try{r=ask()}catch(e){throw thrown(e)}
  if(!this.of.size)return r;
  return r instanceof Promise?r.then(v=>this.back(v),e=>{throw thrown(e)}) as R:this.back(r);
 }
 private back<T>(v:T):T{
  if(typeof v==='string'){let s:string=v;for(const [other,own] of this.of)s=s.replaceAll(other,()=>own);return s as T}
  if(Array.isArray(v))return v.map(x=>this.back(x)) as T;
  return v&&typeof v==='object'?Object.fromEntries(Object.entries(v).map(([k,x])=>[this.back(k),this.back(x)])) as T:v;
 }
}

/**
 * A typed project name, item (OWNER/NAME#N) or room (#OWNER/NAME, #OWNER/NAME/N), as the hub stores it: by the project's key.
 * With unseen, a name whose projects the asker sees none of is not refused here but stood in for.
 */
export function typed(db:Rdb,text:string,sees:Sees,unseen?:Unseen):string{
 const name=projectIn(text);
 if(name===null)return text;
 let key:string;
 try{key=keyOf(db,name,sees)}
 catch(e){
  if(!(e instanceof ProjectNameError)||e.code!=='not-found')throw e;
  if(unseen)return text.replace(name,unseen.standIn(name));
  // A room that may not be read is refused as one that is not there.
  throw text.startsWith('#')?new ProjectNameError('not-found','No such room',true):e;
 }
 if(key===name)return text;
 const item=itemOf(low(text));
 if(text.startsWith('#'))return item?itemRoom(key,item.number):text.startsWith('#lead/')?low(text.replace(name,key)):projectRoom(key);
 return text.replace(name,key);
}

// The fields of a request that name a project, an item or a room. Text people wrote is never among them, nor is a ref
// beside a repo: that is a branch, a tag or a commit of it.
const NAMING=new Set(['repo','project','room','item','ref','from','to','at','about','until','after']);
/** value with each(text) for every text in a naming field, at any depth; value itself where nothing changes. */
function named<T>(value:T,each:(text:string)=>string,naming=false):T{
 if(typeof value==='string')return (naming?each(value):value) as T;
 if(!value||typeof value!=='object')return value;
 if(Array.isArray(value)){
  const out=value.map(v=>named(v,each,naming));
  return (out.some((v,i)=>v!==value[i])?out:value) as T;
 }
 let out:Record<string,unknown>|null=null;
 for(const [k,v] of Object.entries(value)){
  const now=named(v,each,NAMING.has(k)&&!(k==='ref'&&'repo' in value));
  if(now!==v)(out??={...value as object})[k]=now;
 }
 return (out??value) as T;
}
/** What a person or an agent sent, its projects by their keys. Done once, where a request comes in: what the hub keeps and passes on has keys. */
export const typedIn=<T>(db:Rdb,sent:T,sees:Sees,unseen?:Unseen):T=>known(db).by.size?named(sent,text=>typed(db,text,sees,unseen)):sent;
/** The keys of the projects that the names sent fit several of: what has to be known of the asker before typedIn. */
export function unclear(db:Rdb,sent:unknown):string[]{
 const out=new Set<string>();
 if(known(db).by.size)named(sent,text=>{const name=projectIn(text),keys=name===null?[]:keysOf(db,name);if(keys.length>1)for(const k of keys)out.add(k);return text});
 return [...out];
}
