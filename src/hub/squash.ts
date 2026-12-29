import {createHash} from 'node:crypto';
import {PatchError} from './patch';
import {closingDirective,neutralTitle,references,type Scope} from './scope';
import type {Task} from './coordinator';

// A writer's report says what its change breaks for users: each BREAKING CHANGE: line (plain or in Markdown), at most
// three, each one line of at most 500 characters, for the commit's footer, where release notes read them.
// History is strict too, but its cumulative footer can span many reports.
export function breakingOf(output:string|null|undefined,strict:boolean|'history'=false):string[]{
 const out:string[]=[];
 for(const line of String(output??'').split('\n')){
  const m=/^\s*(?:[-*>]\s*)?(?:\*\*|__)?BREAKING[ -]CHANGE(?:\*\*|__)?\s*:(?:\*\*|__)?\s*(.+?)\s*$/.exec(line);
  const raw=m?.[1]?.trim(),text=(raw&&/^`[^`]+`$/.test(raw)?raw.slice(1,-1):raw)?.replace(/\s+/g,' ').trim();
  if(strict&&/^\s*(?:[-*>]\s*)?(?:\*\*|__)?BREAKING[ -]CHANGE(?=__|\b)/i.test(line)&&
   (!text||text.length>500||/^(?:tbd|todo|yes|true|none|n\/a|[-.\x60*_ ]+)$/i.test(text)))
   throw new PatchError('Rayforce dev: supply BREAKING CHANGE: <migration text> on one line (1..500 characters)');
  if(text&&!out.includes(text))out.push(text.slice(0,500));
  if(strict===true&&out.length>3)throw new PatchError('Rayforce dev: at most three BREAKING CHANGE migration lines per report');
  if(!strict&&out.length>=3)break;
 }
 return out;
}
// Every BREAKING CHANGE: line of a report as breakingOf strict reads it, without failing: its place among them
// (index, from 1), the sha256 of the raw report line (digest: it pins an invalid line too), its text's length and
// either its text or why it is invalid. A lead corrects one by these pins (draft_breaking replaces), never by its text.
export type MigrationLine={index:number,digest:string,length:number,text:string|null,invalid?:string};
const migrationRule='supply BREAKING CHANGE: <migration text> on one line (1..500 characters)';
export function migrationLines(output:string|null|undefined):MigrationLine[]{
 const out:MigrationLine[]=[];
 for(const line of String(output??'').split('\n')){
  if(!/^\s*(?:[-*>]\s*)?(?:\*\*|__)?BREAKING[ -]CHANGE(?=__|\b)/i.test(line))continue;
  const m=/^\s*(?:[-*>]\s*)?(?:\*\*|__)?BREAKING[ -]CHANGE(?:\*\*|__)?\s*:(?:\*\*|__)?\s*(.+?)\s*$/.exec(line);
  const raw=m?.[1]?.trim(),text=(raw&&/^`[^`]+`$/.test(raw)?raw.slice(1,-1):raw)?.replace(/\s+/g,' ').trim()??'';
  const bad=!text||text.length>500||/^(?:tbd|todo|yes|true|none|n\/a|[-.\x60*_ ]+)$/i.test(text);
  out.push({index:out.length+1,digest:createHash('sha256').update(line).digest('hex'),length:text.length,text:bad?null:text,...bad?{invalid:migrationRule}:{}});
 }
 return out;
}
// The SUPERSEDES: lines of a report (#343): each names a migration line of an earlier revision by its pins, and which of the
// report's own, by its place among them, replaces it (supersession.ts). A line that starts so and is not of that form is
// malformed (no pin): never ignored. Prose that begins with the word, not in capitals with a colon, and names no pin is none.
export type SupersedesLine={index:number,pin?:{revision:number,index:number,digest:string},by?:number};
export function supersedesLines(output:string|null|undefined):SupersedesLine[]{
 const out:SupersedesLine[]=[];
 for(const line of String(output??'').split('\n')){
  const said=/^[\s>*+\-#_`\d.)]*SUPERSEDES(?![a-z\d])([^]*)$/i.exec(line);
  if(!said||!/^[\s>*+\-#_`\d.)]*SUPERSEDES[*_`]*\s*:/.test(line)&&!/^[\s:*_`]*\d+\s*:\s*\d|@\s*[\da-fA-F]{12}|\bBY\s*:/.test(said[1]!))continue;
  const m=/^\s*(?:[-*>]\s*)?(`?)(?:\*\*|__)?SUPERSEDES(?:\*\*|__)?\s*:(?:\*\*|__)?\s*([1-9]\d{0,5}):([1-9]\d{0,5})@([\da-f]{64})\s+BY:\s*([1-9]\d{0,5})\1\s*$/.exec(line);
  out.push({index:out.length+1,...m?{pin:{revision:Number(m[2]),index:Number(m[3]),digest:m[4]!},by:Number(m[5])}:{}});
 }
 return out;
}
// What a correction recorded before a draft's first publication (draft.breaking_corrected) does to one report line:
// text replaces it, superseded_by retires it in favour of another line that stays. digest pins the line it was made for.
export type MigrationFix={digest:string,text?:string,superseded_by?:{revision:number,index:number,digest:string}};
// Short enough for a publication error (kept to 300 characters) to name the line whole.
const fixHint=(revision:number,l:MigrationLine)=>`revision ${revision}'s migration line ${l.index} (${l.length} characters, sha256 ${l.digest}): correct it with draft_breaking replaces`;
// A revision's report notes with the corrections that name its lines (key `revision:index`): strict as breakingOf(output,
// true) for every line no correction names, and exactly breakingOf's notes when none does. An invalid line left is named.
export function correctedBreaking(output:string|null|undefined,revision:number,fixes:ReadonlyMap<string,MigrationFix>):string[]{
 const lines=migrationLines(output);
 if(!lines.some(l=>fixes.has(`${revision}:${l.index}`))){
  try{return breakingOf(output,true)}
  catch(e){
   const bad=lines.find(l=>l.invalid);
   if(e instanceof PatchError&&bad&&e.message.includes('migration text'))throw new PatchError(`${e.message}: ${fixHint(revision,bad)}`);
   if(e instanceof PatchError&&e.message.includes('at most three'))throw new PatchError(`${e.message}: revision ${revision}'s report has more; retire one with draft_breaking replaces`);
   throw e;
  }
 }
 const out:string[]=[];
 for(const l of lines){
  const fix=fixes.get(`${revision}:${l.index}`);
  if(fix){
   if(fix.digest!==l.digest)throw new PatchError(`Rayforce dev: the correction of revision ${revision}'s migration line ${l.index} was made for another line`);
   if(fix.text&&!out.includes(fix.text))out.push(fix.text);
   continue;
  }
  if(l.text===null)throw new PatchError(`Rayforce dev: ${migrationRule}: ${fixHint(revision,l)}`);
  if(!out.includes(l.text))out.push(l.text);
 }
 if(out.length>3)throw new PatchError(`Rayforce dev: at most three BREAKING CHANGE migration lines per report: revision ${revision}'s report has more; retire one with draft_breaking replaces`);
 return out;
}
export const breakingTrailer=(text:string)=>`BREAKING CHANGE: ${text}`;
export const trailer=(p:{login:string,account:number})=>`Co-authored-by: ${p.login} <${p.account}+${p.login}@users.noreply.github.com>`;

export const rayforceRepo=(repo:string)=>repo.toLowerCase()==='rayforcedb/rayforce';
export const rayforceDev=(repo:string,base:string|null)=>rayforceRepo(repo)&&base==='dev';
export const conventional=/^(?:fix|feat|docs|test|refactor|perf|build|ci|chore|style|revert)(?:\([^()]+\))?(!)?: \S/;
export function raySubject(t:Task,scope:Scope,format:'current'|'legacy'='current'){
 const type=scope.partial&&scope.what==='Tests'?'test':scope.partial&&scope.what.startsWith('Docs')?'docs':'fix';
 const description=neutralTitle(t.title.replace(/\s+/g,' ').trim());
 // Only a full issue may supply the type. Check the final text: neutralization can
 // break a prefix and truncation can cut off the description after a long scope.
 if(format==='current'&&t.kind==='issue'&&!scope.partial){
  const subject=description.slice(0,200).trimEnd(),match=conventional.exec(subject);
  if(match&&!match[1])return subject; // Never inherit a breaking marker from GitHub.
 }
 return `${type}: ${description}`.slice(0,200).trimEnd();
}

type Person={login:string,account:number};
// review: the reviews of the revision this commit publishes (reviewLine), a paragraph of its own: never among the trailers.
export function commitMessage(t:Task,subject:string,people:Person[],notes=breakingOf(t.output),link?:string,review?:string){
 return [subject.slice(0,200),'',`Kinetic ${t.role} task ${t.id}, written by volunteer coding agents.`,'',...review?[review,'']:[],
  ...link?[link]:[],...notes.map(breakingTrailer),...people.map(trailer)].join('\n');
}

// COMMIT_OR_PR_TITLE / COMMIT_MESSAGES. GitHub adds the PR number and may
// append a credit-only block, ignored by Rayforce's release_notes.message_end.
// Validate the exact input strings, not a second rendering of the proposal.
export function squashMessage(title:string,messages:string[]){
 const single=messages.length===1;
 const [first,...rest]=messages[0].split('\n');
 const subject=single?first:title;
 const message=single?rest.join('\n').trim():messages.map(m=>`* ${m}`).join('\n\n');
 return {subject,message};
}

// Rayforce .github/release_notes.py (582d0cd1), unfenced and message_end.
// A fence leaves a paragraph boundary. GitHub may add several credit paragraphs.
export function unfenced(body:string){
 const out:string[]=[];
 let fence='';
 for(const line of body.split('\n')){
  const mark=/^[ \t]*(`{3,}|~{3,})/.exec(line)?.[1];
  if(!fence){
   if(mark){fence=mark;out.push('')}
   else out.push(line);
  }else if(mark?.startsWith(fence)&&line.trim()===mark)fence='';
 }
 return out.join('\n');
}
const credit=/^(?:[a-z]+-)+by[ \t]*:/i;
const ends=/^(?:BREAKING[ -]CHANGE[ \t]*:|[A-Z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)+[ \t]*:|(?:Fixes|Fixed|Closes|Closed|Resolves|Resolved|Refs|Part of)[ \t]*:?[ \t]+(?:[\w./-]*#\d|https?:\/\/))/;
export function rayFooter(message:string){
 const paragraphs=unfenced(message).trim().split(/\n[ \t]*\n/);
 while(paragraphs.length>1&&paragraphs.at(-1)!.trim().split('\n').every(l=>credit.test(l)||/^-{3,}[ \t]*$/.test(l)))paragraphs.pop();
 const lines=paragraphs.at(-1)!.replace(/^\n+|\n+$/g,'').split('\n');
 // trailers(): continuing prose changes the migration even when its first line
 // looks right. Continuations don't count towards the one-quarter threshold.
 let own=0,closing=0;
 const trailers:{key:string,value:string,breaking:boolean}[]=[];
 let last:typeof trailers[number]|undefined;
 for(const line of lines){
  if(last?.breaking&&!ends.test(line)||/^[ \t]/.test(line)){
   if(last)last.value+=' '+line.trim();
   continue;
  }
  own++;
  const m=/^(BREAKING CHANGE|[a-zA-Z0-9-]+)[ \t]*:[ \t]*(.*)$/.exec(line);
  last=undefined;
  if(m){
   last={key:m[1]!,value:m[2]!.trim(),breaking:/^BREAKING[ -]CHANGE$/i.test(m[1]!)};
   trailers.push(last);
  }else if(/^(?:Fixes|Fixed|Closes|Closed|Resolves|Resolved|Refs|Part of)\b/i.test(line))closing++;
 }
 if(4*(trailers.length+closing)<own)trailers.length=0;
 return {lines,notes:trailers.filter(t=>t.breaking).map(t=>t.value.trim().replace(/\s+/g,' ')).filter(Boolean),
  credits:trailers.filter(t=>t.key==='Co-authored-by').map(t=>'Co-authored-by: '+t.value)};
}

// History is read line by line (breakingOf 'history', credits), but trailers()
// joins continuation lines onto the trailer they follow, as rayFooter does.
// Join them first so a carried-forward trailer keeps its complete value; one
// that no longer fits a single line is then refused, never shortened.
export function declarations(message:string){
 const out:string[]=[];
 let last:{at:number,breaking:boolean}|undefined;
 for(const line of unfenced(message).split('\n')){
  if(!line.trim()){last=undefined;out.push(line);continue}
  if(last&&(last.breaking&&!ends.test(line)||/^[ \t]/.test(line))){out[last.at]+=' '+line.trim();continue}
  const m=/^(BREAKING CHANGE|[a-zA-Z0-9-]+)[ \t]*:/.exec(line);
  last=m?{at:out.length,breaking:/^BREAKING[ -]CHANGE$/i.test(m[1]!)}:undefined;
  out.push(line);
 }
 return out.join('\n');
}

export function unexpectedClosing(scope:Scope,link:string,title:string,body:string,messages:string[]){
 const text=[title,body,...messages].join('\n');
 return (scope.partial?text:text.replaceAll(link,'')).match(closingDirective);
}

export function previewSquash(t:Task,scope:Scope,title:string,body:string,messages:string[],notes:string[],people:Person[],additional:string[]=[]){
 const {subject,message}=squashMessage(title,messages);
 const fail=(why:string)=>{throw new PatchError(`Rayforce dev squash: ${why}`)};
 const match=conventional.exec(subject);
 if(!match||/[\r\n]/.test(subject))fail('use a conventional subject (type: description)');
 if(title!==subject)fail('PR title must match the single commit subject');
 const link=references(t,scope).body;
 if(unexpectedClosing(scope,link,title,body,messages))fail(`unexpected closing directive; expected ${link}`);
 const footer=message.trim().split(/\n[ \t]*\n/).at(-1)!.split('\n');
 if(match?.[1]&&!notes.length)fail('supply BREAKING CHANGE: <migration text>');
 for(const note of notes)if(!footer.includes(breakingTrailer(note)))fail('missing BREAKING CHANGE migration text in final paragraph');
 if(!body.startsWith(link)||!footer.includes(link))fail(`expected scope linkage: ${link}`);
 if(!people.length)fail('missing writer credit');
 for(const person of people){
  const line=trailer(person);
  if(!/^[a-z\d-]{1,39}$/i.test(person.login)||!Number.isSafeInteger(person.account)||person.account<=0||
   !footer.includes(line))fail(`missing or invalid Co-authored-by credit for ${person.login}`);
 }
 // A fence in an earlier message can hide even a well-formed last paragraph.
 const effective=rayFooter(message);
 if(effective.notes.length!==notes.length||notes.some(n=>!effective.notes.includes(n)))
  fail('missing BREAKING CHANGE migration text or unexpected notes in effective footer');
 if(!effective.lines.includes(link))fail(`expected scope linkage: ${link}`);
 const credits=[...people.map(trailer),...additional];
 if(credits.length!==effective.credits.length||credits.some(c=>!effective.credits.includes(c)))
  fail('missing or unexpected Co-authored-by credit in effective footer');
 return {subject,message};
}
