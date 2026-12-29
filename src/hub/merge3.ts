import {createHash} from 'node:crypto';
import {applyPatch,NotText,parsePatch,PatchError} from './patch';

// A three-way merge of a draft's patch into a newer commit of its base branch (publish.ts, refreshed), as
// GitHub merges a pull request: what only one side changed is taken, what both changed the same way is taken
// once, and what both changed differently is a conflict. The hub has no git: files are read through the API
// and merged here, line by line. A file renamed on the base branch is read as deleted there (git would follow
// the rename): a conflict said where git may see none, never the other way round.
//
// The root changelog has one check more (#332). A release renames the heading a draft's note is under, or adds the section
// the draft adds too: line by line that merges cleanly, and the note is in released text or the section there twice. So
// when both sides changed it, what the draft changed must stay under the `#` and `##` headings it had there, and no section
// may be new on both sides; otherwise it is a conflict like any other, marked where the draft's lines are. Headings are only
// compared, never read: no version, no word such as Unreleased is assumed.

type Read=(path:string)=>Promise<{content:string,mode:string}|null>;
export type Conflict={path:string,what:'content'|'sections'|'deleted-in-base'|'changed-in-base'|'both-added'|'not-text'};
// sections: only the check of the changelog's headings found it.
// The merged work as a patch against the newer commit. Files in conflict carry git's markers (ours: the
// draft's revision, theirs: the base branch), so it applies there as it is.
export type Merged={patch:string,conflicts:Conflict[],marked?:string[]};

// Lines with their line ends, so a missing one at the end of a file is a difference like any other.
const linesOf=(s:string)=>s===''?[]:s.split(/(?<=\n)/);
// Where two texts differ: lines [a0,a1) of a became lines [b0,b1) of b, in order, never touching.
type Edit={a0:number,a1:number,b0:number,b1:number};

// The shortest edit script (Myers), or null past `max` edits: the caller then takes the block as replaced.
function myers(a:string[],b:string[],a0:number,a1:number,b0:number,b1:number,max:number):Edit[]|null{
 const n=a1-a0,m=b1-b0,limit=Math.min(n+m,max),off=limit+1;
 const v=new Int32Array(2*limit+3),trace:Int32Array[]=[];
 for(let d=0;d<=limit;d++){
  trace.push(v.slice(off-d-1,off+d+2));
  for(let k=-d;k<=d;k+=2){
   let x=k===-d||(k!==d&&v[off+k-1]!<v[off+k+1]!)?v[off+k+1]!:v[off+k-1]!+1,y=x-k;
   while(x<n&&y<m&&a[a0+x]===b[b0+y]){x++;y++}
   v[off+k]=x;
   if(x<n||y<m)continue;
   const out:Edit[]=[];
   for(let D=d,px=n,py=m;D>0;D--){
    const t=trace[D]!,at=(q:number)=>t[q+D+1]!,q=px-py;
    const pk=q===-D||(q!==D&&at(q-1)<at(q+1))?q+1:q-1,fx=at(pk),fy=fx-pk;
    // One line deleted or inserted at (fx,fy); what follows up to (px,py) is equal.
    const last=out.at(-1),e=pk===q+1?{a0:a0+fx,a1:a0+fx,b0:b0+fy,b1:b0+fy+1}:{a0:a0+fx,a1:a0+fx+1,b0:b0+fy,b1:b0+fy};
    if(last&&last.a0===e.a1&&last.b0===e.b1){last.a0=e.a0;last.b0=e.b0}else out.push(e);
    px=fx;py=fy;
   }
   return out.reverse();
  }
 }
 return null;
}
export function diffLines(a:string[],b:string[]):Edit[]{
 const out:Edit[]=[];
 const add=(e:Edit)=>{const l=out.at(-1);if(l&&l.a1===e.a0&&l.b1===e.b0){l.a1=e.a1;l.b1=e.b1}else out.push(e)};
 const walk=(a0:number,a1:number,b0:number,b1:number)=>{
  while(a0<a1&&b0<b1&&a[a0]===b[b0]){a0++;b0++}
  while(a0<a1&&b0<b1&&a[a1-1]===b[b1-1]){a1--;b1--}
  if(a0===a1&&b0===b1)return;
  if(a0===a1||b0===b1)return add({a0,a1,b0,b1});
  const exact=myers(a,b,a0,a1,b0,b1,1000);
  if(exact){for(const e of exact)add(e);return}
  // Far apart: split at the lines that are unique on both sides and in the same order (patience).
  const seen=new Map<string,{n:number,m:number,i:number,j:number}>();
  for(let i=a0;i<a1;i++){const s=seen.get(a[i]!);if(s)s.n++;else seen.set(a[i]!,{n:1,m:0,i,j:-1})}
  for(let j=b0;j<b1;j++){const s=seen.get(b[j]!);if(s){s.m++;s.j=j}}
  const both=[...seen.values()].filter(s=>s.n===1&&s.m===1).sort((x,y)=>x.i-y.i);
  // The longest run of them increasing on both sides.
  const tops:number[]=[],prev:number[]=[];
  both.forEach((s,at)=>{
   let lo=0,hi=tops.length;
   while(lo<hi){const mid=(lo+hi)>>1;if(both[tops[mid]!]!.j<s.j)lo=mid+1;else hi=mid}
   prev[at]=lo?tops[lo-1]!:-1;tops[lo]=at;
  });
  const anchors:{i:number,j:number}[]=[];
  for(let at=tops.length?tops.at(-1)!:-1;at>=0;at=prev[at]!)anchors.push(both[at]!);
  if(!anchors.length)return add({a0,a1,b0,b1});
  let i=a0,j=b0;
  for(const x of anchors.reverse()){walk(i,x.i,j,x.j);i=x.i+1;j=x.j+1}
  walk(i,a1,j,b1);
 };
 walk(0,a.length,0,b.length);
 return out;
}

