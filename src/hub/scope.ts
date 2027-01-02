import type {Task} from './coordinator';
import {patchPaths,PatchError} from './patch';

// How much of an issue a task's pull request does (HUB.md, Publishing). Only a fix says "Fixes #N", which
// closes the issue when it is merged. Partial work, a patch that touches only documentation or only tests,
// or whose final message has a line SCOPE: partial, names the issue neutrally ("Tests for #N") and leaves
// it open. A line SCOPE: fix makes any patch a fix (a documentation issue fixed in the docs), unless
// another line says partial (scopeSaid). A pull request's task is never partial: it follows up on the
// pull request either way.
//
// The paths are a guess, and where a path is ambiguous it is not called docs or tests, so the patch stays
// a fix as it was before this guess existed: SCOPE: partial is the way to say otherwise.
export type Scope={partial:false}|{partial:true,what:'Docs'|'Tests'|'Docs and tests'|'Part'};

const base=(p:string)=>p.slice(p.lastIndexOf('/')+1);
// Source code, which is not documentation even under docs/ (a Go package named doc, a docs site's code).
const codeExt=/\.(c|cc|cpp|cxx|h|hh|hpp|hxx|m|mm|go|rs|zig|py|pyi|rb|php|pl|pm|lua|java|kt|kts|scala|groovy|cs|fs|swift|dart|js|jsx|mjs|cjs|ts|tsx|mts|cts|vue|svelte|ex|exs|erl|hrl|hs|ml|mli|clj|cljs|elm|nim|jl|r|sh|bash|zsh|ps1|sql)$/i;
const docDir=/(^|\/)(docs?|documentation)\//i;
const docExt=/\.(md|markdown|mdx|rst|adoc|asciidoc)$/i;
// README, CHANGELOG, ... bare or as a document (README.md, NEWS.txt); src/news.py or lib/changes.ts are code.
const docName=/^(readme|changelog|changes|news|history|authors|contributors|contributing)(\.(md|markdown|mdx|rst|adoc|asciidoc|txt|text|org))?$/i;
// Markdown that agents or tools read as instructions works as code: prompts, skills, agent instructions.
const instructions=/(^|\/)(\.(claude|cursor|codex|gemini|windsurf|continue|github\/(prompts|instructions|chatmodes|agents))|prompts?|skills?)\/|(^|\/)(agents|claude|gemini|skill|copilot-instructions)\.md$|\.(prompt|instructions|chatmode|agent)\.md$/i;
export function isDocPath(p:string){
 if(instructions.test(p))return false;
 const name=base(p);
 return docName.test(name)||docExt.test(name)||docDir.test(p)&&!codeExt.test(name);
}

// Test directories in any case (Swift's Tests/, .NET's Test/), test file names by convention.
const testDir=/(^|\/)(tests?|__tests__|testdata|__snapshots__)\//i;
const testName=/^test_[^/]*$|[._-](test|tests)\.[^/.]+$|[a-z0-9](Tests?|Spec)\.(java|kt|scala|cs|swift|groovy)$/;
// A spec/ directory is RSpec's or Jasmine's tests, or an API specification (spec/openapi.yaml): its data
// files (and a name ending in -spec.yaml) count as tests only under a fixtures-like directory.
const specDir=/(^|\/)specs?\//i;
const specName=/[._-]spec\.[^/.]+$/i;
const specData=/\.(ya?ml|json|jsonc|json5|toml|proto|graphql|gql|raml|apib|wsdl|xsd|xml|avsc|avdl|thrift|smithy|cddl|asn1?|idl|tla|md|markdown|rst|adoc|txt)$/i;
const fixtures=/(^|\/)specs?\/(.+\/)?(fixtures?|support|factories|testdata|data|snapshots?|__snapshots__)\//i;
const apiSpec=/^(openapi|swagger|asyncapi)/i;
export function isTestPath(p:string){
 const name=base(p);
 if(testDir.test(p)||testName.test(name))return true;
 if(specDir.test(p)||specName.test(name))return fixtures.test(p)||!specData.test(name)&&!apiSpec.test(name);
 return false;
}

