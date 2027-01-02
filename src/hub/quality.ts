import {unready} from './readiness';
import {createHash} from 'node:crypto';
import {ci,gt,ne,oneOf,type Cond,type Rdb} from './rdb';
import {isWriter} from './rules';

// Quality over quantity (HUB.md, Independence and evidence; design/room-first.md G): what the hub reads
// in results to keep parallel work independent and reviews honest. Nothing here blocks work: overlaps
// are shown to the lead (draft_status, capacity, item_give), who merges or orders the items. An overlap
// is live when a writer works on the other side now; open drafts with no live writer only inform (the
// second of two drafts to land gets a conflict round from the pipeline), and auto-fill skips only live ones.
//
// In a final message, one line each, plain or in Markdown ("PATHS: a.ts", "**PATHS:** a.ts", "- `RAN: bun test`"):
//   PATHS: src/a.ts, src/b/      triage: the paths the fix is expected to touch (a trailing / is a directory)
//   ACCEPT: what must be true    triage: one acceptance criterion per line; writers and reviews get them
//   RAN: bun test src/a.test.ts  a review: a command it ran and what came of it
//   CHECKED: what and against    a review: what it read or verified, against what

const line=(word:string)=>new RegExp(`^[ \\t>#*_\`-]*(?:${word})[ \\t*_\`]*:[ \\t*_\`]*(.*)$`,'gim');
const pathsLine=line('paths'),acceptLine=line('accept'),evidenceLine=line('ran|checked');
const maxPaths=200;

