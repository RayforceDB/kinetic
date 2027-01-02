import {Rdb} from './rdb';
import {deflateSync} from 'node:zlib';
import {createHash,generateKeyPairSync,randomBytes,sign,type KeyObject} from 'node:crypto';
import {authMessage,BUS_PATH,type Message} from '../shared/bus';
import {keyFingerprint} from './device-pair';
import {githubApp} from './github-app';
import {sign as signWebhook} from './github-events';
import {createHub,type Hub,type Options} from './server';
import {createToken} from './tokens';

// Test helpers: a real hub on a random port with an in-memory database, a bus
// client, and a fake GitHub. Node-side integration tests import these too.

export type PairedNode={publicKey:string,privateKey:KeyObject,pin:string,login:string|null,id:number|null,sign:(nonce:string)=>string};
export type BusClient={
 ws:WebSocket,
 hello:Promise<{nonce:string,now:number}>,
 request:(method:string,params?:unknown)=>Promise<any>,
 notify:(method:string,params?:unknown)=>void,
 next:(method:string,timeoutMs?:number)=>Promise<any>,       // the next notification of this method (queued ones first)
 seen:(method:string)=>any[],                                 // notifications received and not yet taken by next()
 close:()=>Promise<void>,
 closed:Promise<{code:number,reason:string}>,
};
export type StartedHub={url:string,origin:string,db:Rdb,hub:Hub,stop:()=>Promise<void>,
 pairNode:(o?:{login?:string|null,id?:number|null,name?:string})=>PairedNode,
 token:(name?:string)=>string,
 connect:(auth?:PairedNode|string|null)=>Promise<BusClient>,
 // A board signed in with GitHub: a session row and its cookie, as /auth/github/callback makes them.
 signIn:(login:string,id:number)=>{cookie:string,csrf:string,sid:string},
 // A board's connection: the cookie and this origin on the upgrade, then auth with the CSRF token.
 board:(session?:{cookie:string,csrf:string}|null,o?:{origin?:string,auth?:boolean})=>Promise<BusClient>,
 webhook:(event:string,payload:unknown,secret?:string)=>Promise<Response>,
 mcp:(token:string,method:string,params?:unknown)=>Promise<any>,
 tool:(token:string,name:string,args?:Record<string,unknown>)=>Promise<any>,
};

const testOrigin='https://hub.test';
let counter=0;

