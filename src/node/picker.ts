// Choosing projects, the same in the setup and the dashboard: every project on the hub, or the ones
// ticked in a list the hub serves (/api/v1/projects), filtered as you type. A name that is not on
// the list yet (owner/name) can be added. Pure state, keys and drawing; the caller fetches and saves.
import type {Database} from 'bun:sqlite';
import {changeScope,isRepo,projectScope,type Scope} from './project-scope';
import {clean,fit,type Seg} from './screen';
import type {Styles} from './theme';
import type {Key} from './keys';

// paused: an operator of the hub turned the project off; it is not offered, and a node that chose it sees it paused.
export type ProjectItem={repo:string,open?:number,done?:number,paused?:boolean};
export type Picker={
 all:boolean,chosen:string[],items:ProjectItem[],filter:string,focus:number,
 // 'loading' until the hub answered; the error says why the list is missing (names can still be typed).
 status:'loading'|'ready'|'error',error?:string,warn?:string,
};
export const picker=(scope:Scope):Picker=>({all:scope.mode==='all',chosen:scope.mode==='list'?[...scope.repos]:[],items:[],filter:'',focus:0,status:'loading'});
export const loaded=(p:Picker,items:ProjectItem[]):Picker=>({...p,items:items.filter(i=>isRepo(i.repo)),status:'ready'});
export const failed=(p:Picker,why:string):Picker=>({...p,status:'error',error:why});

const has=(list:string[],r:string)=>list.some(x=>x.toLowerCase()===r.toLowerCase());
export type Row={kind:'all'}|{kind:'repo',repo:string,item?:ProjectItem}|{kind:'add',repo:string};
/** The rows shown: "every project", then the hub's projects (a paused one only when chosen) and any chosen ones it does not list, filtered; and an "add" row for a new name. */
export function rows(p:Picker):Row[]{
 const f=p.filter.trim().toLowerCase();
 const repos=[...p.items.filter(i=>!i.paused||has(p.chosen,i.repo)).map(i=>({repo:i.repo,item:i as ProjectItem|undefined}))];
 for(const r of p.chosen)if(!repos.some(x=>x.repo.toLowerCase()===r.toLowerCase()))repos.push({repo:r,item:undefined});
 repos.sort((a,b)=>a.repo.toLowerCase().localeCompare(b.repo.toLowerCase()));
 const out:Row[]=[{kind:'all'}];
 for(const r of repos)if(!f||r.repo.toLowerCase().includes(f))out.push({kind:'repo',...r});
 const name=p.filter.trim();
 if(name&&isRepo(name)&&!repos.some(r=>r.repo.toLowerCase()===name.toLowerCase()))out.push({kind:'add',repo:name});
 return out;
}
const clamp=(p:Picker):Picker=>({...p,focus:Math.max(0,Math.min(rows(p).length-1,p.focus))});
/** What a key does: the new state, and 'done' (Enter, with a valid choice) or 'cancel' (Esc). */
export function pickerKey(p:Picker,k:Key):{p:Picker,action?:'done'|'cancel'}{
 const list=rows(p),row=list[p.focus];
 const toggle=(q:Picker):Picker=>{
  if(!row)return q;
  if(row.kind==='all')return {...q,all:true,warn:undefined};
  if(row.kind==='add')return clamp({...q,all:false,chosen:[...q.chosen,row.repo],filter:'',warn:undefined});
  const on=has(q.chosen,row.repo)&&!q.all;
  return {...q,all:false,chosen:on?q.chosen.filter(x=>x.toLowerCase()!==row.repo.toLowerCase()):q.all?[row.repo]:[...q.chosen,row.repo],warn:undefined};
 };
 switch(k.name){
  case 'up':return {p:{...p,focus:Math.max(0,p.focus-1)}};
  case 'down':return {p:{...p,focus:Math.min(list.length-1,p.focus+1)}};
  case 'pageup':return {p:{...p,focus:Math.max(0,p.focus-8)}};
  case 'pagedown':return {p:{...p,focus:Math.min(list.length-1,p.focus+8)}};
  case 'home':return {p:{...p,focus:0}};
  case 'end':return {p:{...p,focus:list.length-1}};
  case 'space':return {p:toggle(p)};
  case 'escape':return p.filter?{p:clamp({...p,filter:''})}:{p,action:'cancel'};
  case 'backspace':return {p:clamp({...p,filter:[...p.filter].slice(0,-1).join(''),focus:p.filter.length>1?Math.min(p.focus,1):p.focus})};
  case 'ctrl-u':return {p:clamp({...p,filter:''})};
  case 'enter':{
   if(row?.kind==='add')return {p:toggle(p)};
   if(!p.all&&!p.chosen.length)return {p:{...p,warn:'Tick at least one project with Space, or choose every project'}};
   return {p,action:'done'};
  }
  case 'char':{
   if(!/^[A-Za-z0-9._\/-]$/.test(k.ch)||p.filter.length>=140)return {p};
   const q={...p,filter:p.filter+k.ch};
   // Typing moves to the first match.
   return {p:clamp({...q,focus:rows(q).length>1?1:0})};
  }
  default:return {p};
 }
}
/** Saves the choice and returns the scope now in force. */
export function applyPicker(db:Database,p:Picker):Scope{
 if(p.all||!p.chosen.length)return changeScope(db,'all');
 changeScope(db,'all');return changeScope(db,'add',p.chosen);
}
export const describePicker=(p:Picker)=>p.all?'every project on the hub':p.chosen.length===1?p.chosen[0]!:`${p.chosen.length} projects`;