// A path as a plan names it: relative to the repository, without ./ or a leading /, no .. parts.
function cleanPath(p:string):string|null{
 const s=p.trim().replace(/^[`'"*_]+|[`'"*_.;]+$/g,'').replace(/^\.\//,'').replace(/^\/+/,'');
 if(!s||s.length>512||/(^|\/)\.\.(\/|$)/.test(s)||/\s/.test(s))return null;
 return s;
}
// The paths a final message names on its PATHS lines, or null when it has none.
export function pathsSaid(output:string|null|undefined):string[]|null{
 let said:string[]|null=null;
 for(const m of (output??'').matchAll(pathsLine)){
  said??=[];
  for(const p of m[1]!.split(/[,\s]+/)){const c=cleanPath(p);if(c&&!/^(none|unknown|n\/a|tbd)$/i.test(c)&&!said.includes(c)&&said.length<maxPaths)said.push(c)}
 }
 return said;
}
// Only a standalone marker in the final result counts. Never treat a quotation,
// a fenced example or a conflicting plan as a request to stop automatic work.
export function noImplementation(output:string|null|undefined):boolean{
 if(!output)return false;
 const lines=[...output.matchAll(pathsLine)].filter(m=>!/^[^:]*>/.test(m[0]));
 if(lines.length!==1)return false;
 const m=lines[0]!;
 if(!/^none[*_`]*[ \t]*$/i.test(m[1]!))return false;
 return output.slice(m.index+m[0].length).replace(acceptLine,'').trim()==='';
}
// The open issue a triage found its cause in (SAME CAUSE: #12), or null: none said, or lines that disagree.
export function sameCauseSaid(output:string|null|undefined):number|null{
 const said=new Set([...(output??'').matchAll(/^[ \t]*(?:[-*][ \t]+)?[*_`]*SAME CAUSE:[*_`]*[ \t]*[*_`]*#(\d{1,9})\b/gm)].map(m=>Number(m[1])));
 return said.size===1?[...said][0]!:null;
}
// How much a triaged issue matters (IMPACT: high | normal | low): 2, 1, 0; 1 when it is not said.
export const impactSaid=(output:string|null|undefined):number=>{
 const m=[...(output??'').matchAll(/^[ \t]*(?:[-*][ \t]+)?[*_`]*IMPACT:[*_`]*[ \t]*[*_`]*(high|normal|low)\b/gm)].at(-1);
 return m?({high:2,normal:1,low:0} as Record<string,number>)[m[1]!]!:1;
};
// The acceptance criteria a final message gives on its ACCEPT lines: the first 20, each whole (assignment-sections.ts
// bounds what an assignment carries of them), and how many more there are.
export const maxAccept=20;
const criteria=(output:string|null|undefined)=>[...(output??'').matchAll(acceptLine)].map(m=>m[1]!.replace(/[*_`\s]+$/,'').trim()).filter(Boolean);
export const acceptanceSaid=(output:string|null|undefined):string[]=>criteria(output).slice(0,maxAccept);
export const acceptanceLeftOut=(output:string|null|undefined):number=>Math.max(0,criteria(output).length-maxAccept);
// A criterion for a list the lead reads, never for an agent or a comparison: at most 500 characters, never half of one, marked when cut.
export const shownCriterion=(c:string)=>c.length<=500?c:c.slice(0,496).replace(/[\uD800-\uDBFF]$/,'')+' […]';

// Pin each position to the entire ordered list before display shortening. Keep these refs with
// the assignment: parsing against a later triage cannot recover what the writer received.
type Criterion={ref:string,text:string};
export function acceptanceSnapshot(task:number,attempt:number,output:string|null|undefined):Criterion[]{
 const list=acceptanceSaid(output);
 const digest=createHash('sha256').update(JSON.stringify(list)).digest('hex');
 return list.map((text,i)=>({ref:`T${task}.${attempt}.${digest}.C${i+1}`,text}));
}

type Claim={ref:string,disposition:'covered'|'partial'|'remaining',evidence:string};
// Only consecutive plain lines starting at the very beginning of the report:
// CLAIM: <assigned ref> covered|partial|remaining "<JSON string evidence>"
// A closing quote is required even at EOF. Never resume in examples or a tail saved by clip().
// Keep conflicting statements in order. Absence says nothing about coverage.
export function claimsSaid(output:string|null|undefined,assigned:readonly Criterion[]):{claims:Claim[],omitted:boolean}{
 const claims:Claim[]=[];
 let omitted=false;
 for(const [i,line] of (output??'').split(/\r?\n/,maxAccept+1).entries()){
  if(line!=='CLAIM:'&&!line.startsWith('CLAIM: '))break;
  if(i===maxAccept){omitted=true;break}
  if(line.length>4096){omitted=true;continue}
  const m=/^CLAIM: (\S+) (covered|partial|remaining) (".*")$/.exec(line);
  if(!m||!assigned.some(c=>c.ref===m[1]))continue;
  let evidence:string;
  try{evidence=JSON.parse(m[3]!)}catch{continue}
  if(!evidence.isWellFormed()||/[\r\n\u2028\u2029]/.test(evidence)||!/[\p{L}\p{N}]/u.test(evidence))continue;
  claims.push({ref:m[1]!,disposition:m[2] as Claim['disposition'],evidence:shownCriterion(evidence.trim())});
 }
 return {claims,omitted};
}

// Whether a review says what it ran or checked: a RAN or CHECKED line with something after it.
export function evidenceSaid(output:string|null|undefined):boolean{
 for(const m of (output??'').matchAll(evidenceLine))if(/[A-Za-z0-9]/.test(m[1]!))return true;
 return false;
}

// Whether two paths touch: the same, or one a directory holding the other ("src/" or "src" holds "src/a.ts").
const under=(dir:string,p:string)=>p.startsWith(dir.endsWith('/')?dir:dir+'/');
export const touches=(a:string,b:string)=>a.replace(/\/$/,'')===b.replace(/\/$/,'')||under(a,b)||under(b,a);
// The paths of a that touch some path of b (the more specific of each pair), at most 20.
export function overlap(a:readonly string[],b:readonly string[]):string[]{
 const out=new Set<string>();
 for(const x of a)for(const y of b)if(touches(x,y)){out.add(under(x,y)?y:x);if(out.size>=20)return [...out]}
 return [...out];
}

// The latest finished triage of an issue (a top-level task of role triage), or null.
export const triageOf=(db:Rdb,repo:string,number:number)=>db.get<{id:number,attempts:number,output:string|null}>('task',
 {repo:ci(repo),number,kind:'issue',role:'triage',parent:null,state:'done'},{order:[['id','desc']],cols:['id','attempts','output']});

// A private task.acceptance receipt. Only the refs need keeping: each binds the entire ordered list.
// Never infer a legacy attempt's assignment from today's plan, even if its report quotes a valid ref.
export type AcceptancePin={task:number,attempt:number,refs:string[],left_out:number};
export function assignedCriteria(db:Rdb,task:number,attempt:number):Criterion[]{
 const t=db.get<{repo:string,number:number}>('task',{id:task},{cols:['repo','number']});
 if(!t)return [];
 const tr=triageOf(db,t.repo,t.number);
 if(!tr)return [];
 const receipt=db.find<{seq:number,data:string}>('event',{type:'task.acceptance',subject:String(task)},{cols:['seq','data']})
  .find(e=>JSON.parse(e.data).attempt===attempt);
 if(!receipt)return [];
 const pin:AcceptancePin|undefined=JSON.parse(receipt.data).acceptance;
 if(!pin||pin.task!==tr.id||pin.attempt!==tr.attempts)return [];
 // triageOf can fall back to this plan when a newer finished triage reopens.
 // That does not restore receipts the newer plan already invalidated.
 const newer=db.find<{id:number}>('task',{repo:ci(t.repo),number:t.number,kind:'issue',role:'triage',parent:null,id:gt(tr.id)},{cols:['id']});
 if(newer.length&&db.find<{data:string}>('event',{type:'task.reopened',subject:oneOf(newer.map(r=>String(r.id))),seq:gt(receipt.seq)},{cols:['data']})
  .some(e=>JSON.parse(e.data).from==='done'))return [];
 const list=acceptanceSnapshot(tr.id,tr.attempts,tr.output);
 return list.length===pin.refs.length&&list.every((c,i)=>c.ref===pin.refs[i])?list:[];
}

// Live work on a project's issues and the paths it touches: each draft not closed (its latest revision's
// files; before a revision, the triage plan's paths), and each issue a writer works on without a draft
// yet (the triage plan's paths). source says where the paths come from; paths [] means none known.
// live: a writer task is live (open, assigned or waiting) on the item now, and does not wait for a readiness record
// (readiness.ts): one that does is shown in writer, and holds no other work back.
export type Work={repo:string,number:number,draft:number|null,revision:number|null,writer:string|null,live:boolean,source:'revision'|'triage'|'none',paths:string[]};
// Asked for with each item of a project: read again only once a draft, a revision or a task changed. Never changed by who asks.
export const liveWork=(db:Rdb,repo?:string|null):readonly Work[]=>{
 const work=db.memo(`work ${repo?.toLowerCase()??''}`,['draft','draft_revision','task'],()=>readWork(db,repo)),waits=unready(db,repo);
 if(!waits.size)return work;
 const held=new Set([...waits.values()].map(t=>`${t.repo.toLowerCase()}#${t.number}`));
 return work.map(w=>w.live&&held.has(`${w.repo.toLowerCase()}#${w.number}`)?{...w,live:false}:w);
};
function readWork(db:Rdb,repo?:string|null):Work[]{
 const out=new Map<string,Work>();
 const key=(r:string,n:number)=>`${r.toLowerCase()}#${n}`;
 const plan=(r:string,n:number)=>pathsSaid(triageOf(db,r,n)?.output);
 const inRepo:Record<string,Cond>=repo!=null?{repo:ci(repo)}:{};
 const open=db.find<{id:number,repo:string,number:number}>('draft',{state:ne('closed'),...inRepo},{order:'id',cols:['id','repo','number']});
 // Each draft's latest revision.
 const latest=new Map<number,{n:number,files:string}>();
 for(const r of db.find<{draft:number,n:number,files:string}>('draft_revision',{draft:oneOf(open.map(d=>d.id))},{cols:['draft','n','files']}))
  if((latest.get(r.draft)?.n??-Infinity)<r.n)latest.set(r.draft,r);
 for(const o of open){
  const r=latest.get(o.id),d={...o,n:r?.n??null,files:r?.files??null};
  const files=d.files?(JSON.parse(d.files) as string[]):[];
  const p=files.length?null:plan(d.repo,d.number);
  out.set(key(d.repo,d.number),{repo:d.repo,number:d.number,draft:d.id,revision:d.n,writer:null,live:false,source:files.length?'revision':p?.length?'triage':'none',paths:files.length?files:p??[]});
 }
 for(const t of db.find<{id:number,repo:string,number:number,role:string}>('task',{kind:'issue',parent:null,state:oneOf(['open','assigned','waiting']),...inRepo},
  {order:'id',cols:['id','repo','number','role']})){
  if(!isWriter(t.role))continue;
  const k=key(t.repo,t.number),w=out.get(k);
  if(w){w.writer??=`${t.role} (task ${t.id})`;w.live=true;continue}
  const p=plan(t.repo,t.number)??[];
  out.set(k,{repo:t.repo,number:t.number,draft:null,revision:null,writer:`${t.role} (task ${t.id})`,live:true,source:p.length?'triage':'none',paths:p});
 }
 return [...out.values()];
}
// What an issue's work is expected to touch: its live draft's latest files, else its triage plan's paths.
export function expectedPaths(db:Rdb,repo:string,number:number):Pick<Work,'source'|'paths'>{
 const w=liveWork(db,repo).find(w=>w.number===number);
 if(w&&w.paths.length)return {source:w.source,paths:w.paths};
 const p=pathsSaid(triageOf(db,repo,number)?.output)??[];
 return {source:p.length?'triage':'none',paths:p};
}
export type Overlap={repo:string,items:[number,number],paths:string[],live:boolean};
// Pairs of live work in the same project whose paths touch, at most limit; live: a writer works on either
// side now (pairs of open drafts with no writer are information only).
export function overlaps(db:Rdb,repo?:string|null,limit=50):Overlap[]{
 const work=liveWork(db,repo).filter(w=>w.paths.length);
 const out:Overlap[]=[];
 for(let i=0;i<work.length;i++)for(let j=i+1;j<work.length;j++){
  const a=work[i]!,b=work[j]!;
  if(a.repo.toLowerCase()!==b.repo.toLowerCase())continue;
  const paths=overlap(a.paths,b.paths);
  if(paths.length)out.push({repo:a.repo,items:[a.number,b.number],paths,live:a.live||b.live});
  if(out.length>=limit)return out;
 }
 return out;
}
// The live work of other issues in the project that the paths touch, for one item; live: a writer works
// on that issue now (only that may hold work back: auto-fill).
export function overlapsWith(db:Rdb,repo:string,number:number,paths:readonly string[]){
 if(!paths.length)return [];
 return liveWork(db,repo).filter(w=>w.number!==number&&w.paths.length).map(w=>({number:w.number,draft:w.draft,revision:w.revision,writer:w.writer,live:w.live,source:w.source,paths:overlap(paths,w.paths)}))
  .filter(w=>w.paths.length);
}

// Findings and recommendations (HUB.md, Findings; Retrospective). In a final message, one line each:
//   FINDING: <low|medium|high> <path[:line]> — <title>   anyone: a problem seen outside the task, not fixed in it;
//                                                        the lines right after it (up to a blank line or another
//                                                        KEY: line) are its evidence. Severity and location are
//                                                        optional (medium; - or nothing for no location).
//   RECOMMEND: <role:NAME|lead|instructions|docs> — <what to change>   retro: one concrete change for next time
export type Severity='low'|'medium'|'high';
export const SEVERITIES:readonly Severity[]=['low','medium','high'];
export type FindingSaid={severity:Severity,path:string|null,line:number|null,title:string,evidence:string|null};
export type RecommendAbout='lead'|'instructions'|'docs'|'other'|`role:${string}`;
export type RecommendationSaid={about:RecommendAbout,text:string};
export const marker=(word:string)=>new RegExp(`^[ \\t>#*_\`-]*(?:${word})[ \\t*_\`]*:[ \\t*_\`]*(.*)$`,'i');
const findingLine=marker('finding'),recommendLine=marker('recommend'),anyKey=/^[ \t>#*_`-]*[A-Z][A-Z_]{2,}[ \t*_`]*:/;
const sep=/^\s*(?:—|–|--|-|:)\s*/;
const maxSaid=20;
// A title or text as the hub compares them: lower case, letters and digits, single spaces.
export const normalized=(text:string)=>text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim().slice(0,160);
const tidy=(s:string)=>s.replace(/[*_`\s]+$/,'').trim();
// The findings a final message reports on its FINDING lines, at most 20.
export function findingsSaid(output:string|null|undefined):FindingSaid[]{
 const lines=(output??'').split(/\r?\n/),out:FindingSaid[]=[];
 for(let i=0;i<lines.length&&out.length<maxSaid;i++){
  const m=findingLine.exec(lines[i]!);
  if(!m)continue;
  let rest=tidy(m[1]!),severity:Severity='medium';
  const sev=/^[[(]?(low|medium|high)[\])]?(?=[\s:,—–-]|$)[:,]?\s*/i.exec(rest);
  if(sev){severity=sev[1]!.toLowerCase() as Severity;rest=rest.slice(sev[0].length)}
  let path:string|null=null,line:number|null=null;
  const loc=/^(\S+)(?=\s|$)/.exec(rest);
  if(loc&&loc[1]!=='-'&&/[/.]/.test(loc[1]!)&&!/^[—–]/.test(loc[1]!)){
   const l=/^[`'"]?(.+?)(?::(\d{1,7})(?:[-:]\d{1,7})?)?[`'".,;:]*$/.exec(loc[1]!);
   const p=l?cleanPath(l[1]!):null;
   if(p&&/^[\w.@+/-]+$/.test(p)){path=p;line=l![2]?Number(l![2]):null;rest=rest.slice(loc[0].length)}
  }else if(loc?.[1]==='-'&&sep.test(rest.slice(1)))rest=rest.slice(1);
  const title=rest.replace(sep,'').trim().slice(0,200);
  if(!/[\p{L}\p{N}]/u.test(title))continue;
  const evidence:string[]=[];
  for(let j=i+1;j<lines.length&&evidence.length<20;j++){
   const e=lines[j]!;
   if(!e.trim()||anyKey.test(e))break;
   evidence.push(e.trimEnd());
  }
  const text=evidence.join('\n').slice(0,2000);
  out.push({severity,path,line,title,evidence:text||null});
 }
 return out;
}
// The recommendations a retrospective gives on its RECOMMEND lines, at most 20 of 500 characters.
export function recommendationsSaid(output:string|null|undefined):RecommendationSaid[]{
 const out:RecommendationSaid[]=[];
 for(const l of (output??'').split(/\r?\n/)){
  const m=recommendLine.exec(l);
  if(!m||out.length>=maxSaid)continue;
  let rest=tidy(m[1]!),about:RecommendAbout='other';
  const a=/^[[(]?(role[: ]([a-z][a-z0-9-]{0,31})|lead|instructions|docs)[\])]?(?=[\s:,—–-]|$)/i.exec(rest);
  if(a){about=a[2]?`role:${a[2].toLowerCase()}`:a[1]!.toLowerCase() as RecommendAbout;rest=rest.slice(a[0].length)}
  const text=rest.replace(sep,'').trim().slice(0,500);
  if(/[\p{L}\p{N}]/u.test(text))out.push({about,text});
 }
 return out;
}
