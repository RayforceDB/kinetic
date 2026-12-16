// Choosing an agent's model, the same in the setup and the dashboard: "Default" (the CLI decides),
// the models its harness suggests (the CLI's own list when it can be asked, harness/*.ts), and
// "Other" to type any name the CLI accepts. ←→ choose its effort beside it, when its CLI has an
// effort option: Default (the CLI's own) or one of the levels it takes. Pure state, keys and
// drawing; the caller asks the CLI and saves the choice (agents.ts).
import {HARNESSES,type AgentName,type Effort} from './harness';
import {clean,fit,type Seg} from './screen';
import type {Styles} from './theme';
import type {Key} from './keys';

export const MODEL_NAME=/^[A-Za-z0-9._:/@\[\]-]{1,120}$/;
const MODEL_CHAR=/^[A-Za-z0-9._:/@\[\]-]$/;
export type ModelPicker={
 agent:AgentName,current:string|null,options:string[],focus:number,
 // effort: the effort chosen in the picker (null: the CLI's own); efforts: the levels its CLI takes ([]: no option).
 effort:Effort|null,efforts:readonly Effort[],
 // typing: the "Other" field is open; text is what was typed.
 typing:boolean,text:string,
 // asking: the CLI's own list is on its way; asked: it answered.
 asking:boolean,asked:boolean,error?:string,
};
export type ModelRow={kind:'default'}|{kind:'model',name:string}|{kind:'other'};

/** A picker for an agent, its current choice focused, offering the harness's suggestions until the CLI answers. */
export function modelPicker(agent:AgentName,current:string|null,asking=false,effort:Effort|null=null):ModelPicker{
 const efforts=HARNESSES[agent].efforts??[];
 const p:ModelPicker={agent,current,options:withCurrent(HARNESSES[agent].models.list,current),focus:0,effort:effort&&efforts.includes(effort)?effort:null,efforts,typing:false,text:'',asking,asked:false};
 return {...p,focus:focusOf(p)};
}
const withCurrent=(list:string[],current:string|null)=>{
 const out=[...new Set(list.filter(m=>MODEL_NAME.test(m)))];
 if(current&&!out.includes(current))out.push(current);
 return out;
};
const focusOf=(p:ModelPicker)=>{const i=modelRows(p).findIndex(r=>p.current===null?r.kind==='default':r.kind==='model'&&r.name===p.current);return i<0?0:i};
/** The CLI's list arrived: it replaces the suggestions (an empty answer keeps them). */
export function modelsAsked(p:ModelPicker,list:string[]):ModelPicker{
 const named=modelRows(p)[p.focus];
 const q={...p,asking:false,asked:list.length>0,options:list.length?withCurrent(list,p.current):p.options};
 const i=named?.kind==='model'?modelRows(q).findIndex(r=>r.kind==='model'&&r.name===named.name):named?.kind==='other'?modelRows(q).length-1:-1;
 return {...q,focus:i>=0?i:named?.kind==='default'?0:focusOf(q)};
}
export const modelRows=(p:ModelPicker):ModelRow[]=>[{kind:'default'},...p.options.map(name=>({kind:'model' as const,name})),{kind:'other'}];

/** ←→: the effort one step down or up, Default below the lowest; no change when the CLI has no effort option. */
function stepEffort(p:ModelPicker,d:number):ModelPicker{
 if(!p.efforts.length)return p;
 const all=[null,...p.efforts],i=all.indexOf(p.effort);
 return {...p,effort:all[Math.max(0,Math.min(all.length-1,i+d))]!};
}
/**
 * What a key does: the new state, and 'done' with the model chosen (null: the CLI decides) and the
 * effort (null: the CLI's own), or 'cancel'.
 */
