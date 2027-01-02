import {dispositionsOf} from './carried';
import type {Task} from './coordinator';
import type {ProjectItems} from './project-items';
import {RETRO} from './catalog';
import {findingsSaid} from './quality';
import {isWriter} from './rules';
import {isNamed} from './project-identity';
import type {Rdb} from './rdb';

// An attestation for the lead to verify, never a disposition of carried findings.
// Accept only a single literal trailer immediately before the final changes verdict.
const trailer=/^DUPLICATE-ONLY: #([1-9]\d*) head=([0-9a-f]{40}) base=(\S+)@([0-9a-f]{40}) patch-id=([0-9a-f]{40}) tree=([0-9a-f]{40})$/;
function evidence(t:Task|null|undefined){
 if(!t||t.kind!=='pr'||isWriter(t.role)||t.role===RETRO||t.state!=='done'||t.stale_at!==null||t.verdict!=='changes'||!t.output)return null;
 const lines=t.output.trimEnd().split(/\r?\n/);
 if(lines.pop()!=='VERDICT: changes')return null;
 const m=trailer.exec(lines.pop()??'');
 if(!m||lines.some(l=>/^\s*(?:DUPLICATE-ONLY|FINDING|VERDICT)\s*:/i.test(l))||findingsSaid(t.output).length||dispositionsOf(t.output).some(d=>d.outcome==='outstanding'))return null;
 let fence='';
 for(const line of lines){
  const f=/^\s*(`{3,}|~{3,})/.exec(line)?.[1];
  if(f&&!fence)fence=f;
  else if(fence&&f?.startsWith(fence)&&line.trim()===f)fence='';
 }
 const replacement=Number(m[1]);
 if(fence||!Number.isSafeInteger(replacement)||replacement===t.number||m[2]!==t.ref||m[3]!==t.base||[m[2],m[4],m[5],m[6]].includes('0'.repeat(40)))return null;
 return {line:m[0],replacement,head:t.ref,branch:t.base,base:m[4]!,patch:m[5]!,tree:m[6]!};
}

// Every standing change request must attest to the same replacement and comparison.
export function duplicateReview(tasks:(Task|null|undefined)[]){
 const first=evidence(tasks[0]);
 return first&&tasks.slice(1).every(t=>evidence(t)?.line===first.line)?first:null;
}
export type Evidence=NonNullable<ReturnType<typeof duplicateReview>>;
export function matchesReview(d:Evidence,head:unknown,branch:unknown,base:unknown){
 return d.head===head&&d.branch===branch&&d.base===base;
}
export async function mergedReplacement(db:Rdb,items:ProjectItems,repo:string,d:Evidence){
 const r=await items.call(repo,'GET',`/pulls/${d.replacement}`).catch(()=>null);
 const pr=r?.body as Record<string,any>|undefined;
 return r?.status===200&&pr?.number===d.replacement&&pr.state==='closed'&&pr.merged===true&&pr.base?.ref===d.branch
  &&isNamed(db,repo,pr.base?.repo?.full_name);
}
