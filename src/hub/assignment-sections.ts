import {limits} from '../shared/bus';

// What an assignment tells its agent past the role, as whole sections (HUB.md, Room for the instructions; #292): the
// brief, and what the hub adds to it. All of them are mandatory: none is cut or left out. They go in instructions while
// they fit there (limits.instructions); those that do not are put, whole, at the end of the role's prompt of that one
// assignment (limits.prompt), said to be instructions, so they stand as they would there. Never the brief, and never
// related work: that is quoted data, and only ever takes the room instructions have left. The stored role is not touched.
// The one exception is the migration notes (supersession.ts), which come at falling sizes: they never keep a task waiting.
// What fits in neither place is not sent: the task waits (coordinator.ts, oversize) and the lead is told which bytes
// are too many (lead-actions.ts, brief-too-large), in sizes only.

// In the order an agent reads them.
const names={incomplete:'incomplete-save note',credit_sources:'credit sources',brief:'brief',agreed:'readiness record',scope:'scope',reported:'scope reported',criteria:'acceptance criteria',consolidation:'consolidation pins',migration:'migration notes'};
export type SectionName=keyof typeof names;
export type Section={name:SectionName,text:string};
export type Packed={prompt:string,instructions:Section[],moved:Section[]};
// remove: the fewest bytes that have to go: from the brief when shortening it is enough (by 'brief'), else from one of
// the other sections or the role's prompt, the brief left as it is (by 'other'). alone, by 'other': for each of those the
// lead can shorten (steps), the fewest bytes that are enough from it alone, if any are. remove is the least of these;
// without any, the fewest from all of them together.
// A subtask's prompt follows its role's in the same place: subtask_prompt is its size, role_prompt then the role's alone
// (a blank line is between them), and parent says whether the parent's agent can still spawn it again.
type Step='criteria'|'agreed'|'consolidation'|'credit_sources'|'role_prompt'|'subtask_prompt';
type Parent={task:number,can:'spawn'|'no-more-subtasks'|'ended'};
export type Subtask={prompt:string,parent:Parent};
export type Oversize={sections:Partial<Record<SectionName,number>>,role_prompt:number,subtask_prompt?:number,parent?:Parent,limits:{instructions:number,role_prompt:number},remove:number,by:'brief'|'other',alone?:Partial<Record<Step,number>>};

const bytes=(s:string)=>Buffer.byteLength(s);
export const joined=(parts:readonly string[])=>parts.filter(Boolean).join('\n\n');
const texts=(s:readonly Section[])=>s.map(x=>x.text);
const movedHead='## Part of the instructions for this task\n\nThese sections belong to the instructions for this task and are here only for lack of room there. '+
 'They stand as they would there: for this task only, and over general guidance above where they are more specific.';
const withMoved=(prompt:string,moved:readonly Section[])=>moved.length?joined([prompt,movedHead,...texts(moved)]):prompt;

