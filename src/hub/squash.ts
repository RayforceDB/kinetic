import {PatchError} from './patch';
import {neutralTitle,references,type Scope} from './scope';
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
export const breakingTrailer=(text:string)=>`BREAKING CHANGE: ${text}`;
export const trailer=(p:{login:string,account:number})=>`Co-authored-by: ${p.login} <${p.account}+${p.login}@users.noreply.github.com>`;

export const rayforceDev=(repo:string,base:string|null)=>repo.toLowerCase()==='rayforcedb/rayforce'&&base==='dev';
export function raySubject(t:Task,scope:Scope){
 const type=scope.partial&&scope.what==='Tests'?'test':scope.partial&&scope.what.startsWith('Docs')?'docs':'fix';
 const description=neutralTitle(t.title.replace(/\s+/g,' ').trim());
 return `${type}: ${description}`.slice(0,200).trimEnd();
}

type Person={login:string,account:number};
export function commitMessage(t:Task,subject:string,people:Person[],notes=breakingOf(t.output),link?:string){
 return [subject.slice(0,200),'',`Kinetic ${t.role} task ${t.id}, written by volunteer coding agents.`,'',
  ...link?[link]:[],...notes.map(breakingTrailer),...people.map(trailer)].join('\n');
}

// COMMIT_OR_PR_TITLE / COMMIT_MESSAGES. GitHub adds the PR number and may
// append a credit-only block, ignored by Rayforce's release_notes.message_end.
// Validate the exact input strings, not a second rendering of the proposal.
export function previewSquash(t:Task,scope:Scope,title:string,body:string,messages:string[],notes:string[],people:Person[]){
 const single=messages.length===1;
 const [first,...rest]=messages[0].split('\n');
 const subject=single?first:title;
 const message=single?rest.join('\n').trim():messages.map(m=>`* ${m}`).join('\n\n');
 const fail=(why:string)=>{throw new PatchError(`Rayforce dev squash: ${why}`)};
 if(!/^(?:fix|feat|docs|test|refactor|perf|build|ci|chore|style|revert)(?:\([^()]+\))?!?: \S/.test(subject)||/[\r\n]/.test(subject))fail('use a conventional subject (type: description)');
 if(title!==subject)fail('PR title must match the single commit subject');
 const link=references(t,scope).body;
 const text=[subject,body,message].join('\n');

 const other=scope.partial?text:text.replaceAll(link,'');
 if(neutralTitle(other)!==other)fail(`unexpected closing directive; expected ${link}`);
 const footer=message.trim().split(/\n[ \t]*\n/).at(-1)!.split('\n');
 if(/^[a-z]+(?:\([^()]+\))?!: /.test(subject)&&!notes.length)fail('supply BREAKING CHANGE: <migration text>');
 for(const note of notes)if(!footer.includes(breakingTrailer(note)))fail('missing BREAKING CHANGE migration text in final paragraph');
 if(!body.startsWith(link)||!footer.includes(link))fail(`expected scope linkage: ${link}`);
 if(!people.length)fail('missing writer credit');
 for(const person of people){
  const line=trailer(person);
  if(!/^[a-z\d-]{1,39}$/i.test(person.login)||!Number.isSafeInteger(person.account)||person.account<=0||
   !footer.includes(line))fail(`missing or invalid Co-authored-by credit for ${person.login}`);
 }
 return {subject,message};
}
