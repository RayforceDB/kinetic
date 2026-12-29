import {isEffort,isRequires,isRoleName,isTier,LEAD_WIRE,limits,type Effort,type Tier} from '../shared/bus';
import type {Access} from './access';
import {builtinRefusal,catalogRole} from './catalog';
import {Refused,type Coordinator} from './coordinator';
import {createRoom,type Rooms,type Speaker} from './rooms';
import type {HubEvent,Store} from './store';
import {tokenScope} from './tokens';
import type {ProjectSwitch} from './projects';
import type {Findings} from './findings';
import {oneOf} from './rdb';
import {correctScope,draftWaive,scopeCorrection,scopeState,waivable,type CorrectableScope} from './fixed-elsewhere';

// The lead proposes roles; operators decide (HUB.md, Roles; design/room-first.md E). A role is a
// lasting way of working, so a lead token's role_define (MCP, or role.define on the bus) defines
// nothing by itself: it asks the operators in #operators (a private room) with the choices approve
// and deny, which puts it on every operator's "Needs you". The question carries the proposal; the
// first answer by an operator (signed in, or with an operator token) decides it, and approve
// defines the role as the operator's change. Operators' own role_define and the board act at once.

// The lead proposes turning a project on or off the same way (HUB.md, Projects on and off): approve
// switches it as the operator's change.

// The lead proposes filing a finding as an issue the same way (HUB.md, Findings): approve files it, as the
// operator's change; nothing is filed without that answer.

// The lead proposes correcting a legacy pull request's scope the same way (HUB.md, Fixed elsewhere): approve
// records it (task_scope_correct, with all its checks again) as the operator's change. The proposal carries
// what it was checked against (scopeState: the pull request's head, its corrections, the review named): a change
// to any of them since, for a legacy record too, makes the approval stale, nothing written; a proposal from before
// it was carried is stale too.

// The lead proposes waiving a merged pull request for a reopened issue's draft the same way (HUB.md, Fixed
// elsewhere): approve records it (draft_waive, with all its checks again) as the operator's change.

export const PROPOSALS_ROOM='#operators';
export type RoleProposal={name:string,prompt:string,project?:string|null,requires?:string[],model?:Tier|null,effort?:Effort|null,why?:string};
export type ProjectProposal={kind:'project',repo:string,active:boolean,why?:string};
export type FindingProposal={kind:'finding',finding:number,repo:string,title:string,why?:string};
export type ScopeProposal={kind:'scope',task:number,repo:string,number:number,pull_url:string,scope:CorrectableScope,head?:string,review?:number,state?:string,why:string};
// draft and reopened: the draft and the reopen (its event's seq) it was asked for; approved later, it is checked again.
export type WaiverProposal={kind:'waiver',task:number,repo:string,number:number,pull_url:string,draft:number,reopened:number,why:string};
const decidedType='role.proposal.decided',projectDecided='project.proposal.decided',findingDecided='finding.proposal.decided',scopeDecided='scope.proposal.decided',waiverDecided='waiver.proposal.decided';
const decidedTypes=[decidedType,projectDecided,findingDecided,scopeDecided,waiverDecided];
type Proposal=RoleProposal|ProjectProposal|FindingProposal|ScopeProposal|WaiverProposal;