// Every choice of sections to move: the fewest first, of as many the later ones first; the first moves none.
function choices(sections:readonly Section[]):{kept:Section[],moved:Section[]}[]{
 const movable=sections.filter(s=>s.name!=='brief');
 return Array.from({length:1<<movable.length},(_,mask)=>({mask,moved:movable.filter((_,i)=>mask&1<<i)}))
  .sort((a,b)=>a.moved.length-b.moved.length||b.mask-a.mask)
  .map(({moved})=>({kept:sections.filter(s=>!moved.includes(s)),moved}));
}
// keep: bytes of the instructions to leave free, for related work (coordinator.ts, packedFor).
export function pack(all:readonly Section[],prompt:string,keep=0):Packed|null{
 for(const {kept,moved} of choices(all)){
  const p=withMoved(prompt,moved);
  if(bytes(joined(texts(kept)))<=limits.instructions-keep&&bytes(p)<=limits.prompt)return {prompt:p,instructions:kept,moved};
 }
 return null;
}
// Why pack found no place for them all. subtask: whose prompt is the end of prompt, after the role's.
export function oversizeOf(all:readonly Section[],prompt:string,subtask?:Subtask):Oversize{
 const own=subtask?bytes(subtask.prompt):0,role=bytes(prompt)-(subtask?own+2:0);
 const brief=bytes(all.find(s=>s.name==='brief')?.text??'');
 let some=Infinity,other=Infinity;
 const alone:Partial<Record<Step,number>>={};
 const enough=(step:Step,n:number,size:number)=>{if(n<size&&n<(alone[step]??Infinity))alone[step]=n};
 for(const {kept,moved} of choices(all)){
  const over=bytes(joined(texts(kept)))-limits.instructions,past=Math.max(0,bytes(withMoved(prompt,moved))-limits.prompt);
  other=Math.min(other,Math.max(0,over)+past);
  // The whole brief takes the blank line beside it along.
  if(!past&&brief&&over<=brief+(kept.length>1?2:0))some=Math.min(some,over,brief);
  if(over<=0){enough('role_prompt',past,role);if(subtask)enough('subtask_prompt',past,own)}
  if(over<=0)for(const s of moved)if(s.name in steps)enough(s.name as Step,past,bytes(s.text));
  if(!past)for(const s of kept)if(s.name in steps)enough(s.name as Step,over,bytes(s.text));
 }
 return {sections:Object.fromEntries(all.map(s=>[s.name,bytes(s.text)])),role_prompt:role,...subtask?{subtask_prompt:own,parent:subtask.parent}:{},limits:{instructions:limits.instructions,role_prompt:limits.prompt},
  ...some<Infinity?{remove:some,by:'brief' as const}:{remove:Object.keys(alone).length?Math.min(...Object.values(alone)):other,by:'other' as const,alone}};
}
// For the lead: sizes only, never a word of any section. What it may shorten while the task waits, no cancellation among
// them. A task keeps the credit sources it was opened with, so those want the item given again once recorded anew. The
// incomplete-save note is never what is too long by itself: cancelling would only drop the saved work it is about.
// A subtask (subtaskSteps) is the exception: nothing changes its prompt once it is spawned.
const steps:Record<Exclude<Step,'subtask_prompt'>,string>={
 criteria:'a new triage with shorter ACCEPT lines',
 agreed:'a shorter readiness record with readiness_confirm',
 consolidation:'fewer consolidation sources with draft_consolidate',
 credit_sources:'fewer credit sources with draft_credit_sources and then the item given again with item_give',
 role_prompt:'a shorter role prompt',
};
function subtaskSteps(o:Oversize):string{
 const {task,can}=o.parent!,byRole=o.alone?.role_prompt,byPrompt=o.alone?.subtask_prompt;
 const again=can==='spawn'?`have the agent of its parent, task ${task}, spawn it again (task_spawn) with ${byPrompt!==undefined?`a shorter prompt (${byPrompt} bytes alone are enough)`:byRole!==undefined?'a role whose prompt is shorter':'a role whose prompt is shorter and a shorter prompt of its own: neither alone is enough'}`
  :can==='no-more-subtasks'?`have the agent of its parent, task ${task}, do that part itself: it has spawned as many subtasks as a task may`
  :`give what is still wanted of it as a task of its own (item_give): its parent, task ${task}, has ended`;
 return (byRole!==undefined?`a shorter role prompt (role_define; of a built-in role, what the project adds; ${byRole} bytes alone are enough), or `:'a shorter role prompt is not enough: ')+`cancel it (task_cancel) and ${again}`;
}
export function oversizeText(o:Oversize):string{
 const own=o.subtask_prompt!==undefined;
 const sizes=[...Object.entries(o.sections).map(([n,b])=>`${names[n as SectionName]} ${b}`),`role prompt ${o.role_prompt}`,...own?[`subtask prompt ${o.subtask_prompt}`]:[]].join(', ');
 return `what it must be told does not fit in an assignment (bytes: ${sizes}; instructions hold ${o.limits.instructions}, the role's prompt with ${own?'the subtask\'s and ':''}what is moved there ${o.limits.role_prompt}). `+
  (o.by==='brief'?`Shorten its brief by at least ${o.remove} bytes (task_instruct).`
   :own?`${o.sections.brief?'Shortening its brief is not enough: at':'At'} least ${o.remove} bytes have to go: ${subtaskSteps(o)}.`
   :`Shortening its brief is not enough: at least ${o.remove} bytes have to go from the rest: ${(Object.keys(steps) as (keyof typeof steps)[]).filter(s=>s==='role_prompt'||o.sections[s])
    .map(s=>`${steps[s]}${o.alone?.[s]!==undefined?` (${o.alone[s]} bytes alone are enough)`:''}`).join(', ')}.`);
}