// What a final message says of its scope, plain or in Markdown ("SCOPE: partial", "**SCOPE:** partial",
// "- `Scope: fix`"), one line each. Conservative where it matters: a line that says partial counts even
// with words after it, a fix only on a line of its own, and one partial line outweighs any fix line.
const scopeLine=/^[ \t>#*_`-]*scope[ \t*_`]*:[ \t*_`]*(partial|fix)(.*)$/gim;
export function scopeSaid(output:string|null):'partial'|'fix'|null{
 let said:'partial'|'fix'|null=null;
 for(const m of (output??'').matchAll(scopeLine)){
  if(m[1]!.toLowerCase()==='partial')return 'partial';
  if(/^[ \t*_`.!]*$/.test(m[2]!))said='fix';
 }
 return said;
}

// The scope of a task's result, from its patch and final message.
// scope_given: what the coordinator said with item_give (partial or fix); a partial said by either wins.
export function scopeOf(t:{kind:string,patch:string,output:string|null,scope_given?:string|null}):Scope{
 if(t.kind!=='issue')return {partial:false};
 const out=scopeSaid(t.output),given=t.scope_given==='partial'||t.scope_given==='fix'?t.scope_given:null;
 const said=out==='partial'||given==='partial'?'partial':out??given;
 if(said==='fix')return {partial:false};
 let paths:string[]=[];
 // Paths only (patchPaths): binaries are not decoded, so the scope stays the same whatever this hub can apply.
 try{paths=patchPaths(t.patch)}catch(e){if(!(e instanceof PatchError))throw e}
 if(paths.length){
  const test=paths.map(isTestPath),doc=paths.map((p,i)=>!test[i]&&isDocPath(p));
  if(doc.every(Boolean))return {partial:true,what:'Docs'};
  if(test.every(Boolean))return {partial:true,what:'Tests'};
  if(paths.every((_,i)=>doc[i]||test[i]))return {partial:true,what:'Docs and tests'};
 }
 return said==='partial'?{partial:true,what:'Part'}:{partial:false};
}

// The scope a published task's pull request was opened with (task.scope), kept after its patch is compacted
// (retention.ts). A pull request opened before task.scope existed said "Fixes #N": null is a fix.
const keys={Docs:'docs',Tests:'tests','Docs and tests':'docs-tests',Part:'part'} as const;
export const scopeKey=(s:Scope)=>s.partial?keys[s.what]:'fix';
export function scopeStored(t:{kind:string,scope?:string|null}):Scope{
 if(t.kind!=='issue')return {partial:false};
 const what=(Object.keys(keys) as (keyof typeof keys)[]).find(k=>keys[k]===t.scope);
 return what?{partial:true,what}:{partial:false};
}
// The scope a pull request of a task was opened with, by the first line of its description as references wrote it; null
// when that says none of them (someone edited it).
export const scopeWritten=(t:Pick<Task,'kind'|'number'|'title'>,body:unknown):Scope|null=>
 [{partial:false} as Scope,...(Object.keys(keys) as (keyof typeof keys)[]).map(what=>({partial:true,what}) as Scope)].find(s=>String(body??'').startsWith(references(t,s).body))??null;

// A title that came from GitHub keeps its references readable and linked, but a closing keyword in it
// ("Fixes #6 regression", "Fix #5: ..." of a pull request followed up) is broken with a zero-width space,
// so that only the reference Kinetic writes itself ("Fix #N:") closes anything when merged.
const closing=/\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?=\s*:?\s*(?:#\d|[\w.-]+\/[\w.-]+#\d|https?:\/\/))/gi;
export const neutralTitle=(title:string)=>title.replace(closing,w=>w[0]+'\u200b'+w.slice(1));

// GitHub's closing references: #N, owner/repo#N, GH-N (any case) and links.
export const closingRef=String.raw`(?:(?:[\w.-]+\/[\w.-]+)?#\d+|\bgh-\d+\b|https?:\/\/[^\s)>\]]+)`;
export const closingDirective=new RegExp(String.raw`\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s*(${closingRef}(?:\s*(?:,|\band\b)?\s*${closingRef})*)`,'gi');
// Whether a text of a pull request of repo (its title, its description, a commit message) closes repo's issue #number (repo: its name, or every name it has had).
// GitHub documents a closing word for each issue: own asks for that, and without it "Fixes #5, #6" is taken to close #6 too.
export function closesIssue(text:string|null|undefined,repo:string|readonly string[],number:number,own=false):boolean{
 for(const n of closingNumbers(text,repo,own))if(n===number)return true;
 return false;
}
export function* closingNumbers(text:string|null|undefined,repo:string|readonly string[],own:boolean){
 const names=(typeof repo==='string'?[repo]:repo).map(n=>n.toLowerCase());
 for(const m of String(text??'').matchAll(closingDirective))for(const [ref] of [...m[1]!.matchAll(new RegExp(closingRef,'gi'))].slice(0,own?1:undefined)){
  const at=/^(?:([\w.-]+\/[\w.-]+))?#(\d+)$/.exec(ref)??/^()gh-(\d+)$/i.exec(ref)??/^https?:\/\/(?:www\.)?github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)(?!\d)/i.exec(ref);
  if(at&&(!at[1]||names.includes(at[1].toLowerCase())))yield Number(at[2]);
 }
}

// The issue reference of a task's pull request title and commit subject, and the first line of its description.
export function references(t:Pick<Task,'kind'|'number'|'title'>,scope:Scope){
 const title=neutralTitle(t.title);
 if(t.kind!=='issue')return {title:`Follow-up to #${t.number}: ${title}`,subject:`Follow up on #${t.number}: ${title}`,body:`Follows up on #${t.number}.`};
 if(!scope.partial)return {title:`Fix #${t.number}: ${title}`,subject:`Fix #${t.number}: ${title}`,body:`Fixes #${t.number}.`};
 const head=`${scope.what==='Part'?'Part of':`${scope.what} for`} #${t.number}: ${title}`;
 const only=scope.what==='Part'?'part of what it asks':scope.what==='Docs'?'documentation only':scope.what==='Tests'?'tests only':'documentation and tests only';
 return {title:head,subject:head,body:`Partial work on #${t.number} (${only}): merging it leaves the issue open.`};
}
