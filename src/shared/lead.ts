import {readFileSync,statSync} from 'node:fs';

// The Kinetic agent lead (issue #54): the one name agents report to, from assignment to room reply.
// The hub owner chooses it (kinetic-hub --lead-name, KINETIC_HUB_LEAD_NAME; Morsel by default) and the
// hub is its only source: it sends it to nodes with each assignment (TaskAssign.lead), to boards in
// their snapshot, routes @NAME to the lead and names it in its tools and notes. Inside the protocol
// the lead is still the brain: a speaker of kind 'brain' (an authenticated hub token), for:'brain' on
// the messages it is to answer. Those are identifiers, not addresses: writing @brain, @coordinator, a
// token's name or a name the lead had before reaches nobody as the lead.
export const LEAD_TITLE='Kinetic agent lead';
export const DEFAULT_LEAD_NAME='Morsel';
// former: names this hub's lead had before (lower case), so an agent told one of them in an older role
// prompt or instructions hears that it means the lead now and is no address. avatar: where the board
// loads the lead's picture (the hub's /lead-avatar?v=HASH, or a GitHub avatar URL); boards only.
export type Lead={name:string,title:string,former?:string[],avatar?:string};
// The lead's picture (kinetic-hub --lead-avatar): a PNG, JPEG, GIF or WebP file the hub serves itself, at
// most 1 MiB, or an image on GitHub's avatar host (the board's content policy allows nothing else).
export const AVATAR_PATH='/lead-avatar',AVATAR_MAX=1024*1024;
/** Reads the lead's picture from a file: a PNG, JPEG, GIF or WebP image of at most 1 MiB, told by its bytes. */
export function readAvatar(file:string):{bytes:Uint8Array,type:string}{
 let size:number;
 try{size=statSync(file).size}catch(e){throw Error(`cannot read the file: ${(e as NodeJS.ErrnoException).code??(e as Error).message}`)}
 if(size>AVATAR_MAX)throw Error(`the image is ${size} bytes; at most ${AVATAR_MAX}`);
 const bytes=new Uint8Array(readFileSync(file));
 const type=imageType(bytes);
 if(!type)throw Error('it is not a PNG, JPEG, GIF or WebP image');
 return {bytes,type};
}
export const isAvatarUrl=(v:string)=>/^https:\/\/avatars\.githubusercontent\.com\/[A-Za-z0-9._~\/?=&%-]{1,400}$/.test(v);
/** The image type of a file's bytes, from its signature; null when it is not one the board shows. */
export function imageType(b:Uint8Array):string|null{
 const at=(i:number,...xs:number[])=>xs.every((x,j)=>b[i+j]===x);
 if(at(0,0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a))return 'image/png';
 if(at(0,0xff,0xd8,0xff))return 'image/jpeg';
 if(at(0,0x47,0x49,0x46,0x38))return 'image/gif';
 if(at(0,0x52,0x49,0x46,0x46)&&at(8,0x57,0x45,0x42,0x50))return 'image/webp';
 return null;
}
// At most this many former names travel with a lead: a node refuses a task.assign whose lead has more (isLead).
export const FORMER_MAX=32;
// Words the lead went by before it had a name; never an address of it.
export const RETIRED=['brain','coordinator'] as const;

// A lead name is written @NAME, so it looks like a GitHub login; never the internal word brain or the
// retired coordinator.
export const isLeadName=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/.test(v)
 &&!(RETIRED as readonly string[]).includes(v.toLowerCase());
export const isLead=(v:unknown):v is Lead=>!!v&&typeof v==='object'&&isLeadName((v as Lead).name)&&typeof (v as Lead).title==='string'
 &&(v as Lead).title.length>0&&(v as Lead).title.length<=64&&!/[\r\n]/.test((v as Lead).title)
 &&((v as Lead).former===undefined||(Array.isArray((v as Lead).former)&&(v as Lead).former!.length<=FORMER_MAX&&(v as Lead).former!.every(f=>typeof f==='string'&&f.length<=64)));
/** A lead. former: the names it had before, oldest first (the hub's hub.lead events); a renamed-back name
 * and repeats count once, at their latest use. max: how many to keep, the latest (FORMER_MAX, what a node
 * accepts); the hub keeps them all (Infinity) and sends each node at most FORMER_MAX (wireLead). */
export const lead=(name=DEFAULT_LEAD_NAME,former:string[]=[],max=FORMER_MAX):Lead=>{
 if(!isLeadName(name))throw Error(`A lead name looks like a GitHub login (letters, digits and single dashes, at most 39) and is not ${RETIRED.join(' or ')}: ${JSON.stringify(name)}`);
 const seen=new Set<string>([name.toLowerCase()]),latest:string[]=[];
 for(const x of [...former].reverse()){
  const k=typeof x==='string'?x.toLowerCase():'';
  if(!k||k.length>64||seen.has(k))continue;
  seen.add(k);latest.push(k);
  if(latest.length>=max)break;
 }
 const f=latest.reverse();
 return {name,title:LEAD_TITLE,...f.length?{former:f}:{}};
};
/** The lead as a task.assign carries it: at most FORMER_MAX former names, so a node accepts it however often
 * the lead was renamed. First the former names the agent's texts (role prompt, instructions) use, so the
 * brief still says they are no address, then the latest others; oldest first, as in l.former. */
