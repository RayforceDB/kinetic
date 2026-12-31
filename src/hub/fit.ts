// A tool's answer made to fit what the lead can read (HUB.md, The lead's tools). Its client puts a larger answer in a
// file, which a lead with only the hub's tools cannot open: it sees an error or the first lines. So the hub itself leaves
// out the largest parts, and says what is missing and how to get it. Operators' and agents' answers are never cut.

/** How long an answer to the lead is at most, as JSON. */
export const answerLimit=45_000;
// Kept from their newest end; other lists are kept from their start.
const newestLast=new Set(['journal','thread','comments','reviews','inline_comments','messages','attempts','revisions','timeline']);
const how:Record<string,string>={journal:'the agent\'s session, not needed for its report',output:'read a completed report with task_get and report_from:0',patch:'read it with task_patch_read'};
const size=(v:unknown)=>JSON.stringify(v)?.length??0;
const clip=(s:string,n:number)=>s.slice(0,n).replace(/[\uD800-\uDBFF]$/,'')+'…';
// The most of a list's items, from one end, that take at most room.
function part(list:unknown[],room:number,end:boolean){
 const out:unknown[]=[];
 for(let used=2,i=0;i<list.length;i++){
  const v=list[end?list.length-1-i:i];
  if((used+=size(v)+1)>room)break;
  out.push(v);
 }
 return end?out.reverse():out;
}
function cut(value:Record<string,unknown>,limit:number,at:string,said:string[]):Record<string,unknown>{
 const out={...value},done=new Set<string>(['your_notes']);
 for(let total=size(out);total>limit;total=size(out)){
  // The journal first: it is the longest and the least needed; then whatever is largest.
  const k=!done.has('journal')&&'journal' in out?'journal':Object.keys(out).filter(k=>!done.has(k)).sort((a,b)=>size(out[b])-size(out[a]))[0];
  if(k===undefined)break;
  done.add(k);
  const v=out[k],name=at+k,room=Math.max(1000,limit-(total-size(v))-200),more=how[k]?` (${how[k]})`:'';
  if(size(v)<=1000){if(k==='journal')continue;break}
  if(Array.isArray(v)){
   const kept=part(v,room,newestLast.has(k));
   out[k]=kept;said.push(`${name}: ${newestLast.has(k)?'newest':'first'} ${kept.length} of ${v.length}${more}`);
  }else if(typeof v==='string'){
   // Quotes and line ends take more room in JSON than in the text.
   const kept=clip(v,Math.floor(room*v.length/size(v)));
   out[k]=kept;said.push(`${name}: first ${kept.length-1} of ${v.length} characters${more}`);
  }else if(v&&typeof v==='object')out[k]=cut(v as Record<string,unknown>,room,name+'.',said);
 }
 return out;
}
/** value, or as much of it as limit lets through, and what was left out (null: nothing). A list is kept from its start: ask on from the last seq. */
export function fit(value:unknown,limit=answerLimit):{value:unknown,left:string|null}{
 if(!value||typeof value!=='object'||size(value)<=limit)return {value,left:null};
 if(Array.isArray(value)){
  // At least one: the next read goes on from it.
  const some=part(value,limit,false),kept=some.length?some:value.slice(0,1).map(v=>v&&typeof v==='object'&&!Array.isArray(v)?cut(v as Record<string,unknown>,limit,'',[]):v);
  const seq=(kept.at(-1) as {seq?:unknown}|undefined)?.seq;
  return {value:kept,left:`This answer is the first ${kept.length} of ${value.length}: the rest did not fit. ${Number.isSafeInteger(seq)?`Go on with since: ${seq}.`:'Ask for less at once (limit, repo, state).'}`};
 }
 const said:string[]=[],out=cut(value as Record<string,unknown>,limit,'',said);
 return {value:out,left:said.length?`Left out, as the whole answer did not fit: ${said.join('; ')}.`:null};
}
