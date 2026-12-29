// What becomes of a draft after "No more rounds" (HUB.md, Drafts, Rounds): one decision for the revision it is at, the
// lead's first, then people's. It is kept on the draft (draft.disposition) from the refusal until it is recorded, or a
// newer revision, one more round or the draft's end overtakes it; a revision that only brings the draft up to its base is
// no newer one here. Recording one runs nothing by itself: it opens no writer, publishes nothing, closes nothing, and holds
// and reviews stand as they are. Until it is to be published as it is, the hub neither publishes nor merges it by itself
// (drafts.ts, handsOff). drafts.ts keeps it, rooms.ts reads the answers here.
// set-aside is the hub's own (drafts.ts, setAside): two approaches used their rounds, so nothing more is spent on it by itself.
export type DispositionChoice='take-over'|'publish'|'close'|'set-aside';
export type DecidedBy={kind:'person'|'operator'|'lead'|'hub',name:string};
// Whether a person's word (or an operator token's) made the decision: what the lead does not act against.
export const byPeople=(x:Pick<Disposition,'by'>)=>x.by?.kind==='person'||x.by?.kind==='operator';
// since: when the rounds were refused. rounds: the question about rounds that was refused. question: the hub's question
// about this decision, null until it is asked (after an upgrade: one per project at a time, drafts.ts askUndecided).
// choice, why, by, at: what was decided, null in why when a person gave no reason.
export type Disposition={revision:number,since:number,rounds:number|null,question:number|null,choice?:DispositionChoice,why?:string|null,by?:DecidedBy,at?:number};
export const parseDisposition=(v:string|null|undefined):Disposition|null=>{try{const d=v?JSON.parse(v):null;return d&&Number.isSafeInteger(d.revision)?d:null}catch{return null}};

export const TAKE='Take it over',PUBLISH_AS_IS='Publish it as it is',CLOSE='Close it';
export const labelOf:Record<Exclude<DispositionChoice,'set-aside'>,string>={'take-over':TAKE,publish:PUBLISH_AS_IS,close:CLOSE};
// Where a draft is: its pull request once it is published, and whether its latest revision is on it.
export type Where={pull:string|null,out:boolean};
// The answers, each with what follows it.
export const dispositionOptions=({pull,out}:Where)=>[
 {label:TAKE,detail:`Whoever takes it over finishes it outside Kinetic${pull?`, on ${pull}`:''}. The hub starts no writer on it by itself (reviews already due may still run), publishes nothing of it and does not merge it by itself meanwhile.`},
 {label:PUBLISH_AS_IS,detail:out?'No more work is done on it: it is merged as it is once its checks and reviews allow it, and no agent starts on what they still ask for.':`No more work is done on it: it goes out ${pull?`to ${pull}`:'as a pull request'} once every required review approved it. A hold or a missing approval still stops it, and no agent starts on what a review asked for.`},
 {label:CLOSE,detail:`The work ends here: whoever decides this closes ${pull?'the pull request or the issue':'the issue'}. The hub closes nothing by itself, and neither publishes nor merges it.`}];

const nameOf=(by:DecidedBy|undefined)=>by?.kind==='lead'?`the lead (${by.name})`:by?.name??'whoever decided it';
// Who does what next, for the backlog, the room and lead_actions.
export function actsNext(x:Pick<Disposition,'choice'|'by'>,{pull,out}:Where):string{
 if(!x.choice)return 'the lead says whether to take it over, publish it as it is or close it, and the maintainers and operators do if the lead has not in time';
 if(x.choice==='set-aside')return `nobody has to act: the hub takes it up once more by itself when its base branch changes the same code${pull?`, and neither publishes nor merges ${pull} meanwhile`:''}; an operator or a maintainer may give a writer any time`;
 if(x.choice==='take-over')return `${nameOf(x.by)} finishes it outside Kinetic${pull?`, on ${pull}`:''}, and the hub starts no writer on it by itself, publishes nothing of it and does not merge it by itself`;
 if(x.choice==='publish')return out?'it is merged as it is, by a person or the lead, once its checks and reviews allow it':`it goes out${pull?` to ${pull}`:''} once every required review approved it and nothing holds it; no agent starts on what a review asked for`;
 return `${nameOf(x.by)} or a maintainer closes ${pull??'the issue'} on GitHub`;
}
// What was decided, as said in the room and the backlog.
export const decisionSaid=(x:Disposition)=>`${nameOf(x.by)} decided to ${x.choice==='take-over'?'take it over':x.choice==='publish'?'publish it as it is':x.choice==='set-aside'?'set it aside':'close it'}${x.at?` on ${minute(x.at)}`:''}${x.why?`: ${x.why}`:''}`;
export const minute=(ms:number)=>`${new Date(ms).toISOString().slice(0,16).replace('T',' ')} UTC`;

