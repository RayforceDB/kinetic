// Applies a `git diff` (text only) to files the caller reads, so the hub can
// turn an agent's final patch into a commit through the GitHub API. Hunks must
// apply exactly where they say: the patch was made against the same commit.

export type FileChange={path:string,from:string|null,mode:string|null,content:string|null};  // content null: deleted
export class PatchError extends Error{}

type Hunk={oldStart:number,lines:string[]};
type FilePatch={from:string|null,to:string|null,mode:string|null,hunks:Hunk[],rename:boolean,noNewline:{old:boolean,new:boolean}};

const unquote=(p:string)=>{
 if(!p.startsWith('"'))return p;
 try{return JSON.parse(p.replace(/\\([0-7]{3})/g,(_,o)=>String.fromCharCode(parseInt(o,8)))) as string}catch{throw new PatchError('Unsupported path quoting')}
};
const strip=(p:string,prefix:'a/'|'b/')=>{const u=unquote(p.trim());if(u==='/dev/null')return null;if(!u.startsWith(prefix))throw new PatchError(`Unexpected path ${u}`);return u.slice(2)};

export function parsePatch(text:string):FilePatch[]{
 const lines=text.split('\n');
 if(lines.at(-1)==='')lines.pop();
 const files:FilePatch[]=[];
 let f:FilePatch|null=null,hunk:Hunk|null=null,remainingOld=0,remainingNew=0;
 for(let i=0;i<lines.length;i++){
  const line=lines[i]!;
  if(hunk&&(remainingOld>0||remainingNew>0)){
   const c=line[0];
   if(c===' '||line===''){hunk.lines.push(' '+line.slice(1));remainingOld--;remainingNew--;continue}
   if(c==='-'){hunk.lines.push(line);remainingOld--;continue}
   if(c==='+'){hunk.lines.push(line);remainingNew--;continue}
   if(c==='\\'){markNoNewline(f!,hunk);continue}
   throw new PatchError('Truncated hunk');
  }
  if(line.startsWith('\\')&&hunk){markNoNewline(f!,hunk);continue}
  if(line.startsWith('diff --git ')){
   f={from:null,to:null,mode:null,hunks:[],rename:false,noNewline:{old:false,new:false}};hunk=null;files.push(f);
   const m=/^diff --git (\S+|"[^"]+") (\S+|"[^"]+")$/.exec(line);
   if(m){f.from=strip(m[1]!,'a/');f.to=strip(m[2]!,'b/')}
   continue;
  }
  if(!f)throw new PatchError('Not a git diff');
  if(line.startsWith('GIT binary patch')||/^Binary files .* differ$/.test(line))throw new PatchError('Binary changes are not supported');
  let m:RegExpExecArray|null;
  if((m=/^new file mode (\d{6})$/.exec(line))){f.from=null;f.mode=m[1]!;continue}
  if(/^deleted file mode \d{6}$/.test(line)){f.to=null;continue}
  if((m=/^new mode (\d{6})$/.exec(line))){f.mode=m[1]!;continue}
  if(/^old mode \d{6}$/.test(line)||/^(similarity|dissimilarity) index /.test(line)||/^index [0-9a-f]+\.\.[0-9a-f]+/.test(line))continue;
  if((m=/^rename from (.+)$/.exec(line))){f.from=unquote(m[1]!);f.rename=true;continue}
  if((m=/^rename to (.+)$/.exec(line))){f.to=unquote(m[1]!);f.rename=true;continue}
  if(/^copy (from|to) /.test(line))throw new PatchError('Copies are not supported');
  if(line.startsWith('--- ')){f.from=strip(line.slice(4).replace(/\t.*$/,''),'a/');continue}
  if(line.startsWith('+++ ')){f.to=strip(line.slice(4).replace(/\t.*$/,''),'b/');continue}
  if((m=/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line))){
   hunk={oldStart:Number(m[1]),lines:[]};f.hunks.push(hunk);
   remainingOld=m[2]===undefined?1:Number(m[2]);remainingNew=m[4]===undefined?1:Number(m[4]);
   continue;
  }
  throw new PatchError(`Unexpected line in patch: ${line.slice(0,80)}`);
 }
 if(remainingOld>0||remainingNew>0)throw new PatchError('Truncated hunk');
 return files;
}
function markNoNewline(f:FilePatch,h:Hunk){
 const last=h.lines.at(-1);
 if(last?.[0]==='-')f.noNewline.old=true;
 else if(last?.[0]==='+')f.noNewline.new=true;
 else {f.noNewline.old=true;f.noNewline.new=true}
}

