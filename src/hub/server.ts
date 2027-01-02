import {gates} from './gates';
import {leadActions} from './lead-actions';
import type {UpdateControl} from './update-control';
import {hostUpdater,watchDrain} from './updater';
import type {Rdb} from './rdb';
import type {Server} from 'bun';
import {pairing} from './device-pair';
import {operatorAccess} from './operator-auth';
import {admits,githubPairing,type Policy} from './github-pair';
import {api} from './api';
import {githubApp as makeApp,type GitHubApp} from './github-app';
import {checkOrigin} from './origin';
import {seed} from './seed';
import {installCatalog,retireRoles} from './catalog';
import {audits as makeAudits} from './audit';
import {installRules} from './rule-catalog';
import {pipeline as makePipeline,willAutopublish} from './pipeline';
import {settings as makeSettings} from './settings';
import {controls as makeControls} from './controls';
import {projectSwitch} from './projects';
import {pullRounds} from './pull-rounds';
import type {ProjectsDefault} from './registry';
import {boardPages} from './pages';
import {access as makeAccess} from './access';
import {board as makeBoard} from './board';
import {pushes as makePushes} from './push';
import {webAuth} from './web-auth';
import {store as makeStore} from './store';
import {coordinator} from './coordinator';
import {rooms as makeRooms} from './rooms';
import {bus as makeBus,type Peer} from './bus-server';
import {githubEvents} from './github-events';
import {publisher} from './publish';
import {mcp as makeMcp} from './mcp';
import {backfill as backfillMessages} from './messages';
import {attachments,AttachmentError,fileLimit} from './attachments';
import {capacity as makeCapacity} from './capacity';
import {answers as makeAnswers} from './answers';
import {nudges as makeNudges} from './nudges';
import {staleDrafts} from './stale-drafts';
import {backlog as makeBacklog} from './backlog';
import {autofill as makeAutofill} from './autofill';
import {rules as makeRules} from './rules';
import {noteText} from './item-text';
import {projectItems} from './project-items';
import {prStatus,type Later} from './prs';
import {metrics as makeMetrics} from './metrics';
import {retention} from './retention';
import {loopWakes} from './loops';
import {goalWakes,type Goal} from './goal-wakes';
import {goalLedger} from './goals';
import {goalBoard,GOAL_FLOW_PATH,GOALS_PATH} from './goal-board';
import {goalService} from './goal-service';
import {sameCause} from './same-cause';
import {drafts as makeDrafts,defaultRounds,type RoundsThen} from './drafts';
import {repairOutcomes} from './outcome-repair';
import {liveText} from './scope-conflict';
import {peers as makePeers} from './peers';
import {findings as makeFindings} from './findings';
import {retro as makeRetro} from './retro';
import {memory as makeMemory} from './memory';
import {GITHUB_LATEST,nodeImagePublished,releases as makeReleases} from './releases';
// Imported, not read at run time, so the version travels with the code.
import pkg from '../../package.json';
import {BUS_PATH,type TaskAssign} from '../shared/bus';
import {appByKey} from './project-identity';
export {checkOrigin};

// The public hub behind one listener: pairing, the bus, GitHub webhooks, MCP,
// the read-only REST API, signing in with GitHub on the web and the board. Handlers see URLs rebuilt from the
// configured public origin, never from the Host header, so it runs the same
// behind a TLS-terminating proxy as with Bun terminating TLS itself.