/** The picker drawn into `h` lines of `w` columns. */
export function pickerLines(p:Picker,w:number,h:number,S:Styles):Seg[][]{
 const out:Seg[][]=[];
 const list=rows(p);

 const status:Seg[]=p.status==='loading'?[[S.muted,'loading the hub\'s projects…']]
  :p.status==='error'?[[S.bad,`could not load the list (${clean(p.error)}) · type owner/name to add one`]]
  :[[S.muted,`${p.items.filter(i=>!i.paused).length} on the hub`],...(p.all?[]:[[S.faint,' · '],[S.accent,`${p.chosen.length} chosen`]] as Seg[])];
 const filter:Seg[]=[[S.muted,'Filter '],[S.accent,'› '],p.filter?[S.strong,clean(p.filter)]:[S.faint,'type to filter, or owner/name to add'],[S.accent,'▏']];
 out.push(fit(filter,w));
 out.push(fit(status,w));
 out.push([]);
 const room=Math.max(1,h-out.length-(p.warn?2:0));
 let start=0;
 if(list.length>room)start=Math.max(0,Math.min(list.length-room,p.focus-Math.floor(room/2)));
 const shown=list.slice(start,start+room);
 shown.forEach((r,i)=>{
  const at=start+i,focus=at===p.focus;
  const mark:Seg=[focus?S.accent:'',focus?'▌ ':'  '];
  let segs:Seg[];
  if(r.kind==='all')segs=[[p.all?S.accent:S.faint,p.all?'● ':'○ '],[p.all?S.strong:S.text,'Every project on the hub'],[S.faint,'  new ones too']];
  else if(r.kind==='add')segs=[[S.accent,'+ '],[S.text,'Add '],[S.strong,clean(r.repo)],[S.faint,'  not on the hub yet · Enter adds it']];
  else{
   const on=!p.all&&has(p.chosen,r.repo);
   const counts=r.item?[r.item.open?`${r.item.open} open`:'',r.item.done?`${r.item.done} done`:''].filter(Boolean).join(' · '):'not on the hub';
   segs=[[on?S.accent:S.faint,on?'■ ':'□ '],[p.all?S.muted:on?S.strong:S.text,clean(r.repo)],...(r.item?.paused?[[S.bad,'  paused on the hub'] as Seg]:[]),...(counts?[[S.faint,`  ${counts}`] as Seg]:[])];
  }
  out.push(fit([mark,...segs],w));
 });
 if(list.length>room){
  const more=list.length-start-shown.length;
  if(more>0)out[out.length-1]=fit([['','  '],[S.faint,`↓ ${more} more`]],w);
 }
 if(p.warn){out.push([]);out.push(fit([['','  '],[S.bad,clean(p.warn)]],w))}

 return out.slice(0,h);
}