export function proposals(store:Store,coord:Coordinator,rooms:Rooms,access?:Access,switcher?:ProjectSwitch,filer?:Findings){
 const {db}=store;
 // The same proposal still open: the question that asks it.
 const open=(p:Proposal)=>{
  const want=JSON.stringify(p);
  const asks=db.all<{seq:number,data:string}>(`(select {from: (select {from: $event where: (and (== subject @room) (== type @type))}) where: (== (.json.get data "kind") @kind) seq: seq data: data})`,
   {room:PROPOSALS_ROOM,type:'room.message',kind:'question'}).filter(e=>{const x=JSON.parse(e.data).proposal;return x!==undefined&&x!==null&&JSON.stringify(x)===want});
  const decided=new Set(db.find<{subject:string}>('event',{type:oneOf(decidedTypes),subject:oneOf(asks.map(e=>String(e.seq)))},{cols:['subject']}).map(d=>d.subject));
  return asks.filter(e=>!decided.has(String(e.seq))).reduce<number|null>((m,e)=>m===null||e.seq>m?e.seq:m,null);
 };

 // The lead asks the operators to turn a project on or off. Nothing changes until one approves.
 function proposeProject(who:Speaker,p:{repo:string,active:boolean,why?:string}):{proposed:true,request:number,room:string,already?:true}|{repo:string,active:boolean,changed:false}{
  if(!switcher)throw new Refused('invalid','Not available');
  const now=switcher.list().find(x=>x.repo.toLowerCase()===p.repo.toLowerCase());
  if(!now)throw new Refused('not-found',`${p.repo} is not a project on this hub (the GitHub App is not installed on it)`);
  if(now.active===p.active)return {repo:now.repo,active:now.active,changed:false};
  const proposal:ProjectProposal={kind:'project',repo:now.repo,active:p.active,...p.why?{why:p.why.slice(0,500)}:{}};
  const had=open(proposal);
  if(had!==null)return {proposed:true,request:had,room:PROPOSALS_ROOM,already:true};
  store.write(emit=>createRoom(emit,store,PROPOSALS_ROOM,false));
  const text=[`The lead (${who.kind==='lead'?who.name:'a token'}) proposes turning ${now.repo} ${p.active?'on: Kinetic takes in work given there and works on it':'off: Kinetic takes in no new work there, and its queued tasks wait; live tasks finish'}.`,
   p.why?`Why: ${p.why.slice(0,500)}`:'',
   now.live?`It has ${now.live} live task${now.live===1?'':'s'}${now.open?`, ${now.open} of them queued`:''}.`:'',
   '',`Answer approve to turn it ${p.active?'on':'off'}, or deny.`].filter((l,i,a)=>l!==''||a[i-1]!=='').join('\n');
  const q=rooms.ask(who,PROPOSALS_ROOM,'operators',text,{options:['approve','deny'],proposal});
  return {proposed:true,request:q.seq,room:PROPOSALS_ROOM};
 }

 function propose(who:Speaker,p:RoleProposal):{proposed:true,request:number,room:string,already?:true}{
  if(!isRoleName(p.name))throw new Refused('invalid','Role names are lowercase letters, digits and dashes, starting with a letter, at most 32');
  if(typeof p.prompt!=='string'||!p.prompt.trim()||Buffer.byteLength(p.prompt)>limits.prompt)throw new Refused('invalid',`A prompt is 1 to ${limits.prompt} bytes`);
  if(p.requires!==undefined&&!isRequires(p.requires))throw new Refused('invalid','requires is a list of what tasks need on a node');
  if(p.model!=null&&!isTier(p.model))throw new Refused('invalid','model is a tier: fast, standard or strong');
  if(p.effort!=null&&!isEffort(p.effort))throw new Refused('invalid','effort is low, medium, high, xhigh or max');
  const builtin=builtinRefusal(db,p.name,p.project,p.prompt);
  if(builtin)throw new Refused('invalid',builtin);
  // A copy is no role of its own: of the same name, only what it adds is proposed; under another name it is refused.
  const same=coord.copiedRole(p.name,p.prompt,p.project);
  if(same)throw new Refused('invalid',`This is largely the role ${same} under another name. Give ${same}: what one task needs goes in its instructions, and what one project always needs is an addition to ${same} there (role_define {name: "${same}", project, prompt: only what it adds}).`);
  const prompt=coord.roleAdds(p.name,p.prompt,p.project,p.requires!==undefined||p.model!==undefined||p.effort!==undefined);
  const adds=!!p.project&&coord.addsTo(p.name);
  const proposal:RoleProposal={name:p.name,prompt,...p.project?{project:p.project}:{},...p.requires!==undefined?{requires:p.requires}:{},
   ...p.model!==undefined?{model:p.model}:{},...p.effort!==undefined?{effort:p.effort}:{},...p.why?{why:p.why.slice(0,500)}:{}};
  const had=open(proposal);
  if(had!==null)return {proposed:true,request:had,room:PROPOSALS_ROOM,already:true};
  store.write(emit=>createRoom(emit,store,PROPOSALS_ROOM,false));
  const current=coord.roleIn(p.name,p.project??'');
  const scope=p.project?`for ${p.project}`:'hub-wide';
  const clip=(t:string,n:number)=>t.length>n?t.slice(0,n)+'\n… (cut; the whole prompt is in the proposal)':t;
  const text=[`The lead (${who.kind==='lead'?who.name:'a token'}) proposes ${adds?`${current?'another':'an'} addition to the role ${p.name}`:current?`a new version of the role ${p.name} (now version ${current.version})`:`a new role, ${p.name},`} ${scope}.`,
   p.why?`Why: ${p.why.slice(0,500)}`:'',
   adds?`Its tasks there get the hub-wide role, then this${current?`, in place of the addition of version ${current.version}`:''}:`:catalogRole(p.name)?'':'Roles are lasting ways of working; what one task needs goes in its instructions. Approve only a role worth keeping.',
   [p.requires?.length?`requires ${p.requires.join(', ')}`:'',p.model?`model ${p.model}`:'',p.effort?`effort ${p.effort}`:''].filter(Boolean).join(', '),
   ...prompt?['','```',clip(prompt.replace(/```/g,"'''"),12_000),'```']:[],'','Answer approve to define it, or deny.'].filter((l,i,a)=>l!==''||a[i-1]!=='').join('\n');
  const q=rooms.ask(who,PROPOSALS_ROOM,'operators',text,{options:['approve','deny'],proposal});
  return {proposed:true,request:q.seq,room:PROPOSALS_ROOM};
 }

 // Whether whoever answered is an operator: a person the hub knows as one, or an operator's token.
 const operator=(from:Record<string,unknown>)=>from.kind==='person'&&typeof from.login==='string'?!!access?.operator({kind:'person',login:from.login,account:null})
  :(from.kind==='lead'||from.kind==='brain')&&typeof from.name==='string'&&from.name!=='hub'&&db.exists('token',{name:from.name,revoked_at:null})&&tokenScope(db,from.name)==='operator';

 function decide(e:HubEvent){
  if(e.type!=='room.message'||e.subject!==PROPOSALS_ROOM||e.data.kind!=='answer'||typeof e.data.reply_to!=='number')return;
  const from=(e.data.from??{}) as Record<string,unknown>;
  if(!operator(from))return;
  const q=rooms.message(e.data.reply_to);
  if(!q||q.kind!=='question')return;
  const asked=store.since(q.seq-1,1)[0]?.data?.proposal as Proposal|undefined;
  if(!asked||db.exists('event',{type:oneOf(decidedTypes),subject:String(q.seq)}))return;
  const approve=/^\s*approve\b/i.test(String(e.data.text??''));
  const by=from.kind==='person'?{login:String(from.login)}:{token:String(from.name),scope:'operator'};
  if((asked as WaiverProposal).kind==='waiver'){
   const proposal=asked as WaiverProposal;
   let outcome:string;
   if(!approve)outcome='denied';
   else try{
    // Approved for the draft and the reopen it was asked about: a later draft or reopen needs its own.
    const now=waivable(db,proposal);
    if(now.d.id!==proposal.draft||now.reopened.seq!==proposal.reopened)throw new Refused('stale',`The draft or the reopen of ${proposal.repo}#${proposal.number} changed since it was proposed; nothing written`);
    draftWaive(store,{task:proposal.task,pull_url:proposal.pull_url,why:proposal.why,by:{...by,proposed:String(q.from.name??'the lead')}});
    outcome='waived';
   }catch(err){outcome=`refused: ${(err as Error).message}`.slice(0,500)}
   store.write(emit=>{
    emit(waiverDecided,String(q.seq),{task:proposal.task,pull_url:proposal.pull_url,draft:proposal.draft,outcome,by},false);
    const text=outcome==='waived'?`${proposal.pull_url} (task ${proposal.task}) is waived for the draft of ${proposal.repo}#${proposal.number}, as approved.`
     :outcome==='denied'?`${proposal.pull_url} keeps blocking the draft of ${proposal.repo}#${proposal.number}: denied.`:`${proposal.pull_url} could not be waived (${outcome}).`;
    emit('room.message',PROPOSALS_ROOM,{from:{kind:LEAD_WIRE,name:'hub'},kind:'note',text,mentions:[]},false);
   });
   return;
  }
  if((asked as ScopeProposal).kind==='scope'){
   const proposal=asked as ScopeProposal;
   const say=(text:string)=>store.write(emit=>{emit('room.message',PROPOSALS_ROOM,{from:{kind:LEAD_WIRE,name:'hub'},kind:'note',text,mentions:[]},false)});
   let outcome:string;
   if(!approve)outcome='denied';
   else try{
    if(typeof proposal.state!=='string')throw new Refused('stale',`The proposal does not record the state of ${proposal.pull_url} it was checked against: propose it again; nothing written`);
    const pin=proposal.head===undefined?{}:{head:proposal.head,review:proposal.review};
    correctScope(store,{task:proposal.task,pull_url:proposal.pull_url,scope:proposal.scope,...pin,why:proposal.why,expect:proposal.state,by:{...by,proposed:String(q.from.name??'the lead')}});
    outcome='corrected';
   }
   catch(err){outcome=`refused: ${(err as Error).message}`.slice(0,500)}
   store.write(emit=>{emit(scopeDecided,String(q.seq),{task:proposal.task,pull_url:proposal.pull_url,scope:proposal.scope,outcome,by},false)});
   say(outcome==='corrected'?`Task ${proposal.task}'s pull request ${proposal.pull_url} is recorded as partial work (${proposal.scope}), as approved.`
    :outcome==='denied'?`Task ${proposal.task}'s scope stays as it is: denied.`:`Task ${proposal.task}'s scope could not be corrected (${outcome}).`);
   return;
  }
  if((asked as FindingProposal).kind==='finding'){
   const proposal=asked as FindingProposal;
   const say=(text:string)=>store.write(emit=>{emit('room.message',PROPOSALS_ROOM,{from:{kind:LEAD_WIRE,name:'hub'},kind:'note',text,mentions:[]},false)});
   // Decided at once, so a second answer changes nothing; the issue is filed after.
   store.write(emit=>{emit(findingDecided,String(q.seq),{finding:proposal.finding,repo:proposal.repo,outcome:approve?'approved':'denied',by},false)});
   if(!approve){say(`Finding ${proposal.finding} of ${proposal.repo} is not filed: denied.`);return}
   if(!filer){say(`Finding ${proposal.finding} could not be filed: not available.`);return}
   void filer.file(proposal.finding,by,proposal.why??null)
    .then(r=>say(`Finding ${proposal.finding} of ${proposal.repo} is filed as ${r.url}, as approved.`))
    .catch(err=>say(`Finding ${proposal.finding} could not be filed (${String((err as Error)?.message??err).slice(0,300)}).`));
   return;
  }
  if((asked as ProjectProposal).kind==='project'){
   const proposal=asked as ProjectProposal;
   let outcome:string;
   if(!approve)outcome='denied';
   else if(!switcher)outcome='refused: not available';
   else try{switcher.set(proposal.repo,proposal.active,by);outcome=proposal.active?'on':'off'}
   catch(err){outcome=`refused: ${(err as Error).message}`.slice(0,500)}
   store.write(emit=>{
    emit(projectDecided,String(q.seq),{repo:proposal.repo,active:proposal.active,outcome,by},false);
    const text=outcome==='denied'?`${proposal.repo} stays ${proposal.active?'off':'on'}: denied.`
     :outcome.startsWith('refused')?`${proposal.repo} could not be turned ${proposal.active?'on':'off'} (${outcome}).`:`${proposal.repo} is ${outcome} now, as approved.`;
    emit('room.message',PROPOSALS_ROOM,{from:{kind:LEAD_WIRE,name:'hub'},kind:'note',text,mentions:[]},false);
   });
   return;
  }
  const proposal=asked as RoleProposal;
  let outcome:string,version:number|undefined;
  if(approve){
   try{
    const refused=builtinRefusal(db,proposal.name,proposal.project,proposal.prompt);
    if(refused)throw new Refused('invalid',refused);
    version=coord.defineRole(proposal.name,proposal.prompt,by,proposal.project??null,proposal.requires,
     {...proposal.model!==undefined?{model:proposal.model}:{},...proposal.effort!==undefined?{effort:proposal.effort}:{}});
    outcome='defined';
   }catch(err){outcome=`refused: ${(err as Error).message}`.slice(0,500)}
  }else outcome='denied';
  store.write(emit=>{
   emit(decidedType,String(q.seq),{name:proposal.name,...proposal.project?{project:proposal.project}:{},outcome,...version!==undefined?{version}:{},by},false);
   const text=outcome==='defined'?`Role ${proposal.name}${proposal.project?` of ${proposal.project}`:''} is defined, version ${version}, as approved.`
    :outcome==='denied'?`The role ${proposal.name} was not defined: denied.`:`The role ${proposal.name} could not be defined (${outcome}).`;
   emit('room.message',PROPOSALS_ROOM,{from:{kind:LEAD_WIRE,name:'hub'},kind:'note',text,mentions:[]},false);
  });
 }

 // The lead asks the operators to file a finding as an issue. Nothing is filed until one approves.
 function proposeFinding(who:Speaker,p:{finding:number,why?:string}):{proposed:true,request:number,room:string,already?:true}|{finding:number,url:string|null,already:true}{
  if(!filer)throw new Refused('invalid','Not available');
  const f=filer.get(p.finding);
  if(!f)throw new Refused('not-found',`No finding ${p.finding}`);
  if(f.state==='filed')return {finding:f.id,url:f.issue_url,already:true};
  if(f.state!=='open')throw new Refused('invalid',`Finding ${f.id} is ${f.state}: only an open finding is filed`);
  const proposal:FindingProposal={kind:'finding',finding:f.id,repo:f.repo,title:f.title,...p.why?{why:p.why.slice(0,500)}:{}};
  const had=open(proposal);
  if(had!==null)return {proposed:true,request:had,room:PROPOSALS_ROOM,already:true};
  store.write(emit=>createRoom(emit,store,PROPOSALS_ROOM,false));
  const text=[`The lead (${who.kind==='lead'?who.name:'a token'}) proposes filing finding ${f.id} of ${f.repo} as a GitHub issue:`,'',
   `> ${f.severity}${f.path?` ${f.path}${f.line?`:${f.line}`:''}`:''}: ${f.title}`,
   `Reported ${f.reports} time${f.reports===1?'':'s'} by agents outside their task.`,
   p.why?`Why: ${p.why.slice(0,500)}`:'',
   '','Answer approve to file it (no work starts until someone gives it to agents), or deny.'].filter((l,i,a)=>l!==''||a[i-1]!=='').join('\n');
  const q=rooms.ask(who,PROPOSALS_ROOM,'operators',text,{options:['approve','deny'],proposal});
  return {proposed:true,request:q.seq,room:PROPOSALS_ROOM};
 }
 // The lead asks the operators to record a legacy pull request as partial work. Nothing changes until one approves.
 function proposeScope(who:Speaker,p:{task:number,pull_url:string,scope:CorrectableScope,head?:string,review?:number,why:string}):{proposed:true,request:number,room:string,already?:true}{
  const {t,pin}=scopeCorrection(db,p);
  const proposal:ScopeProposal={kind:'scope',task:t.id,repo:t.repo,number:t.number,pull_url:t.pull_url!,scope:p.scope,
   ...pin?{head:pin.head,review:pin.review}:{},state:scopeState(db,{pull_url:t.pull_url!,...pin?{review:pin.review}:{}}),why:p.why.slice(0,500)};
  const had=open(proposal);
  if(had!==null)return {proposed:true,request:had,room:PROPOSALS_ROOM,already:true};
  store.write(emit=>createRoom(emit,store,PROPOSALS_ROOM,false));
  const text=[`The lead (${who.kind==='lead'?who.name:'a token'}) proposes recording ${t.pull_url} (task ${t.id}) as partial work (${p.scope}), not a fix of ${t.repo}#${t.number}: it then no longer blocks publishing a fix of the issue. Nothing changes on GitHub.`+
   (pin?` It has corrections pushed to it: this is for its ${pin.mode} head ${pin.head}, as review task ${pin.review} approved it there; it blocks again if the head moves, and approval is refused if the head, its corrections or the review change first.`:''),
   `Why: ${p.why.slice(0,500)}`,'','Answer approve to record it, or deny.'].join('\n');
  const q=rooms.ask(who,PROPOSALS_ROOM,'operators',text,{options:['approve','deny'],proposal});
  return {proposed:true,request:q.seq,room:PROPOSALS_ROOM};
 }
 // The lead asks the operators to waive a merged pull request for a reopened issue's draft. Nothing changes until one approves.
 function proposeWaiver(who:Speaker,p:{task:number,pull_url:string,why:string}):{proposed:true,request:number,room:string,already?:true}{
  const {t,d,reopened}=waivable(db,p);
  const proposal:WaiverProposal={kind:'waiver',task:t.id,repo:d.repo,number:d.number,pull_url:t.pull_url!,draft:d.id,reopened:reopened.seq,why:p.why.slice(0,500)};
  const had=open(proposal);
  if(had!==null)return {proposed:true,request:had,room:PROPOSALS_ROOM,already:true};
  store.write(emit=>createRoom(emit,store,PROPOSALS_ROOM,false));
  const text=[`The lead (${who.kind==='lead'?who.name:'a token'}) proposes waiving ${t.pull_url} (task ${t.id}, merged) for the draft of ${d.repo}#${d.number}: the issue was reopened after it merged${reopened.by?` (by ${reopened.by})`:''}, `+
   `and the new draft would then be published as the issue's next pull request once nothing else blocks it and its approvals came after the reopen. The merged pull request stays a fix on record; nothing changes on GitHub.`,
   `Why: ${p.why.slice(0,500)}`,'','Answer approve to waive it for this draft, or deny.'].join('\n');
  const q=rooms.ask(who,PROPOSALS_ROOM,'operators',text,{options:['approve','deny'],proposal});
  return {proposed:true,request:q.seq,room:PROPOSALS_ROOM};
 }
 store.listen(e=>{try{decide(e)}catch{}});
 return {propose,proposeProject,proposeFinding,proposeScope,proposeWaiver};
}
export type Proposals=ReturnType<typeof proposals>;