export type Options={
 // Web Push: for tests, the push service (fetch) and which endpoints it takes (push.ts; by default the browsers' services).
 push?:{fetch?:typeof fetch,allowed?:(endpoint:string)=>boolean},
 // Hub updates for the board and MCP: a control, or the host updater's directory (updater.ts).
 updates?:UpdateControl|{dir:string},
 // Where the board's pages come from: the address of its server, or a built board's directory (pages.ts; KINETIC_HUB_BOARD).
 board?:string,
 db:Rdb,
 origin:string,           // public https origin, for example https://kinetic.example.org
 verifier:string,         // SHA-256 hex of the operator's random 64-hex password
 trustProxy?:boolean,     // take the client address from the proxy's X-Forwarded-For
 // Pair nodes by GitHub sign-in (device flow); with clientSecret, also sign in to the board on the web.
 github?:{clientId:string,clientSecret?:string,policy?:Policy,fetch?:typeof fetch},
 operators?:Iterable<string>,  // GitHub logins that see and decide everything on the board
 // Act as the Kinetic GitHub App: projects, webhooks and publishing.
 githubApp?:{appId:number,privateKey:string,fetch?:typeof fetch}|GitHubApp,
 webhookSecret?:string,
 pingMs?:number,
 // How long a board's events wait at most for GitHub to confirm its person again (bus-server.ts, Feed).
 renewMs?:number,
 // Runs fn after ms, returning what cancels it (bus-server.ts, BusOptions.after): tests drive the checkout retry wakeup with it (#380).
 after?:(ms:number,fn:()=>void)=>()=>void,
 // hub.idle and hub.busy: one check delayMs after a change, a second hub.idle no sooner than quietMs after the last;
 // hub.low and hub.underused no sooner than lowMs after the last.
 // The lead's turn on the backlog: leadWaitMs before auto-fill takes what it left unanswered (KINETIC_HUB_LEAD_WAIT), askMs
 // between two questions, graceMs until a lead that went away counts as gone, minuteMs the unit of asking again (capacity.ts).
 advisorWaitMs?:number,
 idle?:{delayMs?:number,quietMs?:number,lowMs?:number,leadWaitMs?:number,fillWaitMs?:number,askMs?:number,graceMs?:number,minuteMs?:number},
 // How soon after a change the hub reads its lead actions again by itself, and how often at most (lead-actions.ts).
 leadActions?:{settleMs?:number,everyMs?:number},
 // What waits on someone while agents are free, asked about (nudges.ts): tests make the times short.
 nudges?:{holdMs?:number,waitMs?:number,everyMs?:number,mergeWaitMs?:number},
 // Goals that stopped moving, told to the lead and then the advisor (goal-wakes.ts): list stands in for goals.ts in tests;
 // false turns it off.
 goalWakes?:{idleMs?:number,escalateMs?:number,everyMs?:number,remindMs?:number,list?:()=>Goal[]}|false,
 // The backlog reads a project's open items from GitHub again at most every refreshMs, and no sooner
 // than minMs after a webhook changed them (backlog.ts).
 backlog?:{refreshMs?:number,minMs?:number},
 log?:(line:Record<string,unknown>)=>void,
 now?:()=>number,
 // Ask GitHub for the newest Kinetic release, to tell nodes to update (releases.ts). Without it the
 // hub's own version is the latest it announces.
 releases?:{url?:string,fetch?:typeof fetch,refreshMs?:number,settleMs?:number,current?:string},
 // Waits before each retry of a failed publication (publish.ts, retryDelays), and how long after a request
 // to open a pull request that got no answer the lead is told (settleMs).
 // headMs: between reads of a pull request whose head follows its branch.
 publish?:{delays?:number[],settleMs?:number,headMs?:number},
 // How long after a change a pull request's status is computed again for pr.status (prs.ts), and how long after a check that
 // ended with only GitHub's transient blockers standing its one follow-up runs (recheckMs, default 60 s; later: the timer of both, for tests).
 prStatus?:{delayMs?:number,recheckMs?:number,later?:Later},
 // A draft's checks (pull-rounds.ts): a read GitHub failed is asked again once after retryMs; what still could not be read about
 // jobs GitHub never ran is looked at again recheckMs later.
 pullRounds?:{retryMs?:number,recheckMs?:number},
 // Writer rounds a draft gets past its first revision (drafts.ts; KINETIC_HUB_DRAFT_ROUNDS), and what follows once they are
 // spent (KINETIC_HUB_DRAFT_ROUNDS_THEN): ask waits for the lead and people, design changes the approach by itself.
 drafts?:{rounds?:number,then?:RoundsThen},
 // Install Kinetic's role catalog hub-wide on start (catalog.ts); false leaves the roles as they are.
 catalog?:boolean,
 // Whether a repository the GitHub App newly reaches starts active or paused (KINETIC_HUB_PROJECTS_DEFAULT; registry.ts).
 projects?:{default?:ProjectsDefault},
 // A retrospective (role retro) of every draft that ends (retro.ts; KINETIC_HUB_RETRO). Off by default.
 retro?:boolean,
 // Fill free agents from the backlog by itself when the lead does not (autofill.ts; KINETIC_HUB_AUTOFILL). On by default; each project may turn it off.
 autofill?:boolean,
 // The built-in pipeline (pipeline.ts, rule-catalog.ts): install Kinetic's default rules hub-wide on start (rules:
 // false leaves the rules as they are); publish ready drafts by itself (KINETIC_HUB_AUTOPUBLISH, on; each project
 // may turn it off); post reviews of people's pull requests on GitHub (each project's review_delivery).
 rules?:boolean,
 autopublish?:boolean,
 reviewDelivery?:boolean,
};