export function modelKey(p:ModelPicker,k:Key):{p:ModelPicker,action?:'done'|'cancel',model?:string|null,effort?:Effort|null}{
 if(p.typing){
  if(k.name==='escape')return {p:{...p,typing:false,error:undefined}};
  if(k.name==='backspace')return {p:{...p,text:[...p.text].slice(0,-1).join(''),error:undefined}};
  if(k.name==='ctrl-u')return {p:{...p,text:'',error:undefined}};
  if(k.name==='char'&&MODEL_CHAR.test(k.ch)&&p.text.length<120)return {p:{...p,text:p.text+k.ch,error:undefined}};
  if(k.name==='enter'){
   const t=p.text.trim();
   if(!t)return {p:{...p,error:'Type a model name, or Esc to go back'}};
   if(!MODEL_NAME.test(t))return {p:{...p,error:'A model is a name like opus, gpt-6-luna or provider/model'}};
   return {p,action:'done',model:t,effort:p.effort};
  }
  return {p};
 }
 const rows=modelRows(p),row=rows[p.focus];
 switch(k.name){
  case 'up':return {p:{...p,focus:Math.max(0,p.focus-1)}};
  case 'down':return {p:{...p,focus:Math.min(rows.length-1,p.focus+1)}};
  case 'home':return {p:{...p,focus:0}};
  case 'end':return {p:{...p,focus:rows.length-1}};
  case 'left':return {p:stepEffort(p,-1)};
  case 'right':return {p:stepEffort(p,1)};
  case 'escape':return {p,action:'cancel'};
  case 'enter':case 'space':
   if(!row)return {p};
   if(row.kind==='default')return {p,action:'done',model:null,effort:p.effort};
   if(row.kind==='model')return {p,action:'done',model:row.name,effort:p.effort};
   return {p:{...p,typing:true,text:p.current&&!p.options.includes(p.current)?p.current:''}};
  default:return {p};
 }
}
export const describeModel=(m:string|null|undefined)=>m||'default';
/** An agent's model and effort for a row or a message: "opus · high", "default", "default · effort high". */
export const describeChoice=(m:string|null|undefined,e:Effort|null|undefined)=>e?`${m||'default'} · ${m?'':'effort '}${e}`:describeModel(m);

/** The picker drawn into at most `h` lines of `w` columns. */
export function modelLines(p:ModelPicker,w:number,h:number,S:Styles):Seg[][]{
 const h0=HARNESSES[p.agent],out:Seg[][]=[];
 out.push(fit([[S.muted,'Now '],[S.strong,clean(describeModel(p.current))],[S.faint,p.current?'':' · the CLI decides'],
  [S.faint,p.asking?` · asking ${h0.bin} for its models…`:p.asked?` · as ${h0.bin} lists them`:' · suggestions'],],w));
 // Effort: ←→ over Default and the levels its CLI takes; a CLI without the option says so.
 out.push(p.efforts.length?fit([[S.muted,'Effort '],[S.accent,'‹ '],[S.strong,p.effort??'Default'],[S.accent,' ›'],
  [S.faint,p.effort?`  ←→ · ${p.efforts.join(' ')}`:'  the CLI\'s own · ←→ to choose']],w)
  :fit([[S.muted,'Effort '],[S.faint,`${h0.label} has no effort option`]],w));
 out.push([]);
 const rows=modelRows(p);
 const room=Math.max(1,h-out.length-3);
 let start=0;
 if(rows.length>room)start=Math.max(0,Math.min(rows.length-room,p.focus-Math.floor(room/2)));
 rows.slice(start,start+room).forEach((r,i)=>{
  const focus=start+i===p.focus,on=r.kind==='default'?p.current===null:r.kind==='model'&&r.name===p.current;
  const mark:Seg=[focus?S.accent:'',focus?'▌ ':'  '],dot:Seg=[on?S.accent:S.faint,on?'● ':'○ '];
  if(r.kind==='default')out.push(fit([mark,dot,[on||focus?S.strong:S.text,'Default'],[S.faint,'  the CLI decides']],w));
  else if(r.kind==='model')out.push(fit([mark,dot,[on||focus?S.strong:S.text,clean(r.name)]],w));
  else if(p.typing)out.push(fit([mark,[S.accent,'+ '],[S.muted,'Other '],[S.accent,'› '],[S.strong,clean(p.text)],[S.accent,'▏']],w));
  else out.push(fit([mark,[S.accent,'+ '],[focus?S.strong:S.text,'Other…'],[S.faint,'  type any name the CLI accepts']],w));
 });
 if(rows.length>start+room)out.push(fit([['','  '],[S.faint,`↓ ${rows.length-start-room} more`]],w));
 out.push([]);
 out.push(p.error?fit([[S.bad,'✕ '],[S.text,clean(p.error)]],w):fit([[S.faint,'Any model the CLI accepts works · from its next task; running tasks keep theirs']],w));
 return out.slice(0,h);
}