// Whether an answer picks a label: the reason after it, null when it does not pick it. The option picked (choice) is it,
// whatever the text adds. A text alone has to begin with the whole label, then nothing, or the reason after a sign or
// "because"; one that takes it back at once ("Close it: not yet", "One more round: no thanks", whatever follows), or asks, picks nothing.
// A reason that only begins with such a word picks it ("Close it: no longer needed", "Close it: not needed").
const hesitant=/^\(?(?:(?:no|nope|later|maybe|perhaps)\b\s*(?:$|[^\p{L}\p{N}\s]|(?:thanks?|thank\s+you|please|not|need|way)\b)|not\s+(?:yet|now|sure|so\s+fast|really|today|this)\b|(?:wait|hold\s+on|hang\s+on|don'?t|do\s+not|never\s?mind|let'?s\s+not)\b)/iu;
// A text alone that asks something ("Publish it as it is, even though tests fail?", "One more round?") picks nothing either:
// a question back is no decision, whatever it names. A "?" that ends no sentence of its own asks nothing: one in a link
// ("see https://github.com/o/p/actions/runs/1?pr=3"), in a word ("?diff=split") or in an aside ("(why keep it?)"). One
// that ends the text after a link still asks ("see https://example.com/x?").
export const asks=(text:unknown)=>{
 let s=String(text??'').replace(/\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S*[^\s?!.,:;)\]"'”’»]/giu,' ');
 for(let t='';t!==s;)[t,s]=[s,s.replace(/\([^()]*\)|\[[^[\]]*\]/gu,' ')];
 return /\?+(?=$|[\s"'”’»)\]])/u.test(s);
};
// The options the hub asks people to pick from about a draft: its rounds, its checks and what becomes of it.
const optionLabels=[TAKE,PUBLISH_AS_IS,CLOSE,'One more round','No more rounds','Give another round'];
const either=(s:string)=>s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ');
// A text alone that names its option and then weighs another ("Publish it as it is, or close it. I haven't decided.",
// "One more round, or no more rounds") or says it is undecided picks nothing: only a choice in so many words does. A
// reason after a colon may name another option ("Take it over: I will close it if nobody does"), not set it beside.
export function undecidedSaid(label:string,text:unknown):boolean{
 const said=String(text??'').trim(),rest=said.slice(label.length),words=either(rest),mine=either(label).trim();
 if(/\b(?:(?:have|has|had)(?:n'?t| not)(?: yet)? decided|(?:not|un|yet to be|still to be|to be) decided|undecided|not sure (?:which|whether|if)|can'?t decide|cannot decide)\b/iu.test(rest))return true;
 if(/^\s*(?:or|either|and or|vs|versus)\b/.test(words)||/\b(?:or|either|versus|vs)\b\s*$/.test(words))return true;
 const others=optionLabels.map(l=>either(l).trim()).filter(l=>l!==mine&&!mine.includes(l)&&!l.includes(mine));
 const colon=/^\s*[:\n]/.test(rest)||/^\s*because\b/i.test(rest);
 return others.some(l=>new RegExp(`(?:^|\\b(?:or|either|versus|vs|and or)\\s+(?:to\\s+)?)${l}\\b`).test(words.trim())||!colon&&words.includes(` ${l}`));
}
export function picks(label:string,choice:unknown,text:unknown):string|null{
 const said=String(text??'').trim(),picked=typeof choice==='string'?choice.trim().toLowerCase():'';
 const begins=said.toLowerCase().startsWith(label.toLowerCase()),rest=begins?said.slice(label.length):said;
 if(picked?picked!==label.toLowerCase():!begins||asks(said)||undecidedSaid(label,said))return null;
 const why=rest.replace(/^[\s:;,.!–—-]+/,'').trim();
 return !picked&&rest.trim()&&(!/^\s*(?:[:;,.!(\n–—-]|because\b)/i.test(rest)||hesitant.test(why))?null:why;
}
// Which of the three an answer picks, and why, whole (a message is at most 16 KiB, rooms.ts textLimit); null when it picks none.
export function dispositionSaid(choice:unknown,text:unknown):{choice:DispositionChoice,why:string|null}|null{
 for(const [name,label] of Object.entries(labelOf) as [keyof typeof labelOf,string][]){
  const why=picks(label,choice,text);
  if(why!==null)return {choice:name,why:/[\p{L}\p{N}]/u.test(why)?why:null};
 }
 return null;
}
