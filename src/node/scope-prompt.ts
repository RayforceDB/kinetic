import type {Database} from 'bun:sqlite';
import {changeScope,describeScope,isRepo,projectScope} from './project-scope';

// The dashboard's inline project prompt (J). Pure line editing plus one function that applies
// a finished line through project-scope.ts, so the same validation guards the CLI and the TUI.
export const MAX_INPUT=200;
export type Edit={value:string,action:'edit'|'submit'|'cancel'};

/** Applies one chunk of raw terminal input (a key or a paste) to the line being typed. */
export function editLine(value:string,chunk:string):Edit{
 // Arrow and function keys arrive as escape sequences; they do nothing here. A lone Esc cancels.
 if(chunk==='\x1b')return {value,action:'cancel'};
 if(chunk.startsWith('\x1b'))return {value,action:'edit'};
 for(const ch of chunk){
  if(ch==='\r'||ch==='\n')return {value,action:'submit'};
  if(ch==='\x7f'||ch==='\b')value=[...value].slice(0,-1).join('');
  else if(ch==='\x15')value=''; // Ctrl-U
  else if(/^[A-Za-z0-9._\/+\- ,]$/.test(ch)&&value.length<MAX_INPUT)value+=ch;
 }
 return {value,action:'edit'};
}

/**
 * Applies a typed line: "all" gives to every project; otherwise owner/name (or +owner/name) adds
 * and -owner/name removes, separated by spaces or commas. Every name is checked before anything
 * changes. Returns the message to show.
 */
export function applyScopeInput(db:Database,line:string):string{
 const text=line.trim();
 if(!text)return 'Projects unchanged';
 if(text.toLowerCase()==='all'){changeScope(db,'all');return describeScope(projectScope(db))}
 const add:string[]=[],remove:string[]=[];
 for(const token of text.split(/[\s,]+/).filter(Boolean)){
  const name=token.replace(/^[+-]/,'');
  if(!isRepo(name))return `Not a GitHub repository: ${name.slice(0,60)||token.slice(0,60)} · nothing changed`;
  (token.startsWith('-')?remove:add).push(name);
 }
 const before=projectScope(db);
 // Removing from "all" would silently mean "none"; say what to do instead.
 if(before.mode==='all'&&!add.length)return 'Giving to all projects · type owner/name to choose a list instead';
 if(add.length)changeScope(db,'add',add);
 if(remove.length)changeScope(db,'remove',remove);
 return describeScope(projectScope(db));
}
