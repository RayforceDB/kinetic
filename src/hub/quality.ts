import type {Database} from 'bun:sqlite';
import {isWriter} from './rules';

// Quality over quantity (HUB.md, Independence and evidence; design/room-first.md G): what the hub reads
// in results to keep parallel work independent and reviews honest. Nothing here blocks work: overlaps
// are shown to the lead (draft_status, capacity, item_give), who merges or orders the items.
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
// The acceptance criteria a final message gives on its ACCEPT lines, at most 20 of 500 characters.
export function acceptanceSaid(output:string|null|undefined):string[]{
 const out:string[]=[];
 for(const m of (output??'').matchAll(acceptLine)){const c=m[1]!.replace(/[*_`\s]+$/,'').trim();if(c&&out.length<20)out.push(c.slice(0,500))}
 return out;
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
export const triageOf=(db:Database,repo:string,number:number)=>db.query<{id:number,output:string|null},[string,number]>(`SELECT id,output FROM task
 WHERE lower(repo)=lower(?) AND number=? AND kind='issue' AND role='triage' AND parent IS NULL AND state='done' ORDER BY id DESC LIMIT 1`).get(repo,number)??null;

// Live work on a project's issues and the paths it touches: each draft not closed (its latest revision's
// files; before a revision, the triage plan's paths), and each issue a writer works on without a draft
// yet (the triage plan's paths). source says where the paths come from; paths [] means none known.
export type Work={repo:string,number:number,draft:number|null,revision:number|null,writer:string|null,source:'revision'|'triage'|'none',paths:string[]};
export function liveWork(db:Database,repo?:string|null):Work[]{
 const out=new Map<string,Work>();
 const key=(r:string,n:number)=>`${r.toLowerCase()}#${n}`;
 const plan=(r:string,n:number)=>pathsSaid(triageOf(db,r,n)?.output);
 for(const d of db.query<{id:number,repo:string,number:number,n:number|null,files:string|null},[string|null]>(`SELECT d.id,d.repo,d.number,r.n,r.files FROM draft d
  LEFT JOIN draft_revision r ON r.draft=d.id AND r.n=(SELECT max(n) FROM draft_revision WHERE draft=d.id)
  WHERE d.state<>'closed' AND (?1 IS NULL OR lower(d.repo)=lower(?1)) ORDER BY d.id`).all(repo??null)){
  const files=d.files?(JSON.parse(d.files) as string[]):[];
  const p=files.length?null:plan(d.repo,d.number);
  out.set(key(d.repo,d.number),{repo:d.repo,number:d.number,draft:d.id,revision:d.n,writer:null,source:files.length?'revision':p?.length?'triage':'none',paths:files.length?files:p??[]});
 }
 for(const t of db.query<{id:number,repo:string,number:number,role:string},[string|null]>(`SELECT id,repo,number,role FROM task WHERE kind='issue' AND parent IS NULL
  AND state IN ('open','assigned','waiting') AND (?1 IS NULL OR lower(repo)=lower(?1)) ORDER BY id`).all(repo??null)){
  if(!isWriter(t.role))continue;
  const k=key(t.repo,t.number),w=out.get(k);
  if(w){w.writer??=`${t.role} (task ${t.id})`;continue}
  const p=plan(t.repo,t.number)??[];
  out.set(k,{repo:t.repo,number:t.number,draft:null,revision:null,writer:`${t.role} (task ${t.id})`,source:p.length?'triage':'none',paths:p});
 }
 return [...out.values()];
}
// What an issue's work is expected to touch: its live draft's latest files, else its triage plan's paths.
export function expectedPaths(db:Database,repo:string,number:number):Pick<Work,'source'|'paths'>{
 const w=liveWork(db,repo).find(w=>w.number===number);
 if(w&&w.paths.length)return {source:w.source,paths:w.paths};
 const p=pathsSaid(triageOf(db,repo,number)?.output)??[];
 return {source:p.length?'triage':'none',paths:p};
}
export type Overlap={repo:string,items:[number,number],paths:string[]};
// Pairs of live work in the same project whose paths touch, at most limit.
export function overlaps(db:Database,repo?:string|null,limit=50):Overlap[]{
 const work=liveWork(db,repo).filter(w=>w.paths.length);
 const out:Overlap[]=[];
 for(let i=0;i<work.length;i++)for(let j=i+1;j<work.length;j++){
  const a=work[i]!,b=work[j]!;
  if(a.repo.toLowerCase()!==b.repo.toLowerCase())continue;
  const paths=overlap(a.paths,b.paths);
  if(paths.length)out.push({repo:a.repo,items:[a.number,b.number],paths});
  if(out.length>=limit)return out;
 }
 return out;
}
// The live work of other issues in the project that the paths touch, for one item.
export function overlapsWith(db:Database,repo:string,number:number,paths:readonly string[]){
 if(!paths.length)return [];
 return liveWork(db,repo).filter(w=>w.number!==number&&w.paths.length).map(w=>({number:w.number,draft:w.draft,revision:w.revision,writer:w.writer,source:w.source,paths:overlap(paths,w.paths)}))
  .filter(w=>w.paths.length);
}