export const markerOurs=(label:string)=>`<<<<<<< ${label}`;
const withEnd=(l:string[])=>l.length&&!l.at(-1)!.endsWith('\n')?[...l.slice(0,-1),l.at(-1)!+'\n']:l;
/** The changelog whose sections are checked: the one at the root of the repository, and no other file. */
export const changelog='CHANGELOG.md';
// Reads Markdown line by line: next gives the section a line is in, as its `#` and `##` headings (a heading is in the
// section above its own level), and own the section it opens, if it is such a heading. None is read in a fenced block, which
// may open on a list line (`- ```md`): item is the column its text is at then, 0 otherwise, and the block ends with the item.
// here: the section reached; copy: another reader going on from there.
const columns=(s:string)=>{let n=0;for(const c of s)n+=c==='\t'?4-n%4:1;return n};
function sections(top='',sub='',fence='',item=0){
 return {here:()=>JSON.stringify([top,sub]),copy:()=>sections(top,sub,fence,item),next(line:string):{at:string,own:string|null}{
  const at=JSON.stringify([top,sub]);
  if(fence){
   const [,pad,mark]=/^([ \t]*)(`{3,}(?!`)|~{3,}(?!~))?/.exec(line)!,indent=columns(pad!),rest=line.slice(pad!.length+(mark?.length??0)).trim();
   if(mark&&mark[0]===fence[0]&&mark.length>=fence.length&&!rest&&indent<=item+3){fence='';return {at,own:null}}
   // A line left of the item's text is not in it: read below as any other.
   if(indent>=item||!rest&&!mark)return {at,own:null};
   fence='';
  }
  const open=/^( {0,3}(?:(?:[-+*]|\d{1,9}[.)])[ \t]{1,4})*)(`{3,}|~{3,})(.*)/.exec(line);
  if(open&&!(open[2]![0]==='`'&&open[3]!.includes('`'))){fence=open[2]!;item=open[1]!.trim()?columns(open[1]!):0;return {at,own:null}}
  const h=/^ {0,3}(##?)(?:[ \t]+(.*))?$/.exec(line.trimEnd());
  if(!h)return {at,own:null};
  const text=`${h[1]} ${(h[2]??'').trim()}`;
  if(h[1]==='#'){top=text;sub='';return {at:JSON.stringify(['','']),own:JSON.stringify([top,''])}}
  sub=text;
  return {at:JSON.stringify([top,'']),own:JSON.stringify([top,sub])};
 }};
}
const sectionsOf=(l:string[])=>{const s=sections();return l.map(x=>({before:s.here(),...s.next(x)}))};
// The sections text has more often than base.
function added(base:string[],text:string[]){
 const n=new Map<string,number>();
 for(const x of sectionsOf(text))if(x.own!==null)n.set(x.own,(n.get(x.own)??0)+1);
 for(const x of sectionsOf(base))if(x.own!==null)n.set(x.own,(n.get(x.own)??0)-1);
 return new Set([...n].filter(([,k])=>k>0).map(([s])=>s));
}

/** Merges two texts that both come from base. conflicts: how many places both changed differently. headings: also where what
 * ours changed would leave its section, or both add the same one (above); moved says how many of the conflicts are only that. */
export function merge3(base:string,ours:string,theirs:string,labels:{ours:string,theirs:string},headings=false):{text:string,conflicts:number,moved:number}{
 if(ours===theirs||theirs===base)return {text:ours,conflicts:0,moved:0};
 if(ours===base)return {text:theirs,conflicts:0,moved:0};
 const o=linesOf(base),a=linesOf(ours),b=linesOf(theirs),ea=diffLines(o,a),eb=diffLines(o,b);
 const out:string[]=[];
 // The sections of ours, those both add, and where the merged text is: in a conflict as theirs has it, the text to keep.
 const end=sections();
 if(headings)for(const l of a)end.next(l);
 const mine=headings?sectionsOf(a):[],mineEnd=end.here(),theirsToo=headings?added(o,b):null,both=headings?new Set([...added(o,a)].filter(s=>theirsToo!.has(s))):null;
 const merged=sections();
 const read=(l:string[])=>{if(headings)for(const x of l)merged.next(x)};
 const push=(l:string[],from:number,to:number)=>{for(let k=from;k<to;k++){out.push(l[k]!);if(headings)merged.next(l[k]!)}};
 const mark=(x:string[],y:string[])=>{
  conflicts++;
  out.push(markerOurs(labels.ours)+'\n',...withEnd(x),'=======\n',...withEnd(y),`>>>>>>> ${labels.theirs}\n`);
  read(y);
 };
 const twice=(own:string|null)=>own!==null&&both!.has(own);
 // Whether lines [from,to) of ours, which only ours changed (lines [lo,hi) of the base before), would be in another section
 // of the merged text than in ours, or open one both add. Lines only taken out: whether what they were in is another one now.
 const leaves=(lo:number,hi:number,from:number,to:number)=>{
  if(from===to)return !sectionsOf(o).slice(lo,hi).some(x=>x.own!==null)&&(mine[from]?.before??mineEnd)!==merged.here();
  const probe=merged.copy();
  return mine.slice(from,to).some((m,k)=>{const l=a[from+k]!;return probe.next(l).at!==m.at&&l.trim()!==''||twice(m.own)});
 };
 let at=0,i=0,j=0,da=0,dbb=0,conflicts=0,moved=0;
 // da, dbb: how far a line of the base is moved in ours and theirs by the edits before it.
 while(i<ea.length||j<eb.length){
  // A region both sides touch: edits that overlap, or that meet with no unchanged line between them (as git).
  const lo=Math.min(ea[i]?.a0??Infinity,eb[j]?.a0??Infinity);
  let hi=lo,fa=i,fb=j;
  for(let grew=true;grew;){
   grew=false;
   if(ea[fa]&&ea[fa]!.a0<=hi){hi=Math.max(hi,ea[fa]!.a1);fa++;grew=true}
   if(eb[fb]&&eb[fb]!.a0<=hi){hi=Math.max(hi,eb[fb]!.a1);fb++;grew=true}
  }
  push(o,at,lo);
  const span=(es:Edit[],from:number,to:number,d:number)=>{const e=to>from?es[to-1]!:null;return {from:lo+d,to:e?e.b1+(hi-e.a1):hi+d,d:e?e.b1-e.a1:d}};
  const sa=span(ea,i,fa,da),sb=span(eb,j,fb,dbb);
  if(fb===j){
   if(headings&&leaves(lo,hi,sa.from,sa.to)){moved++;mark(a.slice(sa.from,sa.to),b.slice(sb.from,sb.to))}
   else push(a,sa.from,sa.to);
  }
  else if(fa===i)push(b,sb.from,sb.to);
  else{
   let x=a.slice(sa.from,sa.to),y=b.slice(sb.from,sb.to),head=0,tail=0;
   while(head<x.length&&head<y.length&&x[head]===y[head])head++;
   while(tail<x.length-head&&tail<y.length-head&&x[x.length-1-tail]===y[y.length-1-tail])tail++;
   if(head===x.length&&head===y.length){
    if(mine.slice(sa.from,sa.to).some(m=>twice(m.own))){moved++;mark(x,y)}
    else push(x,0,x.length);
   }else{
    push(x,0,head);
    mark(x.slice(head,x.length-tail),y.slice(head,y.length-tail));
    push(x,x.length-tail,x.length);
   }
  }
  at=hi;i=fa;j=fb;da=sa.d;dbb=sb.d;
 }
 push(o,at,o.length);
 return {text:out.join(''),conflicts,moved};
}

const quote=(p:string)=>/[\x00-\x1f\x7f"\\]|[^\x00-\x7f]/.test(p)
 ?`"${[...Buffer.from(p)].map(c=>c===34?'\\"':c===92?'\\\\':c<32||c>126?'\\'+c.toString(8).padStart(3,'0'):String.fromCharCode(c)).join('')}"`:p;
/** One file's change as git writes it; null content: no file on that side. Empty when nothing changed. */
export function filePatch(path:string,was:{content:string,mode:string}|null,now:{content:string,mode:string}|null):string{
 if(!was&&!now||was&&now&&was.content===now.content&&was.mode===now.mode)return '';
 const a=linesOf(was?.content??''),b=linesOf(now?.content??''),edits=diffLines(a,b);
 const A=quote('a/'+path),B=quote('b/'+path),out=[`diff --git ${A} ${B}`];
 if(!was)out.push(`new file mode ${now!.mode}`);
 else if(!now)out.push(`deleted file mode ${was.mode}`);
 else if(was.mode!==now.mode)out.push(`old mode ${was.mode}`,`new mode ${now.mode}`);
 if(!edits.length)return out.join('\n')+'\n';
 // A name with a space is ended by a tab, as git does, so the line's end is not read as part of it.
 const tab=path.includes(' ')?'\t':'';
 out.push(`--- ${was?A+tab:'/dev/null'}`,`+++ ${now?B+tab:'/dev/null'}`);
 const line=(c:string,l:string)=>l.endsWith('\n')?out.push(c+l.slice(0,-1)):out.push(c+l,'\\ No newline at end of file');
 for(let k=0;k<edits.length;){
  let z=k;
  while(edits[z+1]&&edits[z+1]!.a0-edits[z]!.a1<=6)z++;
  const a0=Math.max(0,edits[k]!.a0-3),a1=Math.min(a.length,edits[z]!.a1+3),b0=edits[k]!.b0-(edits[k]!.a0-a0),b1=edits[z]!.b1+(a1-edits[z]!.a1);
  const range=(from:number,to:number)=>`${to>from?from+1:from},${to-from}`;
  out.push(`@@ -${range(a0,a1)} +${range(b0,b1)} @@`);
  let p=a0;
  for(let e=k;e<=z;e++){
   const x=edits[e]!;
   for(;p<x.a0;p++)line(' ',a[p]!);
   for(;p<x.a1;p++)line('-',a[p]!);
   for(let q=x.b0;q<x.b1;q++)line('+',b[q]!);
  }
  for(;p<a1;p++)line(' ',a[p]!);
  k=z+1;
 }
 return out.join('\n')+'\n';
}

const piecesOf=(patch:string)=>patch.split(/(?<=\n)(?=diff --git )/).filter(p=>p.startsWith('diff --git '));

/**
 * A patch written against `base`, merged into `next`, a newer commit of the same branch. Throws PatchError when it does not apply to base.
 * overlap, when given, gets the paths the patch touches that `next` has otherwise than `base` (content, mode, a file there or gone, a
 * rename's other end), conflicting or not, every one of them, each with a digest of what `next` has there: where both changed, which a clean
 * merge says nothing about (#372).
 */
export async function mergePatch(patch:string,base:Read,next:Read,labels:{ours:string,theirs:string},overlap?:Map<string,string>):Promise<Merged>{
 // Each file's own piece of the patch, for those the base did not touch: kept to the byte (binaries, modes, renames).
 const pieces=piecesOf(patch),files=parsePatch(patch);
 const out:string[]=[],conflicts:Conflict[]=[],marked:string[]=[];
 // What the base has at a path, also where it is no text: never merged then, only known to be there.
 const look=async(path:string)=>next(path).catch(e=>{if(e instanceof PatchError)return 'binary' as const;throw e});
 const same=(x:{content:string,mode:string}|null,y:{content:string,mode:string}|null)=>x?.content===y?.content&&x?.mode===y?.mode;
 for(const [n,f] of files.entries()){
  const from=f.from,to=f.to,path=to??from!;
  const was=from===null?null:await base(from),there=from===null?null:await look(from);
  const target=to!==null&&to!==from?await look(to):null;
  if(overlap&&(there==='binary'||target||from!==null&&!same(was,there)))
   overlap.set(path,createHash('sha256').update(JSON.stringify([there,target])).digest('hex').slice(0,16));
  if(there==='binary'||target==='binary'||was&&there&&(was.mode==='120000'||there.mode==='120000')&&!same(was,there)){
   // No text on the base's side (or a link both sides have): nothing to merge line by line. It stays as the base has it.
   conflicts.push({path,what:'not-text'});
   continue;
  }
  if(same(was,there)&&!target){out.push(pieces[n]!);continue}
  if(to===null){
   // The draft deletes a file the base changed: kept as the base has it, for the round to decide.
   if(there)conflicts.push({path,what:'changed-in-base'});
   continue;
  }
  // The file as the revision has it. Binaries are new files only (patch.ts).
  const change=(await applyPatch(pieces[n]!,base)).find(c=>c.path===to)!;
  if(f.binary){
   // On the base too, with other bytes or none to compare as text: the base's stays, and the round decides.
   if(!target||!Buffer.from(target.content,'utf8').equals(f.binary))conflicts.push({path,what:'both-added'});
   continue;
  }
  const ours={content:change.content!,mode:change.mode!};
  if(from===null||target){
   if(target?.content===ours.content){out.push(filePatch(to,target,{...ours}));if(from!==null&&there)out.push(filePatch(from,there,null));continue}
   const m=merge3('',ours.content,target!.content,labels);
   if(m.conflicts)marked.push(path);
   conflicts.push({path,what:'both-added'});
   out.push(filePatch(to,target,{content:m.text,mode:ours.mode}));
   if(from!==null&&there)out.push(filePatch(from,there,null));
   continue;
  }
  if(!there){
   conflicts.push({path,what:'deleted-in-base'});
   out.push(filePatch(to,null,ours));
   continue;
  }
  const m=merge3(was!.content,ours.content,there.content,labels,from===changelog&&to===changelog);
  if(m.conflicts)marked.push(path);
  if(m.conflicts)conflicts.push({path,what:m.moved===m.conflicts?'sections':'content'});
  const now={content:m.text,mode:ours.mode!==was!.mode?ours.mode:there.mode};
  if(to===from)out.push(filePatch(to,there,now));
  else out.push(filePatch(from,there,null),filePatch(to,null,now));
 }
 return {patch:out.join(''),conflicts,...marked.length?{marked}:{}};
}

/** Whether the changelog at a pull request's head, which has its base branch merged into it up to merged, would leave a section
 * wrong (above): merged once more into next, or already so, being just what merging patch (written against base) made of it line by
 * line, as GitHub's "Update branch" does. What anyone changed there since is their word. One that is not UTF-8 is compared too, all
 * of them by their bytes then: lines, headings and fences are ASCII. What could not be read is thrown on, never taken for clean. */
export async function changelogWrong(o:{head:Read,merged:Read,next:Read,patch?:string,base?:Read}):Promise<boolean>{
 const labels={ours:'',theirs:''},read=await Promise.all([o.head,o.merged,o.next].map(async r=>{
  try{return (await r(changelog))?.content??null}catch(e){if(e instanceof NotText)return e.bytes;throw e}
 }));
 // One character a byte, so what is equal here is equal there.
 const raw=read.some(x=>x instanceof Buffer),same=(x:string|Buffer)=>raw?Buffer.from(x as string).toString('latin1'):x as string;
 const [now,was,there]=read.map(x=>x===null?null:same(x));
 if(now==null||was==null)return false;
 if(there!=null&&merge3(was,now,there,labels,true).conflicts>0)return true;
 const n=o.patch&&o.base?parsePatch(o.patch).findIndex(f=>f.from===changelog&&f.to===changelog):-1;
 if(n<0)return false;
 const base=(await o.base!(changelog))?.content,made=(await applyPatch(piecesOf(o.patch!)[n]!,o.base!))[0]?.content;
 if(base==null||made==null)return false;
 const from=same(base),ours=same(made);
 const plain=merge3(from,ours,was,labels);
 return !plain.conflicts&&plain.text===now&&merge3(from,ours,was,labels,true).conflicts>0;
}