// tls: served over https on a fixed port, with the hub's origin https://localhost:PORT, so a
// browser's board signs in (screenshots).
export async function startHub(opts:Partial<Omit<Options,'db'|'origin'|'verifier'>>&{db?:Rdb,fake?:FakeGitHub,tls?:{port:number,cert:string,key:string}}={}):Promise<StartedHub>{
 const db=opts.db??new Rdb();
 const {fake,tls,...rest}=opts;
 const origin=tls?`https://localhost:${tls.port}`:testOrigin;
 // hub.idle waits a minute here, so tests that count events do not see it; capacity tests set their own.
 // The role catalog only where a test asks for it (catalog: true): the others set up their own roles. The same for
 // the built-in pipeline (rules, autopublish, reviewDelivery: true): the others define the rules they test.
 const hub=createHub({db,origin,verifier:'0'.repeat(64),log:()=>{},webhookSecret:'test-webhook-secret',idle:{delayMs:60_000},catalog:false,rules:false,autopublish:false,reviewDelivery:false,pullRounds:{retryMs:5,recheckMs:60_000},publish:{headMs:20},
  ...fake?{githubApp:githubApp({appId:1,privateKey:fake.key,fetch:fake.fetch})}:{},...rest});
 const server=Bun.serve({hostname:tls?'localhost':'127.0.0.1',port:tls?.port??0,development:false,...tls?{tls:{cert:tls.cert,key:tls.key}}:{},
  fetch:(req,self)=>hub(req,'127.0.0.1',self),websocket:hub.websocket});
 const url=tls?`https://localhost:${tls.port}`:`http://127.0.0.1:${server.port}`;
 const started:StartedHub={url,origin,db,hub,
  async stop(){await hub.stop();await server.stop(true)},
  pairNode(o={}){
   const {publicKey,privateKey}=generateKeyPairSync('ed25519');
   const key=publicKey.export({format:'der',type:'spki'}).toString('base64');
   const n=++counter,login=o.login===undefined?`user${n}`:o.login,id=o.id===undefined?(login?1000+n:null):o.id;
   db.insert('device_pair_keys',{public_key:key,name:o.name??`node ${n}`,approved_at:Date.now(),github_id:id,github_login:login});
   return {publicKey:key,privateKey,pin:keyFingerprint(key),login,id,sign:nonce=>sign(null,Buffer.from(authMessage(nonce)),privateKey).toString('base64')};
  },
  token:(name=`t${++counter}`)=>createToken(db,name),
  signIn(login,id){
   const sid=randomBytes(32).toString('base64url'),csrf=randomBytes(32).toString('base64url');
   db.insert('web_session',{id:createHash('sha256').update(sid).digest('hex'),account:id,login,csrf,created_at:Date.now(),expires_at:Date.now()+3600_000});
   return {cookie:`__Host-kinetic-session=${sid}`,csrf,sid};
  },
  async board(session,o={}){
   const c=busClient(url.replace(/^http/,'ws')+BUS_PATH,{origin:o.origin??origin,...session?{cookie:session.cookie}:{}});
   await c.hello;
   if(session&&o.auth!==false)await c.request('auth',{session:session.csrf});
   return c;
  },
  async connect(auth){
   const c=busClient(url.replace(/^http/,'ws')+BUS_PATH);
   const hello=await c.hello;
   if(typeof auth==='string')await c.request('auth',{token:auth});
   else if(auth)await c.request('auth',{device:auth.publicKey,signature:auth.sign(hello.nonce)});
   return c;
  },
  webhook:(event,payload,secret='test-webhook-secret')=>{
   const body=JSON.stringify(payload);
   return fetch(url+'/github/webhook',{method:'POST',body,headers:{'content-type':'application/json','x-github-event':event,'x-hub-signature-256':signWebhook(secret,body)}});
  },
  async mcp(token,method,params){
   const r=await fetch(url+'/mcp',{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${token}`},body:JSON.stringify({jsonrpc:'2.0',id:++counter,method,params})});
   return r.status===200?(await r.json() as any):{status:r.status};
  },
  async tool(token,name,args={}){
   const r=await started.mcp(token,'tools/call',{name,arguments:args});
   if(r.error)throw Error(r.error.message);
   if(r.result.isError)throw Error(r.result.content[0].text);
   return JSON.parse(r.result.content[0].text);
  },
 };
 return started;
}

// The timers set through the globals from here to restore(), which are real ones: unref, clearing and firing are the runtime's own.
// Trackers nest, and are restored in reverse order. A timer counts whoever sets it: also one that code running since before sets again.
export type TrackedTimer={ms:number,fire:()=>void};
export function trackTimers(){
 const real={setTimeout:globalThis.setTimeout,setInterval:globalThis.setInterval,clearTimeout:globalThis.clearTimeout,clearInterval:globalThis.clearInterval};
 const timers=new Map<unknown,TrackedTimer>();
 const cancel=(t:unknown)=>{timers.delete(t);real.clearTimeout(t as Timer)};
 Object.assign(globalThis,{
  setTimeout(fn:(...a:unknown[])=>void,ms=0,...a:unknown[]){
   const t=real.setTimeout(()=>{timers.delete(t);fn(...a)},ms);
   // fire: what the runtime does when it is due, now.
   timers.set(t,{ms,fire(){cancel(t);fn(...a)}});
   return t;
  },
  setInterval(fn:(...a:unknown[])=>void,ms=0,...a:unknown[]){
   const t=real.setInterval(fn,ms,...a);
   timers.set(t,{ms,fire:()=>fn(...a)});
   return t;
  },
  clearTimeout:cancel,clearInterval:cancel,
 });
 return {
  live:()=>[...timers.values()],
  clear(){for(const t of [...timers.keys()])cancel(t)},
  restore(){Object.assign(globalThis,real)},
 };
}

// The hubs of a test that starts them without startHub: begin() in beforeEach, end() in afterEach, which runs after a failed
// test too. end() stops them all and answers the delays of the timers still live (none, once every hub is stopped);
// whatever it finds, it leaves no timer and the globals as they were, so nothing reaches the next test or file.
export function testHubs(){
 let timers:ReturnType<typeof trackTimers>|undefined;
 const hubs:Hub[]=[];
 return {
  begin(){timers=trackTimers()},
  create(options:Options){const hub=createHub(options);hubs.push(hub);return hub},
  async end(){
   try{
    const failed=(await Promise.allSettled(hubs.splice(0).map(h=>h.stop()))).find(r=>r.status==='rejected');
    if(failed)throw failed.reason;
    return timers!.live().map(t=>t.ms);
   }finally{timers!.clear();timers!.restore()}
  },
 };
}

export function busClient(address:string,headers?:Record<string,string>):BusClient{
 const ws=headers?new WebSocket(address,{headers} as unknown as string[]):new WebSocket(address);
 const pending=new Map<number|string,{resolve:(v:any)=>void,reject:(e:any)=>void}>();
 const queue:Message[]=[],waiters:{method:string,resolve:(v:any)=>void}[]=[];
 let id=0,helloResolve:(v:any)=>void;
 const hello=new Promise<{nonce:string,now:number}>(r=>{helloResolve=r});
 const closed=new Promise<{code:number,reason:string}>(r=>ws.addEventListener('close',e=>r({code:e.code,reason:e.reason})));
 ws.addEventListener('message',e=>{
  const m=JSON.parse(String(e.data));
  if('id' in m&&!('method' in m)){
   const p=pending.get(m.id);pending.delete(m.id);
   if(m.error){const err=Object.assign(Error(m.error.message),{code:m.error.code});p?.reject(err)}else p?.resolve(m.result);
   return;
  }
  if(m.method==='hello'){helloResolve(m.params);return}
  const w=waiters.findIndex(w=>w.method===m.method);
  if(w>=0)waiters.splice(w,1)[0]!.resolve(m.params);else queue.push(m);
 });
 const open=new Promise<void>((resolve,reject)=>{ws.addEventListener('open',()=>resolve());ws.addEventListener('error',()=>reject(Error('WebSocket error')))});
 return {ws,hello,closed,
  async request(method,params){
   await open;
   const n=++id;
   const p=new Promise<any>((resolve,reject)=>pending.set(n,{resolve,reject}));
   ws.send(JSON.stringify({jsonrpc:'2.0',id:n,method,params}));
   return p;
  },
  notify(method,params){void open.then(()=>ws.send(JSON.stringify({jsonrpc:'2.0',method,params})))},
  next(method,timeoutMs=3000){
   const i=queue.findIndex(m=>'method' in m&&m.method===method);
   if(i>=0)return Promise.resolve((queue.splice(i,1)[0] as any).params);
   return new Promise((resolve,reject)=>{
    const w={method,resolve:(v:any)=>{clearTimeout(t);resolve(v)}};
    const t=setTimeout(()=>{waiters.splice(waiters.indexOf(w),1);reject(Error(`No ${method} within ${timeoutMs} ms`))},timeoutMs);
    waiters.push(w);
   });
  },
  seen:method=>queue.filter(m=>'method' in m&&m.method===method).map(m=>(m as any).params),
  async close(){ws.close();await closed},
 };
}

// A fake GitHub API for the App: installations, repositories with files at one
// commit, issues and pull requests with labels, comments, and the git data API.
// allow: the merge methods the repository allows (all by default); required: its default branch's required checks.
export type FakeRepo={id:number,full_name:string,private?:boolean,default_branch?:string,files?:Record<string,string>,head?:string,allow?:{merge?:boolean,squash?:boolean,rebase?:boolean},required?:string[]};
export type FakeItem={number:number,title:string,body?:string,created?:string,updated?:string,labels:string[],user:{id:number,login:string,type?:string},pr?:{head:string,base?:string,baseSha?:string,headRef?:string,draft?:boolean,merged?:boolean,mergeable?:boolean|null,mergeableState?:string,block?:string,mergeSha?:string,updatedAt?:string,commits?:number},state?:'open'|'closed'};
export type FakeFile={filename:string,status:string,additions:number,deletions:number};
export type FakeThread={id:string,isResolved:boolean,isOutdated:boolean,path:string|null,line:number|null,comments:{databaseId:number,body:string,url:string,author:{login:string,__typename:string}|null}[]};
export type FakeGitHub=ReturnType<typeof fakeGitHub>;
let rsaPem:string|null=null;

export function fakeGitHub(){
 const key=rsaPem??=generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({format:'pem',type:'pkcs1'}).toString();
 const installations=new Map<number,FakeRepo[]>();
 const items=new Map<string,FakeItem[]>();
 const labels=new Map<string,string[]>(); // labels created through the API, beside those on items
 const comments=new Map<string,{id:number,body:string,html_url:string}[]>();
 const pulls:{repo:string,number:number,title:string,head:string,base:string,body:string,html_url:string}[]=[];
 const refs=new Map<string,string>();     // repo branch -> commit sha
 const blobs=new Map<string,string>(),trees=new Map<string,{path:string,mode:string,type:'blob',sha:string}[]>(),commits=new Map<string,{tree:string,parents:string[],message:string,date?:string,author?:{login:string,type:string,id?:number}|null,verified?:boolean,
  // git's own author and committer of a commit (GitHub's git commit API); by default named after author's login.
  git?:{author?:{name:string,email:string,date?:string},committer?:{name:string,email:string,date?:string}}}>();
 const binaries=new Map<string,Buffer>();   // blobs posted as base64: sha -> bytes
 const calls:string[]=[];
 // Those of calls that may change something on GitHub: not a GET, a token request, or a GraphQL document known to only
 // read (it starts with query and names no mutation, even in a comment). Any other document counts, so a mistake shows.
 const writes:string[]=[];
 const readOnly=(document:unknown)=>typeof document==='string'&&/^\s*query\b/.test(document)&&!/\bmutation\b/.test(document);
 // Directories of a commit's tree, as non-recursive tree reads name them: sha -> the root tree and the directory's path.
 const subtrees=new Map<string,{root:string,prefix:string}>();
 // recursiveTreeBytes: a recursive tree read answers this many bytes (a repository too large for one response).
 // fail: the next `times` calls whose "METHOD /path?query" starts with `call` answer `status`.
 const limits:{recursiveTreeBytes?:number,fail?:{call:string,status:number,times:number}}={};
 // A barrier: the next call whose "METHOD /path?query" starts with `call` waits until released; `reached`
 // resolves when it arrives. One call per hold: a later one passes unless held again.
 const holds:{call:string,arrive:()=>void,wait:Promise<void>}[]=[];
 function hold(call:string){
  let arrive!:()=>void,release!:()=>void;
  const reached=new Promise<void>(r=>{arrive=r}),wait=new Promise<void>(r=>{release=r});
  holds.push({call,arrive,wait});
  return {reached,release};
 }
 // A pull request's changed files and reviews ('owner/repo#N'); check runs and commit statuses per commit sha.
 const files=new Map<string,FakeFile[]>(),reviews=new Map<string,{id:number,user:{login:string,type?:string},state:string,body:string,submitted_at:string,commit_id?:string,html_url?:string}[]>();
 const evidence=new Map<string,unknown>(),checkTargets:string[]=[];
 const checkRuns=new Map<string,{head_sha?:string,name:string,status:string,conclusion:string|null,id?:number,app?:{slug:string},check_suite?:{id:number},output?:{title?:string,summary?:string,text?:string}}[]>(),statuses=new Map<string,{context:string,state:string,description?:string}[]>();
 // The check suites per commit sha (a workflow that failed to start: a suite with conclusion startup_failure and no check run).
 const checkSuites=new Map<string,{id:number,status:string,conclusion:string|null,app?:{slug:string}}[]>();
 // REST review comments in creation order, independent of the GraphQL thread fixture.
 const inlineComments=new Map<string,Record<string,unknown>[]>();
 // A pull request's review threads ('owner/repo#N'), as GraphQL gives them; replies posted through REST land in them.
 // An Actions job's log by job id (served through a redirect, as GitHub does); actions.denied: the App lacks actions: read.
 // actions.onRerun: what GitHub does once it accepted a re-run (a new attempt: the job queued again, the jobs that need it gone).
 // actions.refuse: GitHub's refusal of one job's re-run ({status, message}), else null. actions.jobList: the list of a run's
 // latest attempt's jobs as GitHub gives it now (another attempt started since), else the jobs of the run as set.
 const threads=new Map<string,FakeThread[]>(),jobLogs=new Map<number,string>(),
  actions:{denied:boolean,rerunDenied:boolean,onRerun?:(job:number)=>void,refuse?:(job:number)=>{status:number,message:string}|null,hiddenJobs?:number,
  jobList?:(run:number)=>{total_count:number,jobs:unknown[]}|undefined}={denied:false,rerunDenied:false};
 // A check run's annotations by its id, an Actions job's record (runner_name, steps, the run it is in) by id, an Actions
 // workflow run's record by id, and the jobs re-run (POST .../rerun).
 // The Actions runs whose failed jobs were re-run (POST .../rerun-failed-jobs), and the jobs of an attempt a re-run left behind.
 const annotations=new Map<number,{annotation_level:string,message:string}[]>(),jobs=new Map<number,{status:string,conclusion:string|null,runner_name:string|null,steps:unknown[],run_id?:number}>(),reruns:number[]=[];
 const runReruns:number[]=[],staleJobs=new Set<number>();
 const actionRuns=new Map<number,{status:string,conclusion:string|null,workflow_id?:number}>();
 // An issue's timeline events ('owner/repo#N'); GraphQL's reviewDecision and mergeStateStatus of a pull request ('owner/repo#N'),
 // and the head it answers for (headRefOid, when the query asks; by default the pull request's own).
 const timelines=new Map<string,unknown[]>(),graphql=new Map<string,{reviewDecision?:string|null,mergeStateStatus?:string|null,headRefOid?:string}>();
 // GitHub's merge queue: its entries by pull request ('owner/repo#N'), and what a request to enqueue meets: denied (the App may not),
 // or lost (it is queued, the answer never comes).
 const queue={entries:new Map<string,{position:number,state:string}>(),denied:false,lost:false};
 // Collaborator permissions: 'owner/repo login' (lowercase) -> admin, maintain, write, triage or read.
 const permissions=new Map<string,string>();
 // The account id a login (lowercase) has, as the permission's user names it; none said for the others.
 const accounts=new Map<string,number>();
 const sha1=(s:string)=>createHash('sha1').update(s).digest('hex');
 const json=(v:unknown,status=200)=>Response.json(v,{status});
 const repoOf=(name:string)=>[...installations.values()].flat().find(r=>r.full_name.toLowerCase()===name.toLowerCase());
 function addRepo(installation:number,r:FakeRepo){
  const files=r.files??{'README.md':'# Project\n'};
  const entries=Object.entries(files).map(([path,content])=>{const s=gitBlobId(Buffer.from(content));blobs.set(s,content);return {path,mode:'100644',type:'blob' as const,sha:s}});
  const tree=sha1('tree '+JSON.stringify(entries));trees.set(tree,entries);
  const head=r.head??sha1('commit '+r.full_name);commits.set(head,{tree,parents:[],message:'initial'});
  refs.set(`${r.full_name} ${r.default_branch??'main'}`,head);
  installations.set(installation,[...installations.get(installation)??[],{private:false,default_branch:'main',...r,head}]);
  items.set(r.full_name,items.get(r.full_name)??[]);
  return head;
 }
 // Whether commit a is b or one of b's ancestors.
 const ancestor=(a:string,b:string)=>{
  const todo=[b],seen=new Set<string>();
  while(todo.length){const c=todo.pop()!;if(c===a)return true;if(seen.has(c))continue;seen.add(c);todo.push(...commits.get(c)?.parents??[])}
  return false;
 };
 const page=(all:unknown[],url:URL)=>{const p=Number(url.searchParams.get('page')??1),n=Number(url.searchParams.get('per_page')??30);return all.slice((p-1)*n,p*n)};
 const fetcher=(async(input:string,init:RequestInit={})=>{
  const url=new URL(String(input)),method=init.method??'GET',path=url.pathname;
  const body=init.body?JSON.parse(String(init.body)):undefined;
  calls.push(`${method} ${path}${url.search}`);
  if(method!=='GET'&&!path.endsWith('/access_tokens')&&!(method==='POST'&&path==='/graphql'&&readOnly(body?.query)))writes.push(`${method} ${path}${url.search}`);
  // Let a test pause or fail the mutation without intercepting background PR queries.
  const updateRefs=path==='/graphql'&&method==='POST'&&String(body?.query).includes('updateRefs');
  const request=`${method} ${path}${url.search}${updateRefs?' updateRefs':''}`;
  const held=holds.findIndex(h=>request.startsWith(h.call));
  if(held>=0){const h=holds.splice(held,1)[0]!;h.arrive();await h.wait}
  if(limits.fail&&limits.fail.times>0&&request.startsWith(limits.fail.call)){limits.fail.times--;return json({message:'Server Error'},limits.fail.status)}
  let m:RegExpExecArray|null;
  if((m=/^\/app\/installations\/(\d+)\/access_tokens$/.exec(path)))return json({token:'ghs_'+m[1],expires_at:new Date(Date.now()+3600_000).toISOString()},201);
  if(path==='/app')return json({id:1,slug:'kinetic',name:'Kinetic'});
  if(path==='/app/installations')return json(page([...installations.keys()].map(id=>({id})),url));
  if(path==='/installation/repositories'){
   const id=Number(String((init.headers as Record<string,string>).Authorization).replace('token ghs_',''));
   const all=installations.get(id)??[];
   return json({total_count:all.length,repositories:page(all.map(r=>({id:r.id,full_name:r.full_name,private:!!r.private})),url)});
  }
  if(url.host==='logs.test'){const m=/^\/jobs\/(\d+)$/.exec(path),t=m&&jobLogs.get(Number(m[1]));return t!==undefined&&t!==null?new Response(t,{headers:{'content-type':'text/plain'}}):new Response('gone',{status:404})}
  if(updateRefs){
   const {repositoryId,refUpdates}=body.variables.input,update=refUpdates[0];
   const branch=update.name.replace(/^refs\/heads\//,''),key=`${repositoryId} ${branch}`,was=refs.get(key);
   if(!was||was!==update.beforeOid||!commits.has(update.afterOid)||!ancestor(was,update.afterOid))
    return json({errors:[{message:'Reference update failed'}]});
   refs.set(key,update.afterOid);
   for(const i of items.get(repositoryId)??[])if(i.pr?.headRef===branch&&i.pr)i.pr.head=update.afterOid;
   return json({data:{updateRefs:{clientMutationId:null}}});
  }
  if(path==='/graphql'&&method==='POST'&&String(body?.query).includes('resolveReviewThread')){
   const t=[...threads.values()].flat().find(t=>t.id===body.variables?.thread);
   if(!t)return json({errors:[{message:'Could not resolve to a node'}]});
   t.isResolved=true;
   return json({data:{resolveReviewThread:{thread:{id:t.id,isResolved:true}}}});
  }
  if(path==='/graphql'&&method==='POST'&&String(body?.query).includes('reviewThreads')){
   const v=body?.variables??{},all=threads.get(`${v.owner}/${v.name}#${v.number}`)??[];
   return json({data:{repository:{pullRequest:{reviewThreads:{nodes:all.map(t=>({...t,comments:{nodes:t.comments}}))}}}}});
  }
  if(path==='/graphql'&&method==='POST'&&String(body?.query).includes('query ChecksTarget')){
   const v=body.variables,name=`${v.owner}/${v.name}`,repo=repoOf(name),pr=items.get(name)?.find(i=>i.number===v.number)?.pr;
   checkTargets.push(v.merge);
   if(!repo||!pr)return json({message:'Not Found'},404);
   const base=pr.base??repo.default_branch??'main',commit=commits.get(v.merge);
   return json({data:{repository:{databaseId:repo.id,
    pullRequest:{headRefOid:pr.head,baseRefName:base,baseRef:{target:{oid:refs.get(`${name} ${base}`)}},changedFiles:files.get(`${name}#${v.number}`)?.length??0},
    object:commit?{oid:v.merge,parents:{nodes:commit.parents.map(oid=>({oid}))}}:null}}});
  }
  if(path==='/graphql'&&method==='POST'&&String(body?.query).includes('enqueuePullRequest')){
   const {pullRequestId:id,expectedHeadOid:head}=body.variables.input,[name,n]=String(id).split('#'),pr=items.get(name!)?.find(i=>i.number===Number(n))?.pr;
   if(queue.denied)return json({data:{enqueuePullRequest:null},errors:[{type:'FORBIDDEN',message:'Resource not accessible by integration'}]});
   if(pr?.head!==head)return json({data:{enqueuePullRequest:null},errors:[{type:'UNPROCESSABLE',message:'Head oid does not match'}]});
   const entry={position:queue.entries.size+1,state:'QUEUED'};
   queue.entries.set(String(id),entry);
   if(queue.lost)throw Error('socket closed');
   return json({data:{enqueuePullRequest:{mergeQueueEntry:entry}}});
  }
  if(path==='/graphql'&&method==='POST'&&String(body?.query).includes('{id headRefOid mergeQueueEntry')){
   const v=body.variables,id=`${v.owner}/${v.name}#${v.number}`,pr=items.get(`${v.owner}/${v.name}`)?.find(i=>i.number===v.number)?.pr;
   return json({data:{repository:{pullRequest:{id,headRefOid:pr?.head,mergeQueueEntry:queue.entries.get(id)??null}}}});
  }
  if(path==='/graphql'&&method==='POST'){
   const v=body?.variables??{},pr=graphql.get(`${v.owner}/${v.name}#${v.number}`);
   const at=pr?.headRefOid??items.get(`${v.owner}/${v.name}`)?.find(i=>i.number===v.number)?.pr?.head;
   return pr?json({data:{repository:{pullRequest:{reviewDecision:pr.reviewDecision??null,mergeStateStatus:pr.mergeStateStatus??null,...String(body?.query).includes('headRefOid')?{headRefOid:at}:{},...String(body?.query).includes('mergeQueueEntry')?{mergeQueueEntry:queue.denied?null:queue.entries.get(`${v.owner}/${v.name}#${v.number}`)??null}:{}}}},...queue.denied&&String(body?.query).includes('mergeQueueEntry')?{errors:[{type:'FORBIDDEN',path:['repository','pullRequest','mergeQueueEntry'],message:'Resource not accessible by integration'}]}:{}}):json({message:'Not Found'},404);
  }
  if(!(m=/^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(path)))return json({message:'Not Found'},404);
  const repo=repoOf(m[1]!),rest=m[2]??'';
  if(!repo)return json({message:'Not Found'},404);
  const name=repo.full_name,list=items.get(name)!;
  if(method==='GET'&&evidence.has(rest))return json(evidence.get(rest));
  if(rest==='')return json({id:repo.id,full_name:name,private:!!repo.private,default_branch:repo.default_branch??'main',
   allow_merge_commit:repo.allow?.merge!==false,allow_squash_merge:repo.allow?.squash!==false,allow_rebase_merge:repo.allow?.rebase!==false});
  if((m=/^\/branches\/(.+)$/.exec(rest))&&method==='GET'){
   if(!refs.has(`${name} ${m[1]}`))return json({message:'Branch not found'},404);
   const req=m[1]===(repo.default_branch??'main')?repo.required:undefined;
   return json({name:m[1],protected:!!req,protection:{enabled:!!req,required_status_checks:req?{enforcement_level:'everyone',contexts:req,checks:req.map(context=>({context,app_id:null}))}:null}});
  }
  // Merging, closing and reopening, reviewing, setting labels, updating a branch, deleting a branch.
  if((m=/^\/pulls\/(\d+)\/(merge|update-branch|reviews)$/.exec(rest))&&method!=='GET'){
   const i=list.find(i=>i.number===Number(m![1])&&i.pr);
   if(!i)return json({message:'Not Found'},404);
   if(m[2]==='reviews'){
    if(i.user.login==='kinetic[bot]'&&body.event==='APPROVE')return json({message:'Unprocessable Entity',errors:['Can not approve your own pull request']},422);
    if(body.event!=='APPROVE'&&!body.body)return json({message:'Unprocessable Entity',errors:['Review body is required']},422);
    const k=`${name}#${i.number}`,all=reviews.get(k)??[],state={APPROVE:'APPROVED',REQUEST_CHANGES:'CHANGES_REQUESTED',COMMENT:'COMMENTED'}[String(body.event)]??'PENDING';
    const r={id:all.length+1,user:{login:'kinetic[bot]'},state,body:body.body??'',submitted_at:'2026-12-02T00:00:00Z'};
    reviews.set(k,[...all,r]);
    return json({...r,html_url:`https://github.com/${name}/pull/${i.number}#pullrequestreview-${r.id}`});
   }
   if(m[2]==='update-branch'){
    if(body?.expected_head_sha&&body.expected_head_sha!==i.pr!.head)return json({message:'expected head sha didn\'t match current head ref.'},422);
    if(i.pr!.mergeable===false)return json({message:'merge conflict between base and head'},422);
    return json({message:'Updating pull request branch.',url:`https://github.com/${name}/pull/${i.number}`},202);
   }
   if((i.state??'open')!=='open')return json({message:'Pull Request is not mergeable'},405);
   if(body?.sha&&body.sha!==i.pr!.head)return json({message:'Head branch was modified. Review and try the merge again.'},409);
   const way=String(body?.merge_method??'merge') as 'merge'|'squash'|'rebase';
   if(repo.allow?.[way]===false)return json({message:`${way==='merge'?'Merge commits':way==='squash'?'Squash merges':'Rebase merges'} are not allowed on this repository.`},405);
   if(i.pr!.block)return json({message:i.pr!.block},405);
   if(i.pr!.mergeable===false)return json({message:'Pull Request is not mergeable'},405);
   const sha=i.pr!.mergeSha??sha1('merge '+name+i.number);
   i.pr!.merged=true;i.state='closed';
   return json({sha,merged:true,message:'Pull Request successfully merged'});
  }
  if((m=/^\/(pulls|issues)\/(\d+)$/.exec(rest))&&method==='PATCH'){
   const i=list.find(i=>i.number===Number(m![2])&&(m![1]==='issues'||i.pr));
   if(!i)return json({message:'Not Found'},404);
   if(body.state==='open'&&i.pr?.merged)return json({message:'Validation Failed',errors:[{message:'state cannot be changed. The pull request has already been merged.'}]},422);
   if(body.state)i.state=body.state;
   return json({number:i.number,state:i.state??'open'});
  }
  if((m=/^\/issues\/(\d+)\/labels$/.exec(rest))&&method==='PUT'){
   const i=list.find(i=>i.number===Number(m![1]));
   if(!i)return json({message:'Not Found'},404);
   i.labels=[...body.labels];
   return json(i.labels.map(n=>({name:n})));
  }
  if((m=/^\/git\/refs\/heads\/(.+)$/.exec(rest))&&method==='DELETE'){
   if(!refs.delete(`${name} ${m[1]}`))return json({message:'Reference does not exist'},422);
   return new Response(null,{status:204});
  }
  if(rest==='/labels'&&method==='POST'){
   const have=new Set([...list.flatMap(i=>i.labels),...labels.get(name)??[]].map(n=>n.toLowerCase()));
   if(have.has(String(body.name).toLowerCase()))return json({message:'Validation Failed',errors:[{code:'already_exists'}]},422);
   labels.set(name,[...labels.get(name)??[],String(body.name)]);return json({name:body.name,color:body.color,description:body.description},201);
  }
  // Deleting a label definition takes it off every item, as GitHub does.
  if((m=/^\/labels\/([^/]+)$/.exec(rest))&&method==='DELETE'){
   const l=decodeURIComponent(m[1]!).toLowerCase();
   const had=[...list.flatMap(i=>i.labels),...labels.get(name)??[]].some(n=>n.toLowerCase()===l);
   if(!had)return json({message:'Not Found'},404);
   for(const i of list)i.labels=i.labels.filter(n=>n.toLowerCase()!==l);
   labels.set(name,(labels.get(name)??[]).filter(n=>n.toLowerCase()!==l));
   return new Response(null,{status:204});
  }
  if(rest==='/labels')return json(page([...new Set([...list.flatMap(i=>i.labels),...labels.get(name)??[]])].map(n=>({name:n})),url));
  if((m=/^\/collaborators\/([^/]+)\/permission$/.exec(rest))){
   const role=permissions.get(`${name.toLowerCase()} ${m[1]!.toLowerCase()}`);
   if(!role)return json({message:'Not Found'},404);
   return json({permission:role==='maintain'?'write':role==='triage'?'read':role,role_name:role,user:{login:m[1],...accounts.has(m[1]!.toLowerCase())?{id:accounts.get(m[1]!.toLowerCase())}:{}}});
  }
  // A new issue (a finding filed): the next number past every item's.
  if(rest==='/issues'&&method==='POST'){
   const number=Math.max(0,...list.map(i=>i.number),...pulls.filter(p=>p.repo===name).map(p=>p.number))+1;
   list.push({number,title:String(body.title),body:String(body.body??''),labels:[],user:{id:1,login:'kinetic[bot]'}});
   return json({number,title:body.title,html_url:`https://github.com/${name}/issues/${number}`},201);
  }
  if(rest==='/issues'){
   const label=url.searchParams.get('labels'),state=url.searchParams.get('state')??'open';
   const found=list.filter(i=>(state==='all'||(i.state??'open')===state)&&(!label||i.labels.includes(label)));
   return json(page(found.map(i=>({number:i.number,title:i.title,body:i.body??null,state:i.state??'open',labels:i.labels.map(n=>({name:n})),user:i.user,...i.pr?{pull_request:{},draft:!!i.pr.draft}:{},
    html_url:`https://github.com/${name}/${i.pr?'pull':'issues'}/${i.number}`,...i.created?{created_at:i.created}:{},updated_at:i.updated??i.pr?.updatedAt??'2026-12-01T00:00:00Z',comments:(comments.get(`${name}#${i.number}`)??[]).length})),url));
  }
  // An item's labels: read, add, remove.
  if((m=/^\/issues\/(\d+)(\/labels(?:\/(.+))?)?$/.exec(rest))){
   const i=list.find(i=>i.number===Number(m![1]));
   if(!i)return json({message:'Not Found'},404);
   const named=()=>i.labels.map(n=>({name:n}));
   if(!m[2]&&method==='GET')return json({number:i.number,title:i.title,body:i.body??null,state:i.state??'open',labels:named(),user:i.user,...i.pr?{pull_request:{html_url:`https://github.com/${name}/pull/${i.number}`,merged_at:i.pr.merged?'2026-12-02T00:00:00Z':null}}:{},
    html_url:`https://github.com/${name}/${i.pr?'pull':'issues'}/${i.number}`,comments:(comments.get(`${name}#${i.number}`)??[]).length,created_at:'2026-11-30T00:00:00Z',updated_at:i.updated??'2026-12-01T00:00:00Z'});
   if(m[2]&&!m[3]&&method==='POST'){for(const l of body.labels)if(!i.labels.includes(l))i.labels.push(l);return json(named())}
   if(m[3]&&method==='DELETE'){const l=decodeURIComponent(m[3]);if(!i.labels.includes(l))return json({message:'Label does not exist'},404);i.labels=i.labels.filter(x=>x!==l);return json(named())}
  }
  if((m=/^\/pulls\/(\d+)\/comments\/(\d+)\/replies$/.exec(rest))&&method==='POST'){
   const t=(threads.get(`${name}#${m[1]}`)??[]).find(t=>t.comments[0]?.databaseId===Number(m![2]));
   if(!t)return json({message:'Not Found'},404);
   const id=9000+[...threads.values()].flat().reduce((n,t)=>n+t.comments.length,0);
   const c={databaseId:id,body:String(body.body),url:`https://github.com/${name}/pull/${m[1]}#discussion_r${id}`,author:{login:'kinetic[bot]',__typename:'Bot'}};
   t.comments.push(c);
   return json({id,body:c.body,html_url:c.url,in_reply_to_id:Number(m[2])},201);
  }
  if((m=/^\/check-runs\/(\d+)\/annotations$/.exec(rest))&&method==='GET')return json(annotations.get(Number(m[1]))??[]);
  if((m=/^\/actions\/jobs\/(\d+)$/.exec(rest))&&method==='GET'){const j=jobs.get(Number(m[1]));return j?json({id:Number(m[1]),...j}):json({message:'Not Found'},404)}
  if((m=/^\/actions\/runs\/(\d+)$/.exec(rest))&&method==='GET'){const r=actionRuns.get(Number(m[1]));return r?json({id:Number(m[1]),...r}):json({message:'Not Found'},404)}
  if((m=/^\/actions\/jobs\/(\d+)\/rerun$/.exec(rest))&&method==='POST'){
   if(actions.rerunDenied)return json({message:'Resource not accessible by integration'},403);
   const id=Number(m[1]),no=actions.refuse?.(id);
   if(no)return json({message:no.message},no.status);
   // As GitHub does: a re-run starts a new attempt of the job's run, and the other jobs of the attempt before can no longer be re-run.
   if(staleJobs.has(id))return json({message:'Only jobs from the current attempt can be re-run'},403);
   const run=jobs.get(id)?.run_id;
   if(run!==undefined)for(const [j,x] of jobs)if(j!==id&&x.run_id===run)staleJobs.add(j);
   reruns.push(id);actions.onRerun?.(id);return json({},201);
  }
  // The jobs of a run's latest attempt; actions.hiddenJobs: as many more that GitHub counts in total_count but leaves to a next page.
  if((m=/^\/actions\/runs\/(\d+)\/jobs$/.exec(rest))&&method==='GET'){
   const run=Number(m[1]),given=actions.jobList?.(run);
   if(given)return json(given);
   const listed=[...jobs].filter(([j,x])=>x.run_id===run&&!staleJobs.has(j)).map(([id,x])=>({id,...x}));
   return json({total_count:listed.length+(actions.hiddenJobs??0),jobs:listed});
  }
  if((m=/^\/actions\/runs\/(\d+)\/rerun-failed-jobs$/.exec(rest))&&method==='POST'){
   if(actions.rerunDenied)return json({message:'Resource not accessible by integration'},403);
   const run=Number(m[1]);
   runReruns.push(run);
   for(const [j,x] of jobs)if(x.run_id===run){staleJobs.add(j);if(x.conclusion!=='success')actions.onRerun?.(j)}
   return json({},201);
  }
  if((m=/^\/actions\/jobs\/(\d+)\/logs$/.exec(rest))&&method==='GET'){
   if(actions.denied)return json({message:'Resource not accessible by integration'},403);
   if(!jobLogs.has(Number(m[1])))return json({message:'Not Found'},404);
   return new Response(null,{status:302,headers:{location:`https://logs.test/jobs/${m[1]}`}});
  }
  // A pull request's commits, oldest first: those of its head not on its base (first parents), as GitHub lists them
  // (author: the account that wrote it; verification: whether GitHub verified its signature).
  if((m=/^\/pulls\/(\d+)\/commits$/.exec(rest))&&method==='GET'){
   const i=list.find(i=>i.number===Number(m![1])&&i.pr);
   if(!i)return json({message:'Not Found'},404);
   return json(page(pullCommits(repo,i).map(sha=>{const c=commits.get(sha)!;return {sha,parents:c.parents.map(sha=>({sha})),author:c.author??null,
    commit:{message:c.message,author:{name:c.author?.login??'someone',email:'x@example.com'},verification:{verified:c.verified===true,reason:c.verified?'valid':'unsigned'}}}}),url));
  }
  if((m=/^\/pulls\/(\d+)\/comments$/.exec(rest))&&method==='GET'){
   const all=inlineComments.get(`${name}#${m[1]}`)??[];
   return json(page(url.searchParams.get('direction')==='desc'?[...all].reverse():all,url));
  }
  if((m=/^\/pulls\/(\d+)\/reviews\/(\d+)$/.exec(rest))&&method==='GET'){
   const r=(reviews.get(`${name}#${m[1]}`)??[]).find(r=>r.id===Number(m![2]));
   return r?json(r):json({message:'Not Found'},404);
  }
  if((m=/^\/pulls\/(\d+)\/(files|reviews)$/.exec(rest))){
   const all=(m[2]==='files'?files:reviews).get(`${name}#${m[1]}`)??[];
   return json(page(all,url));
  }
  if((m=/^\/commits\/([0-9a-f]{40})\/check-suites$/.exec(rest))&&method==='GET'){const all=checkSuites.get(m[1]!)??[];return json({total_count:all.length,check_suites:all})}
  if((m=/^\/commits\/([0-9a-f]{40})\/(check-runs|status|pulls)$/.exec(rest))){
   if(m[2]==='check-runs'){const runs=checkRuns.get(m[1]!)??[];return json({total_count:runs.length,check_runs:runs.map(r=>({head_sha:m![1],...r,html_url:`https://github.com/${name}/runs/1`}))})}
   if(m[2]==='status'){const all=statuses.get(m[1]!)??[];return json({sha:m[1],total_count:all.length,state:all.some(s=>s.state!=='success')?'failure':'success',statuses:all.map(s=>({...s,target_url:'https://ci.example/1'}))})}
   return json(list.filter(i=>i.pr?.head===m![1]).map(i=>({number:i.number,state:i.state??'open'})));
  }
  if((m=/^\/pulls\/(\d+)$/.exec(rest))){
   const i=list.find(i=>i.number===Number(m![1])&&i.pr);
   if(!i)return json({message:'Not Found'},404);
   return json(pullJson(repo,i));
  }
  if(rest==='/pulls'&&method==='GET'){
   const head=url.searchParams.get('head')?.split(':')[1];
   return json([...pulls.filter(p=>p.repo===name&&p.head===head).map(p=>({number:p.number,html_url:p.html_url,state:'open',merged_at:null,body:p.body,user:{id:99,login:'kinetic[bot]',type:'Bot'},head:{ref:p.head,sha:refs.get(`${name} ${p.head}`)},base:{ref:p.base}})),
    ...list.filter(i=>i.pr&&(i.pr.headRef??'feature')===head).map(i=>({...pullJson(repo,i),merged_at:i.pr!.merged?i.pr!.updatedAt??'2026-12-02T00:00:00Z':null}))]);
  }
  if(rest==='/pulls'&&method==='POST'){
   const number=1000+pulls.length,html_url=`https://github.com/${name}/pull/${number}`;
   pulls.push({repo:name,number,title:body.title,head:body.head,base:body.base,body:body.body,html_url});
   return json({number,html_url},201);
  }
  if((m=/^\/commits\/(.+)$/.exec(rest))){
   const sha=commits.has(m[1]!)?m[1]!:refs.get(`${name} ${m[1]}`);
   const c=sha&&commits.get(sha);
   return c?json({sha,commit:{tree:{sha:c.tree},message:c.message,...c.date?{committer:{date:c.date}}:{}}}):json({message:'Not Found'},404);
  }
  if((m=/^\/git\/trees\/([0-9a-f]+)$/.exec(rest))){
   // Recursive: the whole tree, flat (as large as the repository); otherwise one directory, its subdirectories as trees.
   if(url.searchParams.get('recursive')){
    if(limits.recursiveTreeBytes)return new Response(JSON.stringify({sha:m[1],tree:[],pad:'x'.repeat(limits.recursiveTreeBytes)}),{headers:{'content-type':'application/json'}});
    const t=trees.get(m[1]!);return t?json({sha:m[1],tree:t,truncated:false}):json({message:'Not Found'},404);
   }
   const at=subtrees.get(m[1]!)??(trees.has(m[1]!)?{root:m[1]!,prefix:''}:null);
   if(!at)return json({message:'Not Found'},404);
   const out=new Map<string,{path:string,mode:string,type:string,sha:string}>();
   for(const e of trees.get(at.root)!){
    if(!e.path.startsWith(at.prefix))continue;
    const name=e.path.slice(at.prefix.length),slash=name.indexOf('/');
    if(slash<0){out.set(name,{...e,path:name});continue}
    const dir=name.slice(0,slash),sub=sha1(`subtree ${at.root} ${at.prefix}${dir}/`);
    subtrees.set(sub,{root:at.root,prefix:`${at.prefix}${dir}/`});
    out.set(dir,{path:dir,mode:'040000',type:'tree',sha:sub});
   }
   return json({sha:m[1],tree:[...out.values()],truncated:false});
  }
  if((m=/^\/git\/commits\/([0-9a-f]{40})$/.exec(rest))&&method==='GET'){
   const c=commits.get(m[1]!);
   if(!c)return json({message:'Not Found'},404);
   const who=(x?:{name:string,email:string,date?:string})=>({name:x?.name??c.author?.login??'someone',email:x?.email??`${c.author?.login??'someone'}@example.com`,date:x?.date??c.date??'2026-01-01T00:00:00Z'});
   return json({sha:m[1],tree:{sha:c.tree},parents:c.parents.map(sha=>({sha})),message:c.message,author:who(c.git?.author),committer:who(c.git?.committer),html_url:`https://github.com/${name}/commit/${m[1]}`});
  }
  if((m=/^\/git\/blobs\/([0-9a-f]+)$/.exec(rest))){const b=binaries.get(m[1]!)??blobs.get(m[1]!);return b!==undefined?json({sha:m[1],content:Buffer.from(b).toString('base64'),encoding:'base64'}):json({message:'Not Found'},404)}
  // Tree comparisons use Git blob IDs for both text and binary files.
  if(rest==='/git/blobs'&&method==='POST'&&body.encoding==='base64'){
   const bytes=Buffer.from(body.content,'base64'),s=gitBlobId(bytes);
   binaries.set(s,bytes);return json({sha:s},201);
  }
  if(rest==='/git/blobs'&&method==='POST'){const s=gitBlobId(Buffer.from(body.content));blobs.set(s,body.content);return json({sha:s},201)}
  if(rest==='/git/trees'&&method==='POST'){
   const base=new Map((trees.get(body.base_tree)??[]).map(e=>[e.path,e]));
   for(const e of body.tree){if(e.sha===null)base.delete(e.path);else base.set(e.path,{path:e.path,mode:e.mode,type:'blob',sha:e.sha})}
   const entries=[...base.values()],s=sha1('tree '+JSON.stringify(entries));trees.set(s,entries);
   return json({sha:s},201);
  }
  if(rest==='/git/commits'&&method==='POST'){
   let s=sha1('commit '+JSON.stringify(body));
   // With explicit signatures, use Git itself so tests can look up an object after losing the response.
   if(body.author&&body.committer){
    const who=(p:{name:string,email:string,date:string})=>`${p.name} <${p.email}> ${Date.parse(p.date)/1000} +0000`;
    const lines=['tree '+body.tree,...body.parents.map((p:string)=>'parent '+p),'author '+who(body.author),'committer '+who(body.committer),'',body.message];
    const git=Bun.spawnSync(['git','hash-object','-t','commit','--stdin'],{stdin:Buffer.from(lines.join('\n'))});
    if(!git.success)throw Error(git.stderr.toString());
    s=git.stdout.toString().trim();
   }
   commits.set(s,{tree:body.tree,parents:body.parents,message:body.message,author:{login:'kinetic[bot]',type:'Bot',id:99},verified:!body.author&&!body.committer});
   return json({sha:s},201);
  }
  if(rest==='/git/refs'&&method==='POST'){refs.set(`${name} ${String(body.ref).replace('refs/heads/','')}`,body.sha);return json({ref:body.ref},201)}
  // Moving a branch: only forward unless forced (GitHub: 422 "Update is not a fast forward"); a pull
  // request on that branch moves with it.
  if((m=/^\/git\/refs\/heads\/(.+)$/.exec(rest))&&method==='PATCH'){
   const k=`${name} ${m[1]}`,was=refs.get(k);
   if(!was)return json({message:'Reference does not exist'},422);
   if(!commits.has(body.sha))return json({message:'Object does not exist'},422);
   if(body.force!==true&&!ancestor(was,body.sha))return json({message:'Update is not a fast forward'},422);
   refs.set(k,body.sha);
   for(const i of list)if(i.pr&&(i.pr.headRef??'feature')===m[1])i.pr.head=body.sha;
   return json({ref:`refs/heads/${m[1]}`,object:{sha:body.sha}});
  }
  if((m=/^\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})$/.exec(rest))&&method==='GET'){
   const [a,b]=[m[1]!,m[2]!];
   if(!commits.has(a)||!commits.has(b))return json({message:'Not Found'},404);
   // Histories with no commit in common (another root): GitHub answers 404 with this message.
   const all=(c:string)=>{const out=new Set<string>(),todo=[c];while(todo.length){const x=todo.pop()!;if(out.has(x))continue;out.add(x);todo.push(...commits.get(x)?.parents??[])}return out};
   const ofA=all(a);
   if(![...all(b)].some(c=>ofA.has(c)))return json({message:`No common ancestor between ${a} and ${b}.`},404);
   const both=[...all(b)].filter(c=>ofA.has(c)),merge_base=both.find(c=>!both.some(x=>x!==c&&ancestor(c,x)))!;
   return json({merge_base_commit:{sha:merge_base},status:a===b?'identical':ancestor(a,b)?'ahead':ancestor(b,a)?'behind':'diverged'});
  }
  if((m=/^\/git\/ref\/heads\/(.+)$/.exec(rest))){const s=refs.get(`${name} ${m[1]}`);return s?json({object:{sha:s}}):json({message:'Not Found'},404)}
  if((m=/^\/issues\/(\d+)\/timeline$/.exec(rest))&&method==='GET')return json(page(timelines.get(`${name}#${m[1]}`)??[],url));
  if((m=/^\/issues\/(\d+)\/comments$/.exec(rest))){
   const k=`${name}#${m[1]}`,all=comments.get(k)??[];
   if(method==='POST'){const c={id:all.length+1,body:body.body,html_url:`https://github.com/${name}/issues/${m[1]}#issuecomment-${all.length+1}`,user:{login:'kinetic[bot]'},performed_via_github_app:{id:1}};comments.set(k,[...all,c]);return json(c,201)}
   return json(page(all,url));
  }
  return json({message:'Not Found'},404);
 }) as unknown as typeof fetch;
 // The commits of a pull request, oldest first: from its head back along first parents to the first on its base branch.
 function pullCommits(repo:FakeRepo,i:FakeItem){
  const base=refs.get(`${repo.full_name} ${i.pr!.base??repo.default_branch??'main'}`)??repo.head??'',out:string[]=[];
  for(let c:string|undefined=i.pr!.head;c&&commits.has(c)&&!ancestor(c,base);c=commits.get(c)!.parents[0])out.push(c);
  return out.reverse();
 }
 function pullJson(repo:FakeRepo,i:FakeItem){
  return {number:i.number,state:i.state??'open',...i.pr!.updatedAt?{updated_at:i.pr!.updatedAt}:{},draft:!!i.pr!.draft,merged:!!i.pr!.merged,title:i.title,body:i.body??null,user:i.user,labels:i.labels.map(n=>({name:n})),
   html_url:`https://github.com/${repo.full_name}/pull/${i.number}`,mergeable:i.pr!.mergeable===undefined?true:i.pr!.mergeable,mergeable_state:i.pr!.mergeableState??(i.pr!.mergeable===false?'dirty':'clean'),additions:3,deletions:1,changed_files:(files.get(`${repo.full_name}#${i.number}`)??[]).length,commits:i.pr!.commits??(commits.has(i.pr!.head)?pullCommits(repo,i).length:1),
   head:{sha:i.pr!.head,ref:i.pr!.headRef??'feature',repo:{id:repo.id,node_id:repo.full_name,full_name:repo.full_name}},base:{sha:i.pr!.baseSha??repo.head,ref:i.pr!.base??repo.default_branch??'main',repo:{id:repo.id,full_name:repo.full_name,private:!!repo.private,default_branch:repo.default_branch??'main'}}};
 }
 return {key,queue,fetch:fetcher,calls,evidence,checkTargets,limits,hold,permissions,accounts,installations,items,labels,comments,pulls,refs,blobs,trees,commits,addRepo,files,reviews,inlineComments,checkRuns,checkSuites,statuses,timelines,graphql,threads,jobLogs,actions,annotations,jobs,actionRuns,reruns,runReruns,
  // A push to a branch: a new commit on it with these files changed (null: deleted). Returns its sha.
  push(repoName:string,branch:string,changed:Record<string,string|Buffer|null>){
   const parent=refs.get(`${repoName} ${branch}`)!,base=new Map(trees.get(commits.get(parent)!.tree)!.map(e=>[e.path,e]));
   for(const [path,content] of Object.entries(changed)){
    if(content===null){base.delete(path);continue}
    const b=gitBlobId(Buffer.from(content));
    if(typeof content==='string')blobs.set(b,content);else binaries.set(b,content);
    base.set(path,{path,mode:'100644',type:'blob',sha:b});
   }
   const entries=[...base.values()],tree=sha1('tree '+JSON.stringify(entries));trees.set(tree,entries);
   const sha=sha1('commit '+tree+parent);commits.set(sha,{tree,parents:[parent],message:'push'});
   refs.set(`${repoName} ${branch}`,sha);
   return sha;
  },
  // A pull request Kinetic's App opened from branch (kinetic/task-N): one commit per message on top of the base
  // branch, changing no file, written by the App and verified unless an entry says otherwise. Returns its head.
  kineticPull(repoName:string,number:number,branch:string,made:{message:string,author?:{login:string,type:string}|null,verified?:boolean}[],o:{title?:string,state?:'open'|'closed'}={}){
   let parent=refs.get(`${repoName} main`)!;
   const tree=commits.get(parent)!.tree;
   for(const c of made){
    const sha=sha1(`commit ${repoName} ${branch} ${parent} ${c.message}`);
    commits.set(sha,{tree,parents:[parent],message:c.message,author:c.author===undefined?{login:'kinetic[bot]',type:'Bot',id:99}:c.author,verified:c.verified??true});
    parent=sha;
   }
   refs.set(`${repoName} ${branch}`,parent);
   items.get(repoName)!.push({number,title:o.title??`Fix: ${branch}`,labels:[],user:{id:99,login:'kinetic[bot]',type:'Bot'},pr:{head:parent,headRef:branch},...o.state?{state:o.state}:{}});
   return parent;
  },
  // What GitHub would send for an item: a webhook payload.
  payload(action:string,repoName:string,number:number,extra:Record<string,unknown>={}){
   const repo=repoOf(repoName)!,i=items.get(repo.full_name)!.find(x=>x.number===number)!;
   const installation=[...installations].find(([,rs])=>rs.includes(repo))![0];
   const base={action,installation:{id:installation},repository:{id:repo.id,full_name:repo.full_name,private:!!repo.private,default_branch:repo.default_branch??'main'},...extra};
   return i.pr?{...base,pull_request:pullJson(repo,i)}:{...base,issue:{number:i.number,title:i.title,body:i.body??null,state:i.state??'open',labels:i.labels.map(n=>({name:n})),user:i.user,updated_at:i.updated??'2026-12-01T00:00:00Z'}};
  },
  fileAt(repoName:string,branch:string,path:string){
   const c=commits.get(refs.get(`${repoName} ${branch}`)??'');
   const e=c&&trees.get(c.tree)?.find(e=>e.path===path);
   return e?blobs.get(e.sha)??null:null;
  },
  // A file of a branch as bytes, and its blob sha (binary files posted as base64).
  bytesAt(repoName:string,branch:string,path:string){
   const c=commits.get(refs.get(`${repoName} ${branch}`)??'');
   const e=c&&trees.get(c.tree)?.find(e=>e.path===path);
   const b=e?binaries.get(e.sha)??(blobs.has(e.sha)?Buffer.from(blobs.get(e.sha)!):undefined):undefined;
   return e&&b?{sha:e.sha,mode:e.mode,bytes:b}:null;
  },
  writes,
 };
}