// Requests per client address per minute.
const limits:Record<string,number>={'/api':240,'/pair/request':5,'/pair/status':60,'/pair':60,[BUS_PATH]:60,'/github/webhook':3000,'/mcp':1200,
 '/auth/github':20,'/auth/github/callback':20,'/auth/session':240,'/auth/logout':20,'/files':30,'/f':600,board:600,other:60};
// The largest request body: a picture sent to /files (attachments.ts, fileLimit); every route limits its own below it.
export const bodyLimit=12*1024*1024;

function rateLimiter(now:()=>number){
 const windows=new Map<string,{start:number,count:number}>();
 return (key:string,limit:number):number=>{
  const t=now();
  if(windows.size>100000)for(const [k,w] of windows)if(t-w.start>=60000)windows.delete(k);
  let w=windows.get(key);
  if(!w||t-w.start>=60000){w={start:t,count:0};windows.set(key,w)}
  // Seconds until the window resets when over the limit, otherwise 0.
  return ++w.count>limit?Math.max(1,Math.ceil((w.start+60000-t)/1000)):0;
 };
}

export function createHub(options:Options){
 const origin=checkOrigin(options.origin);
 const now=options.now??Date.now;
 seed(options.db);
 const log=options.log??(line=>console.log(JSON.stringify(line)));
 const shutdown=new AbortController();
 const github0:GitHubApp|null=!options.githubApp?null:'jwt' in options.githubApp?options.githubApp:makeApp({...options.githubApp,signal:shutdown.signal,log:line=>log(line)});
 // Everything here names a project by its key; the app asks GitHub by the current name (project-identity.ts).
 const app=github0&&appByKey(options.db,github0);
 // Checked before anything below arms a timer: a caller this throws at gets no hub to stop.
 const operator=operatorAccess(options.verifier);
 const signIn=options.github?githubPairing(options.db,{...options.github,now}):null;
 const store=makeStore(options.db,now,log);
 // Room messages by column (messages.ts): copied once from the events of a hub from before the table.
 backfillMessages(options.db,log);
 const coord=coordinator(store,origin);
 // Each project's pipeline settings (settings.ts).
 const projectSettings=makeSettings(store);
 // The role catalog this release ships: missing or changed roles get a new version (catalog.ts).
 if(options.catalog!==false){
  const installed=installCatalog(options.db,coord.defineRole);
  if(installed.length)log({level:'info',job:'roles',catalog:installed});
  const added=coord.rolesToAdditions({token:`catalog ${pkg.version}`,scope:'hub'});
  if(added.length)log({level:'info',job:'roles',additions:added});
  const gone=retireRoles(options.db,(name,by)=>coord.removeRole(name,by));
  if(gone.length)log({level:'info',job:'roles',retired:gone});
 }
 if(options.rules!==false){
  const installed=store.write(emit=>installRules(options.db,now(),(type,subject,data)=>{emit(type,subject,data,false)}));
  if(installed.length)log({level:'info',job:'rules',catalog:installed});
 }
 // How long a question to people is the lead's first: while a lead hears its room, as long as a backlog entry is its own.
 const leadWait=()=>bus.leadHears()?options.idle?.leadWaitMs??30*60_000:0;
 // Before a person the advisor (HUB.md, The advisor), where one has a token: what the lead asks people, and what it leaves
 // unanswered, is the advisor's this long, then theirs, so an advisor that is away holds nothing up for good.
 const advisorWait=()=>store.db.exists('token',{scope:'advisor',revoked_at:null})?options.advisorWaitMs??2*3600_000:0;
 const peopleWait=()=>{const w=leadWait();return w>0?w+advisorWait():0};
 const operators=new Set([...options.operators??[]].map(o=>o.toLowerCase()));
 const acl=makeAccess(options.db,github0,operators,{now,log});
 const rooms=makeRooms(store,(task,request,decision)=>coord.resumed(task,request,decision),acl,{leadFirst:()=>peopleWait(),advisorWait});
 // Which task and item rooms are active, worked out again as the hub starts (settle.ts).
 const swept=rooms.settle.sweep();
 if(swept.settled||swept.active)log({level:'info',job:'rooms',...swept});
 // No node is connected yet: whatever they held goes back, and housekeeping runs once.
 coord.restart();
 const stopRetention=retention(store,log);
 const web=webAuth(options.db,{origin,clientId:options.github?.clientId,clientSecret:options.github?.clientSecret,fetch:options.github?.fetch,now,log,
  admit:user=>admits(user,{minAgeDays:options.github?.policy?.minAgeDays},now()),operator:login=>operators.has(login.toLowerCase()),
  onLogout:id=>bus.dropSession(id)});
 const files=attachments(options.db,origin,now);
 const rounds=options.drafts?.rounds??defaultRounds;
 const pipeline=makeRules(store,coord,app,log,rounds);
 const draftsApi=makeDrafts(store,{rounds,then:options.drafts?.then,leadFirst:peopleWait,access:acl,contributors:coord.contributors,
  willPublish:(d,s)=>options.autopublish!==false&&willAutopublish(options.db,d.repo,s),
  required:(d,last)=>pipeline.required({...pipeline.draftItem(d,last),kinetic:false}).then(r=>r.map(x=>x.role)),
  // A waived draft (draft_waive) is also checked against GitHub's timeline, as its publication is (publish.ts).
  timeline:(repo,number,own)=>publish.timelineFixes(repo,number,own),
  ...app?{pullText:(repo:string,number:number)=>items.scopeRead.pull(repo,number).then(pr=>({...liveText(pr),state:String(pr.state)}))}:{}});
 const release=makeReleases({current:options.releases?.current??pkg.version,url:options.releases?(options.releases.url??GITHUB_LATEST):null,
  fetch:options.releases?.fetch,refreshMs:options.releases?.refreshMs,settleMs:options.releases?.settleMs,published:v=>nodeImagePublished(v,options.releases?.fetch),now,log,onChange:latest=>bus.announce(latest)});
 const items=projectItems(options.db,app,{now,log,coord,write:f=>store.write(()=>f()),push:rooms.push,seen:(repo,pr)=>github.seen(repo,pr),
  text:(repo,number,o,rev)=>store.write(emit=>noteText(emit,store,repo,number,o,rev)),
  mergeBlocker:(repo,number,head,base)=>publish.mergeBlocker(repo,number,head,base)});
 const prs=prStatus(store,coord,app?items:null,pipeline,{delayMs:options.prStatus?.delayMs,recheckMs:options.prStatus?.recheckMs,later:options.prStatus?.later,log});
 // The real backlog (backlog.ts): what free agents could take, read from the hub, the projects' cached item
 // lists and, for Kinetic's own pull requests, pr_status.
 sameCause(store,{revive:(repo,number,why)=>{const d=draftsApi.live(repo,number);if(d)draftsApi.revive(d,why)}});
 const work=makeBacklog(store,coord,{items:app?items:null,drafts:draftsApi,prs:app?prs:null,publishing:task=>publish.publishing(task),roundPending:id=>githubRounds.pending(id),rounds,log,moved:(repo,pull,head)=>githubRounds.moved(repo,pull,head),...options.backlog});
 // Auto-fill (autofill.ts): the backlog's triage and fix-after-triage steps opened by the hub itself.
 const filler=makeAutofill(store,coord,{plan:pipeline.plan,items:app?items:null,enabled:options.autofill!==false,rounds:()=>githubRounds,refresh:(repo,number,held)=>flow.refresh(repo,number,held),log});
 // What waits on the lead or on a hold while agents are free, asked about (nudges.ts).
 const nudger=makeNudges(store,{leadFirst:peopleWait,access:acl,release:(repo,number,who,o)=>prs.release(repo,number,who,o),undecided:()=>draftsApi.askUndecided(),log,...options.nudges});
 // Holds whose conditions are met are released by the hub (gates.ts).
 const gateKeeper=gates(store,{release:(repo,number,who,o)=>prs.release(repo,number,who,o),log});
 // A merge into the default branch that changes what an open draft changes too, told to the lead (stale-drafts.ts).
 const behind=staleDrafts(store,{app,log});
 // Writers at work whose paths touch, introduced to each other once per pair (peers.ts, #412): after an assignment's frame (the bus) and on checkpoints.
 const peerNotes=makePeers(store,rooms,log);
 // Unresolved lead decisions and blockers (lead-actions.ts); capacity reconciles them when the queue drains.
 const actions=leadActions(store,coord,work,log,options.leadActions);
 // A loop's round whose task ended, told to the lead alone until it is settled (loops.ts, loopWakes).
 const loopWake=loopWakes(store,log);
 // A goal of the lead's that stopped moving, told to the lead, then put to the advisor (goal-wakes.ts). Its first look is in
 // start(), after the reconciliation ended the tasks that were over while the hub was down; then every everyMs.
 const ledger=goalLedger(store);
 const goalWake=options.goalWakes===false?null:goalWakes(store,{...options.goalWakes,list:options.goalWakes?.list??ledger.activity,
  advisor:()=>store.db.exists('token',{scope:'advisor',revoked_at:null}),atStart:false,log});
 const capacity=makeCapacity(store,coord,()=>release.latest(),{backlog:work,autofill:filler,lead:()=>bus.leadListens(),nudges:nudger,actions});
 const boardData=makeBoard(store,rooms,acl,{rules:pipeline,capacity});
 // One goal service on that ledger for the board's private read and the lead's and the advisor's MCP tools (goal-service.ts).
 const goals=goalService({store,ledger,viewers:acl});
 const goalPage=goalBoard({goals,web});
 // Web Push: what is for a person, to their browsers, with no board open (push.ts).
 const push=makePushes(store,boardData,{origin,log,access:acl,...options.push?{fetch:options.push.fetch,allowed:options.push.allowed}:{}});
 const measure=makeMetrics(options.db,now);
 const updates=options.updates&&'dir' in options.updates
  ?hostUpdater({dir:options.updates.dir,current:pkg.version,latest:()=>release.latest(),look:()=>release.look(),now})
  :options.updates;
 // Projects on and off: turning one on checks its live tasks against GitHub, as at start-up (projects.ts).
 const switcher=projectSwitch(store,{reconcile:repo=>github.reconcileProject(repo),log});
 // Findings agents report outside their task, and retrospectives of drafts that ended (findings.ts, retro.ts).
 const found=makeFindings(store,{items:app?items:null});
 // Audits of the code while agents are free, and the issues they find (audit.ts).
 const auditor=makeAudits(store,coord,found,{items:app?items:null,log,free:repo=>capacity.report().projects.find(p=>p.repo.toLowerCase()===repo.toLowerCase())?.free??0});
 // What the lead keeps for the sessions after it (memory.ts).
 const notes=makeMemory(store);
 const retros=makeRetro(store,coord,{enabled:options.retro===true,log});
 // Everything an operator does with the hub, the same for the bus and MCP (controls.ts).
 const control=makeControls(store,coord,{access:acl,message:rooms.message,projects:switcher,settings:projectSettings,rules:pipeline,prs,findings:found,...updates?{updates}:{},latest:()=>release.latest(),
  migration:{view:(repo,number)=>publish.migrationView(repo,number),preview:(repo,number,r)=>publish.previewRetire(repo,number,r),
   retire:(repo,number,r,fingerprint,why,by)=>publish.retireLines(repo,number,r,fingerprint,why,by)},
  successor:{preview:(repo,number)=>publish.successorPreview(repo,number),acknowledge:(repo,number,pins,why,by)=>publish.acknowledgeSuccessor(repo,number,pins,why,by)}});
 const bus=makeBus(store,coord,rooms,{onLead:()=>idleWatch.look(),onRetry:()=>idleWatch.look(),onAssigned:a=>peerNotes.started(Number(a.task)),controls:control,pingMs:options.pingMs,renewMs:options.renewMs,after:options.after,log,access:acl,board:boardData,push,sessions:web,items,releases:release,prs,updates,metrics:measure,findings:found,retro:retros,memory:notes,settings:projectSettings,rules:pipeline,backlog:work,capacity});
 const stopDrain=options.updates&&'dir' in options.updates
  ?watchDrain(options.updates.dir,now,coord.drain,()=>store.db.exists('attempt',{outcome:null}),bus.pump):null;
 const publish=publisher(store,coord,app,log,{...options.publish,drafts:draftsApi});
 // The built-in pipeline: rounds on drafts, auto-publish, reviews delivered, auto-merge (pipeline.ts).
 const flow=makePipeline(store,coord,{rules:pipeline,drafts:draftsApi,publish,prs,items:app?items:null,autopublish:options.autopublish!==false,delivery:options.reviewDelivery!==false,
  checksSettled:(repo,number)=>githubRounds.settled(repo,number),log,push:rooms.push});
 // Reviews and checks on a draft's pull request come back as fix rounds (pull-rounds.ts).
 const githubRounds=pullRounds(store,coord,{app,items:app?items:null,rules:pipeline,drafts:draftsApi,leadFirst:peopleWait,log,
  retryMs:options.pullRounds?.retryMs,recheckMs:options.pullRounds?.recheckMs});
 const github=githubEvents(store,coord,app,options.webhookSecret,log,(repo,listed)=>{if(listed)items.invalidate(repo);bus.itemsChanged(repo)},pipeline,options.projects?.default??'active',work.decidedOn,work.bodyEdited);
 const deliver=(pin:string,assign:TaskAssign)=>{
  if(!bus.send(pin,assign))coord.lost(pin);
 };
 const idleWatch=capacity.watch(options.idle);
 // What answered an exact step of hub.underused, proven by the log (answers.ts): hub.answered.
 const answered=makeAnswers(store,work);
 const agentMcp=makeMcp(store,coord,rooms,{actions,origin,deliver,onActed:bus.acted,startOf:flow.startOf,settings:projectSettings,requestNode:bus.requestNode,items,textSource:items.text,capacity,backlog:work,rules:pipeline,publish,prs,updates,metrics:measure,drafts:draftsApi,controls:control,projects:switcher,pullRounds:githubRounds,findings:found,retro:retros,memory:notes,goals,...bus.views?{nodes:bus.views}:{}});
 const pair=pairing(options.db);
 const rest=api(options.db);
 const limited=rateLimiter(now);
 const plain=(status:number,headers:Record<string,string>={})=>new Response(null,{status,headers:{'cache-control':'no-store',...headers}});
 const pages=boardPages({...options.board?{from:options.board}:{},origin,log});

 async function route(req:Request,path:string,address:string,server?:Server<Peer>):Promise<Response|undefined>{
  if(path==='/healthz')return req.method==='GET'?Response.json({ok:true},{headers:{'cache-control':'no-store'}}):plain(405);
  if(path.startsWith('/api/'))return rest(req)!;
  if(path===BUS_PATH){
   if(!server)return plain(426,{upgrade:'websocket'});
   return bus.upgrade(req,server,address);
  }
  if(path===GOALS_PATH||path===GOAL_FLOW_PATH)return (await goalPage(req,path))!;
  // Private reads are only those above: any other path under /private/ is not found, never the board's public page.
  if(path.startsWith('/private/'))return plain(404);
  if(path==='/mcp')return agentMcp(req,server?()=>server.timeout(req,0):undefined);
  if(path==='/github/webhook')return github.handle(req);
  if(path.startsWith('/auth/'))return web.handle(req,path);
  // Pictures in messages (attachments.ts): sent by a signed-in person from the board, served as they came.
  if(path==='/files'){
   if(req.method!=='POST')return plain(405);
   const s=web.verify(req);
   if(!s)return Response.json({error:'sign in on the board to attach pictures'},{status:403,headers:{'cache-control':'no-store'}});
   const length=Number(req.headers.get('content-length')??'0');
   if(length>fileLimit)return Response.json({error:`at most ${fileLimit/1024/1024} MB`},{status:413,headers:{'cache-control':'no-store'}});
   const bytes=new Uint8Array(await req.arrayBuffer());
   try{return Response.json(files.put(bytes,{account:s.account,login:s.login}),{headers:{'cache-control':'no-store'}})}
   catch(e){if(e instanceof AttachmentError)return Response.json({error:`a picture: ${e.message}`},{status:400,headers:{'cache-control':'no-store'}});throw e}
  }
  const pic=/^\/f\/([A-Za-z0-9_-]{22}\.(?:png|jpg|gif|webp))$/.exec(path);
  if(pic){
   if(req.method!=='GET'&&req.method!=='HEAD')return plain(405);
   const f=files.get(pic[1]!);
   if(!f)return plain(404);
   // Never anything but the picture: no script runs in it, and it is the same forever.
   return new Response('path' in f.file?Bun.file(f.file.path):f.file.bytes,{headers:{'Content-Type':f.mime,'Cache-Control':'public, max-age=31536000, immutable',
    'X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; sandbox",'Content-Disposition':'inline','Cross-Origin-Resource-Policy':'same-site'}});
  }
  const target=new URL(path+new URL(req.url).search,origin);
  const forwarded=new Request(target.href,{method:req.method,headers:req.headers,body:req.method==='GET'||req.method==='HEAD'?null:req.body,signal:req.signal});
  if(path==='/pair'){
   if(!operator(req))return plain(401,{'www-authenticate':'Basic realm="Kinetic hub", charset="UTF-8"'});
   return pair(forwarded,true);
  }
  if(path==='/pair/request'||path==='/pair/status')return signIn?signIn(forwarded):pair(forwarded,false);
  // Anything else a browser asks for is the board's (pages.ts).
  return req.method==='GET'||req.method==='HEAD'?pages.serve(req,path):plain(404);
 }

 const handle=async(req:Request,address:string|null,server?:Server<Peer>):Promise<Response|undefined>=>{
  const started=now();
  const path=new URL(req.url).pathname;
  let client=address??'unknown';
  if(options.trustProxy){
   // The trusted proxy appends the address it saw; earlier entries are client-supplied.
   const hops=req.headers.get('x-forwarded-for')?.split(',').map(h=>h.trim()).filter(Boolean);
   if(hops?.length)client=hops.at(-1)!;
  }
  let response:Response|undefined;
  const bucket=path.startsWith('/api/')?'/api':path.startsWith('/f/')?'/f':path in limits?path:req.method==='GET'||req.method==='HEAD'?'board':'other';
  const wait=limited(`${client} ${bucket}`,limits[bucket]!);
  if(wait)response=plain(429,{'retry-after':String(wait)});
  else{
   try{response=await route(req,path,client,server)}
   catch(e){
    log({level:'error',path,error:String((e as Error)?.message??e)});
    response=Response.json({error:'unavailable'},{status:503,headers:{'cache-control':'no-store'}});
   }
  }
  log({time:new Date(started).toISOString(),client,method:req.method,path,status:response?.status??101,ms:now()-started});
  return response;
 };
 return Object.assign(handle,{
  websocket:bus.websocket,
  store,coord,rooms,gates:gateKeeper,audits:auditor,bus,publish,prs,pipeline:flow,settings:projectSettings,metrics:measure,drafts:draftsApi,releases:release,github,app,access:acl,web,board:boardData,items,capacity,backlog:work,idleWatch,answered,actions,nudges:nudger,goalWakes:goalWake,push,behind,rules:pipeline,projects:switcher,pullRounds:githubRounds,findings:found,retro:retros,memory:notes,
  // Once the listener is up: repair what an older hub's records say of its pull requests (outcome-repair.ts, no GitHub), reconcile
  // with GitHub, then publish what was left unpublished.
  async start(){
   repairOutcomes(store,draftsApi,log);
   void release.check();
   try{const r=await github.reconcile();if(r)log({level:'info',job:'reconcile',...r})}
   catch(e){log({level:'error',job:'reconcile',error:String((e as Error)?.message??e).slice(0,500)})}
   // What reached people while the hub was down, after the reconciliation ended the tasks that were over by then.
   if(!shutdown.signal.aborted)push.check();
   // Drafts refused more rounds by an older hub, before anything below may give them one (disposition.ts); nothing is asked here.
   if(!shutdown.signal.aborted){draftsApi.markUndecided();draftsApi.retireQuestions()}
   if(!shutdown.signal.aborted)await publish.pending();
   if(!shutdown.signal.aborted)flow.sweep();
   if(!shutdown.signal.aborted)githubRounds.recheckAll();
   if(!shutdown.signal.aborted)goalWake?.check();
  },
  async stop(){
   stopDrain?.();peerNotes.stop();bus.stop();push.stop();actions.stop();loopWake.stop();goalWake?.stop();idleWatch.stop();answered.stop();nudger.stop();behind.stop();gateKeeper.stop();auditor.stop();stopRetention();release.stop();publish.stop();prs.stop();githubRounds.stop();shutdown.abort();
   await publish.idle().catch(()=>{});
  },
 });
}
export type Hub=ReturnType<typeof createHub>;

// Kept so `bun src/hub/server.ts ...` still starts a hub; see kinetic-hub.ts.
if(import.meta.main){
 const {main}=await import('./kinetic-hub');
 process.exitCode=await main(['serve',...Bun.argv.slice(2)]);
}