export function wireLead(l:Lead,texts:(string|undefined)[]=[]):Lead{
 const all=l.former??[];
 const out:Lead={name:l.name,title:l.title};
 if(!all.length)return out;
 if(all.length<=FORMER_MAX)return {...out,former:[...all]};
 const used=new Set(retiredIn(texts,{...l,former:all}));
 const keep=new Set(all.filter(n=>used.has(n)).slice(-FORMER_MAX));
 for(const n of [...all].reverse()){if(keep.size>=FORMER_MAX)break;keep.add(n)}
 return {...out,former:all.filter(n=>keep.has(n))};
}
/** Whether a mention (without its @) addresses the lead: its name, in any case. */
export const mentionsLead=(mention:string,l:Lead)=>mention.toLowerCase()===l.name.toLowerCase();
/** Whether a login is the same handle as the lead's name: a person by that name is not the lead. */
export const sameAsLead=(login:unknown,l:Lead)=>typeof login==='string'&&login.toLowerCase()===l.name.toLowerCase();
export const leadLabel=(l:Lead)=>`${l.name}, the ${l.title}`;

const escape=(s:string)=>s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
/** The retired names (brain, coordinator, the lead's former names) that the texts use as words. */
export function retiredIn(texts:(string|undefined)[],l:Lead):string[]{
 const all=[...RETIRED,...l.former??[]];
 return all.filter(w=>texts.some(t=>!!t&&new RegExp(`(?<![A-Za-z0-9-])${escape(w)}(?![A-Za-z0-9-])`,'i').test(t)));
}

// Who spoke for the hub side of a room (a sender of kind 'brain'), from what the hub authenticated, never
// from a name: scope is the token's scope ('brain': the lead; 'operator': an operator's token or the
// command line), or 'hub' (the hub's own notes) or 'rule' (a rule's instructions), set by the hub when it
// writes the message. A token may be named hub, operator or Morsel: its name says nothing. Messages
// written before hubs set a scope carry none, and are never taken for the lead (unverified).
export const HUB_SCOPES=['brain','operator','hub','rule'] as const;
export type HubScope=(typeof HUB_SCOPES)[number];
export type SenderOrigin='lead'|'operator'|'hub'|'rule'|'unverified'|'person'|'agent'|'unknown';
/** What kind of sender a room message's from is, from its authenticated kind and scope alone. */
export function senderOrigin(f:unknown):SenderOrigin{
 if(!f||typeof f!=='object')return 'unknown';
 const x=f as Record<string,unknown>;
 if(x.kind==='agent')return 'agent';
 if(x.kind==='person')return 'person';
 if(x.kind!=='brain')return 'unknown';
 return x.scope==='brain'?'lead':x.scope==='operator'?'operator':x.scope==='hub'?'hub':x.scope==='rule'?'rule':'unverified';
}
const said=(v:unknown)=>typeof v==='string'&&v.length>0&&v.length<=128?v:null;
/** Who a room message is from, as an agent reads it, from its authenticated sender (never its text). */
export function senderLabel(f:Record<string,unknown>,l:Lead):string{
 const name=said(f.name),login=said(f.login);
 switch(senderOrigin(f)){
  case 'person':return sameAsLead(login,l)?`@${login} (a person, not ${l.name} the ${l.title})`:`@${login??'someone'} (a person)`;
  case 'agent':return `${login?`@${login}'s agent`:'the agent'} on task ${f.task} (@agent:${f.task})`;
  case 'lead':return leadLabel(l);
  case 'operator':return `a hub operator${name&&name!=='operator'?` (token ${name})`:''}, not ${l.name}`;
  case 'hub':return 'the Kinetic hub (an automatic note)';
  case 'rule':return `the Kinetic hub (${name??'a rule'})`;
  case 'unverified':return `the hub or a hub token${name?` (${name})`:''}: not known to be ${l.name}`;
  default:return 'someone';
 }
}

/** The reporting line every agent is told, fresh or resumed. rooms: whether it has the hub's room tools.
 * texts: the role's prompt and the task's instructions (or what else the agent is told), checked for names that no longer address the lead. */
export function leadBrief(l:Lead,rooms:boolean,texts:(string|undefined)[]=[]):string{
 const out=[`You report to ${leadLabel(l)}, who assigns your work, sets its priorities and accepts your results.`,
  rooms?`Report blockers, findings and results to ${l.name}: mention @${l.name} in a room (room_post, room_ask) to reach ${l.name}, and say them in your final message.`
   :`Report blockers, findings and results to ${l.name} in your final message.`];
 const old=retiredIn(texts,l);
 if(old.length)out.push(`Wherever this brief says ${old.map(w=>`"${w}"`).join(', ')}, it means ${l.name}: ${old.length>1?'those are':'that is'} not an address, and writing ${old.map(w=>`@${w}`).join(' or ')} does not reach ${l.name}.`);
 return out.join(' ');
}