// Disposable binary fixtures: deterministic bytes (a seeded xorshift, so they compress poorly, as real
// binaries do) and the new-file section `git diff --binary` writes for them (base85 lines of zlib data).
export function fixtureBytes(size:number,seed:number){
 const out=Buffer.alloc(size);let x=seed>>>0||1;
 for(let i=0;i<size;i++){x^=x<<13;x>>>=0;x^=x>>>17;x^=x<<5;x>>>=0;out[i]=x&255}
 return out;
}
const b85chars='0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+-;<=>?@^_`{|}~';
export function gitLiteral(data:Uint8Array){
 const z=deflateSync(data),lines:string[]=[];
 for(let p=0;p<z.length;p+=52){
  const chunk=z.subarray(p,p+52),n=chunk.length,pad=Buffer.alloc(Math.ceil(n/4)*4);chunk.copy(pad);
  let line=n<=26?String.fromCharCode(64+n):String.fromCharCode(70+n);
  for(let g=0;g<pad.length;g+=4){let v=pad.readUInt32BE(g),s='';for(let k=0;k<5;k++){s=b85chars[v%85]+s;v=Math.floor(v/85)}line+=s}
  lines.push(line);
 }
 return [`literal ${data.length}`,...lines,''].join('\n')+'\n';
}
export const gitBlobId=(data:Uint8Array)=>createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex');
export function newBinaryDiff(path:string,data:Uint8Array,o:{mode?:string,id?:string}={}){
 return `diff --git a/${path} b/${path}\nnew file mode ${o.mode??'100644'}\nindex ${'0'.repeat(40)}..${o.id??gitBlobId(data)}\nGIT binary patch\n${gitLiteral(data)}${gitLiteral(new Uint8Array(0))}`;
}

// What became of an issue task's finished result before drafts (1.2.0): its pull request. Now the result
// is a revision of the issue's draft, and this publishes the draft as draft_publish does.
export async function shipDraft(h:StartedHub,id:number,why='ready'){
 await h.hub.publish.idle();
 const t=h.hub.coord.task(id)!;
 if(t.kind!=='issue'||!h.hub.drafts.live(t.repo,t.number))return null;
 const r=await h.hub.publish.publishDraft(t.repo,t.number,why,{token:'test'});
 await h.hub.publish.idle();
 return r;
}

// Gives an item to agents on the hub, as an operator does on the board (1.5.0: labels ask for nothing).
// Resolves to the task it opened (or the live one), or throws GitHub's or the hub's refusal.
export const give=(h:StartedHub,repo:string,number:number,role?:string)=>h.hub.items.give(repo,number,role,undefined,{origin:'operator'});

/** Every of-th test of a file from the n-th: a long file's tests (x.cases.ts) run in parts beside each other (x-1.test.ts, x-2.test.ts …). */
export function part(test:Test,n:number,of:number):Test{
 let i=0;
 return ((...args:Parameters<Test>)=>{if(i++%of===n-1)test(...args)}) as Test;
}
export type Test=typeof import('bun:test').test;