function applyHunks(original:string,f:FilePatch):string{
 const hadNewline=original.endsWith('\n');
 const src=original===''?[]:(hadNewline?original.slice(0,-1):original).split('\n');
 const out:string[]=[];let pos=0;
 for(const h of f.hunks){
  const start=h.oldStart===0?0:h.oldStart-1;
  if(start<pos)throw new PatchError('Overlapping hunks');
  // A loop, not push(...slice): spreading a large file's lines overflows the stack.
  for(;pos<start;pos++)out.push(src[pos]!);
  for(const l of h.lines){
   const body=l.slice(1);
   if(l[0]==='+'){out.push(body);continue}
   if(src[pos]!==body)throw new PatchError(`Hunk does not apply at line ${pos+1}`);
   if(l[0]===' ')out.push(body);
   pos++;
  }
 }
 for(;pos<src.length;pos++)out.push(src[pos]!);
 if(!out.length)return '';
 const newline=f.noNewline.new?false:f.hunks.length?true:hadNewline;
 return out.join('\n')+(newline?'\n':'');
}

// The changed files with their new content; `read` gives the current content and mode of a path, or null.
export async function applyPatch(patch:string,read:(path:string)=>Promise<{content:string,mode:string}|null>):Promise<FileChange[]>{
 const changes:FileChange[]=[];
 for(const f of parsePatch(patch)){
  if(f.from===null&&f.to===null)throw new PatchError('Empty file header');
  const old=f.from===null?null:await read(f.from);
  if(f.from!==null&&!old)throw new PatchError(`${f.from} is not in the commit`);
  if(f.to===null){changes.push({path:f.from!,from:f.from,mode:null,content:null});continue}
  const content=applyHunks(old?.content??'',f);
  changes.push({path:f.to,from:f.from,mode:f.mode??old?.mode??'100644',content});
  if(f.rename&&f.from&&f.from!==f.to)changes.push({path:f.from,from:f.from,mode:null,content:null});
 }
 return changes;
}

// Whether a branch already has everything a patch does, wherever its lines have moved: each hunk's new
// side (its context and added lines) is in the file in one piece and, for a hunk that removes lines,
// its old side is not; deleted and renamed-away files are gone. `read` gives the branch's content of a
// path, or null. Used before publishing, so work that landed another way is not proposed again.
export async function patchContained(patch:string,read:(path:string)=>Promise<{content:string}|null>):Promise<boolean>{
 const files=parsePatch(patch);
 if(!files.length)return false;
 const has=(lines:string[],block:string[])=>{
  if(!block.length)return true;
  for(let i=0;i+block.length<=lines.length;i++){
   let j=0;
   while(j<block.length&&lines[i+j]===block[j])j++;
   if(j===block.length)return true;
  }
  return false;
 };
 for(const f of files){
  if(f.to===null){if(f.from!==null&&await read(f.from))return false;continue}
  if(f.rename&&f.from&&f.from!==f.to&&await read(f.from))return false;
  const now=await read(f.to);
  if(!now)return false;
  const lines=now.content.replace(/\n$/,'').split('\n');
  for(const h of f.hunks){
   const after=h.lines.filter(l=>l[0]!=='-').map(l=>l.slice(1)),before=h.lines.filter(l=>l[0]!=='+').map(l=>l.slice(1));
   if(!has(lines,after))return false;
   if(h.lines.some(l=>l[0]==='-')&&has(lines,before))return false;
  }
 }
 return true;
}
