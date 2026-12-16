import {isEffort,isRequires,isRoleName,isTier,LEAD_WIRE,limits,type Effort,type Tier} from '../shared/bus';
import type {Access} from './access';
import {builtinRefusal,catalogRole} from './catalog';
import {Refused,type Coordinator} from './coordinator';
import {createRoom,type Rooms,type Speaker} from './rooms';
import type {HubEvent,Store} from './store';
import {tokenScope} from './tokens';

// The lead proposes roles; operators decide (HUB.md, Roles; design/room-first.md E). A role is a
// lasting way of working, so a lead token's role_define (MCP, or role.define on the bus) defines
// nothing by itself: it asks the operators in #operators (a private room) with the choices approve
// and deny, which puts it on every operator's "Needs you". The question carries the proposal; the
// first answer by an operator (signed in, or with an operator token) decides it, and approve
// defines the role as the operator's change. Operators' own role_define and the board act at once.

export const PROPOSALS_ROOM='#operators';
export type RoleProposal={name:string,prompt:string,project?:string|null,requires?:string[],model?:Tier|null,effort?:Effort|null,why?:string};
const decidedType='role.proposal.decided';

export function proposals(store:Store,coord:Coordinator,rooms:Rooms,access?:Access){
 const {db}=store;
 // The same proposal still open: the question that asks it.
 const open=(p:RoleProposal)=>db.query<{seq:number},[string,string]>(`SELECT e.seq FROM event e WHERE e.subject=? AND e.type='room.message'
  AND json_extract(e.data,'$.kind')='question' AND json_extract(e.data,'$.proposal') IS NOT NULL AND json_extract(e.data,'$.proposal')=?
  AND NOT EXISTS (SELECT 1 FROM event d WHERE d.type='${decidedType}' AND d.subject=CAST(e.seq AS TEXT)) ORDER BY e.seq DESC LIMIT 1`).get(PROPOSALS_ROOM,JSON.stringify(p))?.seq??null;

 function propose(who:Speaker,p:RoleProposal):{proposed:true,request:number,room:string,already?:true}{
  if(!isRoleName(p.name))throw new Refused('invalid','Role names are lowercase letters, digits and dashes, starting with a letter, at most 32');
  if(typeof p.prompt!=='string'||!p.prompt.trim()||Buffer.byteLength(p.prompt)>limits.prompt)throw new Refused('invalid',`A prompt is 1 to ${limits.prompt} bytes`);
  if(p.requires!==undefined&&!isRequires(p.requires))throw new Refused('invalid','requires is a list of what tasks need on a node');
  if(p.model!=null&&!isTier(p.model))throw new Refused('invalid','model is a tier: fast, standard or strong');
  if(p.effort!=null&&!isEffort(p.effort))throw new Refused('invalid','effort is low, medium, high, xhigh or max');
  const builtin=builtinRefusal(db,p.name,p.project,p.prompt);
  if(builtin)throw new Refused('invalid',builtin);
  const proposal:RoleProposal={name:p.name,prompt:p.prompt,...p.project?{project:p.project}:{},...p.requires!==undefined?{requires:p.requires}:{},
   ...p.model!==undefined?{model:p.model}:{},...p.effort!==undefined?{effort:p.effort}:{},...p.why?{why:p.why.slice(0,500)}:{}};
  const had=open(proposal);
  if(had!==null)return {proposed:true,request:had,room:PROPOSALS_ROOM,already:true};
  store.write(emit=>createRoom(emit,store,PROPOSALS_ROOM,false));
  const current=coord.roleIn(p.name,p.project??'');
  const scope=p.project?`for ${p.project}`:'hub-wide';
  const clip=(t:string,n:number)=>t.length>n?t.slice(0,n)+'\n… (cut; the whole prompt is in the proposal)':t;
  const text=[`The lead (${who.kind==='lead'?who.name:'a token'}) proposes ${current?`a new version of the role ${p.name} (now version ${current.version})`:`a new role, ${p.name},`} ${scope}.`,
   p.why?`Why: ${p.why.slice(0,500)}`:'',
   catalogRole(p.name)?'':'Roles are lasting ways of working; what one task needs goes in its instructions. Approve only a role worth keeping.',
   [p.requires?.length?`requires ${p.requires.join(', ')}`:'',p.model?`model ${p.model}`:'',p.effort?`effort ${p.effort}`:''].filter(Boolean).join(', '),
   '','```',clip(p.prompt.replace(/```/g,"'''"),12_000),'```','','Answer approve to define it, or deny.'].filter((l,i,a)=>l!==''||a[i-1]!=='').join('\n');
  const q=rooms.ask(who,PROPOSALS_ROOM,'operators',text,{options:['approve','deny'],proposal});
  return {proposed:true,request:q.seq,room:PROPOSALS_ROOM};
 }

 // Whether whoever answered is an operator: a person the hub knows as one, or an operator's token.
 const operator=(from:Record<string,unknown>)=>from.kind==='person'&&typeof from.login==='string'?!!access?.operator({kind:'person',login:from.login,account:null})
  :(from.kind==='lead'||from.kind==='brain')&&typeof from.name==='string'&&from.name!=='hub'&&!!db.query('SELECT 1 FROM token WHERE name=? AND revoked_at IS NULL').get(from.name)&&tokenScope(db,from.name)==='operator';

 function decide(e:HubEvent){
  if(e.type!=='room.message'||e.subject!==PROPOSALS_ROOM||e.data.kind!=='answer'||typeof e.data.reply_to!=='number')return;
  const from=(e.data.from??{}) as Record<string,unknown>;
  if(!operator(from))return;
  const q=rooms.message(e.data.reply_to);
  if(!q||q.kind!=='question')return;
  const proposal=store.since(q.seq-1,1)[0]?.data?.proposal as RoleProposal|undefined;
  if(!proposal||db.query(`SELECT 1 FROM event WHERE type='${decidedType}' AND subject=?`).get(String(q.seq)))return;
  const approve=/^\s*approve\b/i.test(String(e.data.text??''));
  const by=from.kind==='person'?{login:String(from.login)}:{token:String(from.name),scope:'operator'};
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
 store.listen(e=>{try{decide(e)}catch{}});
 return {propose};
}
export type Proposals=ReturnType<typeof proposals>;
