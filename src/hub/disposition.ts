// What becomes of a draft after "No more rounds" (HUB.md, Drafts, Rounds): one decision for the revision it is at, the
// lead's first, then people's. It is kept on the draft (draft.disposition) from the refusal until it is recorded, or a
// newer revision, one more round or the draft's end overtakes it; a revision that only brings the draft up to its base is
// no newer one here. Recording one runs nothing by itself: it opens no writer, publishes nothing, closes nothing, and holds
// and reviews stand as they are. Until it is to be published as it is, the hub neither publishes nor merges it by itself
// (drafts.ts, handsOff). drafts.ts keeps it, rooms.ts reads the answers here.
export type DispositionChoice='take-over'|'publish'|'close';
export type DecidedBy={kind:'person'|'operator'|'lead',name:string};
// since: when the rounds were refused. rounds: the question about rounds that was refused. question: the hub's question
// about this decision, null until it is asked (after an upgrade: one per project at a time, drafts.ts askUndecided).
// choice, why, by, at: what was decided, null in why when a person gave no reason.
export type Disposition={revision:number,since:number,rounds:number|null,question:number|null,choice?:DispositionChoice,why?:string|null,by?:DecidedBy,at?:number};
export const parseDisposition=(v:string|null|undefined):Disposition|null=>{try{const d=v?JSON.parse(v):null;return d&&Number.isSafeInteger(d.revision)?d:null}catch{return null}};

export const TAKE='Take it over',PUBLISH_AS_IS='Publish it as it is',CLOSE='Close it';
export const labelOf:Record<DispositionChoice,string>={'take-over':TAKE,publish:PUBLISH_AS_IS,close:CLOSE};
// Where a draft is: its pull request once it is published, and whether its latest revision is on it.
export type Where={pull:string|null,out:boolean};
// The answers, each with what follows it.
export const dispositionOptions=({pull,out}:Where)=>[
 {label:TAKE,detail:`Whoever takes it over finishes it outside Kinetic${pull?`, on ${pull}`:''}. The hub starts no agent on it, publishes nothing of it and does not merge it by itself meanwhile.`},
 {label:PUBLISH_AS_IS,detail:out?'No more work is done on it: it is merged as it is once its checks and reviews allow it, and no agent starts on what they still ask for.':`No more work is done on it: it goes out ${pull?`to ${pull}`:'as a pull request'} once every required review approved it. A hold or a missing approval still stops it, and no agent starts on what a review asked for.`},
 {label:CLOSE,detail:`The work ends here: whoever decides this closes ${pull?'the pull request or the issue':'the issue'}. The hub closes nothing by itself, and neither publishes nor merges it.`}];

const nameOf=(by:DecidedBy|undefined)=>by?.kind==='lead'?`the lead (${by.name})`:by?.name??'whoever decided it';
// Who does what next, for the backlog, the room and lead_actions.
export function actsNext(x:Pick<Disposition,'choice'|'by'>,{pull,out}:Where):string{
 if(!x.choice)return 'the lead says whether to take it over, publish it as it is or close it, and the maintainers and operators do if the lead has not in time';
 if(x.choice==='take-over')return `${nameOf(x.by)} finishes it outside Kinetic${pull?`, on ${pull}`:''}, and the hub starts no agent on it, publishes nothing of it and does not merge it by itself`;
 if(x.choice==='publish')return out?'it is merged as it is, by a person or the lead, once its checks and reviews allow it':`it goes out${pull?` to ${pull}`:''} once every required review approved it and nothing holds it; no agent starts on what a review asked for`;
 return `${nameOf(x.by)} or a maintainer closes ${pull??'the issue'} on GitHub`;
}
// What was decided, as said in the room and the backlog.
export const decisionSaid=(x:Disposition)=>`${nameOf(x.by)} decided to ${x.choice==='take-over'?'take it over':x.choice==='publish'?'publish it as it is':'close it'}${x.at?` on ${minute(x.at)}`:''}${x.why?`: ${x.why}`:''}`;
export const minute=(ms:number)=>`${new Date(ms).toISOString().slice(0,16).replace('T',' ')} UTC`;

// Which of the three an answer picks, and the reason after it; null when it picks none. The option picked (choice) is it,
// whatever the text adds. A text alone has to begin with a whole label, then nothing, or the reason after a sign or
// "because"; one that takes it back at once ("Close it: not yet") picks nothing.
const hesitant=/^\(?(?:no|not (?:yet|now|sure)|wait|maybe|perhaps|later)\b\s*(?:$|[^\p{L}\p{N}\s])/iu;
export function dispositionSaid(choice:unknown,text:unknown):{choice:DispositionChoice,why:string|null}|null{
 const said=String(text??'').trim(),picked=typeof choice==='string'?choice.trim().toLowerCase():'';
 for(const [name,label] of Object.entries(labelOf) as [DispositionChoice,string][]){
  const begins=said.toLowerCase().startsWith(label.toLowerCase()),rest=begins?said.slice(label.length):said;
  if(picked?picked!==label.toLowerCase():!begins)continue;
  const why=rest.replace(/^[\s:;,.!–—-]+/,'').trim();
  if(!picked&&rest.trim()&&(!/^\s*(?:[:;,.!(\n–—-]|because\b)/i.test(rest)||hesitant.test(why)))return null;
  return {choice:name,why:/[\p{L}\p{N}]/u.test(why)?why.slice(0,2000):null};
 }
 return null;
}
