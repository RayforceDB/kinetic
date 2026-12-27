import {createHash} from 'node:crypto';
import {inflateSync} from 'node:zlib';

// Applies a `git diff --binary` to files the caller reads, so the hub can
// turn an agent's final patch into a commit through the GitHub API. Hunks must
// apply exactly where they say: the patch was made against the same commit.
// Binary content is supported only as a new regular file given as a `literal`
// (no deltas, no changed or deleted binaries), bounded in size, whose bytes
// must hash to the full blob id on its `index` line; anything else is refused
// with a PatchError before the caller writes anything.

// content null: deleted. encoding 'base64': content is the file's exact bytes in base64 (a binary literal);
// otherwise content is the text itself.
export type FileChange={path:string,from:string|null,mode:string|null,content:string|null,encoding?:'base64'};
export class PatchError extends Error{}
// A file that was read and is not UTF-8: no text to patch or to merge. bytes: what it is.
export class NotText extends PatchError{constructor(path:string,readonly bytes:Buffer){super(`${path} is not text`)}}
// Bounds on binary literals: each new file, and all of a patch's together (decoded bytes).
export const maxBinaryBytes=1024*1024,maxBinaryTotal=4*1024*1024;

type Hunk={oldStart:number,lines:string[]};
type FilePatch={from:string|null,to:string|null,mode:string|null,hunks:Hunk[],rename:boolean,noNewline:{old:boolean,new:boolean},
 index:{old:string,new:string}|null,binary:Buffer|null,created:boolean};

// Git's base85 alphabet (base85.c) and a blob's id: sha1 of "blob <size>\0<bytes>".
const b85=new Map([...'0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+-;<=>?@^_`{|}~'].map((c,i)=>[c,i]));
export const blobId=(data:Uint8Array)=>createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex');
// One `literal N` block's data lines (to the blank line that ends it): each line is a length letter
// (A-Z 1-26, a-z 27-52) and that many bytes in base85; the bytes are zlib data of exactly N bytes.
function literal(size:number,data:string[]):Buffer{
 const parts:Buffer[]=[];
 for(const line of data){
  const c=line.charCodeAt(0),n=c>=65&&c<=90?c-64:c>=97&&c<=122?c-70:0;
  const body=line.slice(1);
  if(!n||body.length!==Math.ceil(n/4)*5)throw new PatchError('Corrupt binary patch');
  const out=Buffer.alloc(body.length/5*4);
  for(let g=0;g<body.length;g+=5){
   let v=0;
   for(let k=0;k<5;k++){const d=b85.get(body[g+k]!);if(d===undefined)throw new PatchError('Corrupt binary patch');v=v*85+d}
   if(v>0xffffffff)throw new PatchError('Corrupt binary patch');
   out.writeUInt32BE(v,g/5*4);
  }
  parts.push(out.subarray(0,n));
 }
 let bytes:Buffer;
 // The declared size bounds what is inflated: a stream that inflates to more is refused, not buffered.
 try{bytes=inflateSync(Buffer.concat(parts),{maxOutputLength:Math.max(1,size)})}catch{throw new PatchError('Corrupt binary patch')}
 if(bytes.length!==size)throw new PatchError('Corrupt binary patch: wrong size');
 return bytes;
}

// A path as git quotes it (C escapes, and each byte of a UTF-8 character as \ooo): its bytes decoded as UTF-8, so "caf\303\251"
// is café, as merge3.ts (quote) writes it and as a tree names it. Bytes that are not UTF-8 are refused, never read one by one.
const escapes:Record<string,number>={a:7,b:8,t:9,n:10,v:11,f:12,r:13,'"':34,'\\':92};
const utf8=new TextDecoder('utf-8',{fatal:true});
const unquote=(p:string)=>{
 if(!p.startsWith('"'))return p;
 if(p.length<2||!p.endsWith('"'))throw new PatchError('Unsupported path quoting');
 const bytes:number[]=[],body=p.slice(1,-1);
 for(let i=0;i<body.length;i++){
  const c=body[i]!;
  if(c==='"')throw new PatchError('Unsupported path quoting');
  if(c!=='\\'){bytes.push(...Buffer.from(c,'utf8'));continue}
  const e=body[++i],o=/^[0-3][0-7]{2}/.exec(body.slice(i,i+3));
  if(o){bytes.push(parseInt(o[0],8));i+=2}
  else if(e!==undefined&&e in escapes)bytes.push(escapes[e]!);
  else throw new PatchError('Unsupported path quoting');
 }
 try{return utf8.decode(Uint8Array.from(bytes))}catch{throw new PatchError('Unsupported path quoting: a path that is not UTF-8')}
};
// The two paths of a diff --git line: each as written or quoted, or, as git leaves a name with spaces unquoted ("a/my file b/my
// file"), the halves where both name the same path. A rename's halves differ; its rename lines name them. Null: not known here.
function headerPaths(line:string):[string|null,string|null]|null{
 const m=/^diff --git (\S+|"[^"]+") (\S+|"[^"]+")$/.exec(line);
 if(m)return [strip(m[1]!,'a/'),strip(m[2]!,'b/')];
 const rest=line.slice(11),half=(rest.length-1)/2,a=rest.slice(0,half),b=rest.slice(half+1);
 if(Number.isInteger(half)&&rest[half]===' '&&a.startsWith('a/')&&b.startsWith('b/')&&a.slice(2)===b.slice(2))return [a.slice(2),a.slice(2)];
 return null;
}
const strip=(p:string,prefix:'a/'|'b/')=>{const u=unquote(p.trim());if(u==='/dev/null')return null;if(!u.startsWith(prefix))throw new PatchError(`Unexpected path ${u}`);return u.slice(2)};

export function parsePatch(text:string):FilePatch[]{
 const lines=text.split('\n');
 if(lines.at(-1)==='')lines.pop();
 // A text that does not end with a newline ends in a record cut short, or in a last line that lost
 // only its newline. A hunk's added, removed or context line there is refused, not completed with a
 // newline; a no-newline marker or a binary literal's last line keeps reading. A cut that falls
 // exactly between records is caught only by the hunk counts, not here.
 const unterminated=text.length>0&&!text.endsWith('\n')?lines.length-1:-1;
 const files:FilePatch[]=[];
 let header='';
 let f:FilePatch|null=null,hunk:Hunk|null=null,remainingOld=0,remainingNew=0;
 for(let i=0;i<lines.length;i++){
  const line=lines[i]!;
  if(hunk&&(remainingOld>0||remainingNew>0)){
   const c=line[0];
   if(i===unterminated&&(c===' '||c==='-'||c==='+'))throw new PatchError('Truncated hunk: its last line has no newline');
   if(c===' '||line===''){hunk.lines.push(' '+line.slice(1));remainingOld--;remainingNew--;continue}
   if(c==='-'){hunk.lines.push(line);remainingOld--;continue}
   if(c==='+'){hunk.lines.push(line);remainingNew--;continue}
   if(c==='\\'){markNoNewline(f!,hunk);continue}
   throw new PatchError('Truncated hunk');
  }
  if(line.startsWith('\\')&&hunk){markNoNewline(f!,hunk);continue}
  if(line.startsWith('diff --git ')){
   header=line;
   f={from:null,to:null,mode:null,hunks:[],rename:false,noNewline:{old:false,new:false},index:null,binary:null,created:false};hunk=null;files.push(f);
   const named=headerPaths(line);
   if(named)[f.from,f.to]=named;
   continue;
  }
  if(!f)throw new PatchError('Not a git diff');
  if(line==='GIT binary patch'){
   // Only a new regular file, given in full: its literal, then the reverse (empty) literal.
   if(!f.created||(f.mode!=='100644'&&f.mode!=='100755'))throw new PatchError('Binary changes other than new regular files are not supported');
   if(f.binary||f.hunks.length)throw new PatchError('Corrupt binary patch');
   if(!f.index||!/^[0-9a-f]{40}$/.test(f.index.new)||!/^0{40}$/.test(f.index.old))throw new PatchError('A binary file needs its full blob id (git diff --binary)');
   const blocks:Buffer[]=[];
   // The new content, then the reverse change: for a new file, an empty literal.
   while(blocks.length<2){
    const head=/^literal (\d+)$/.exec(lines[++i]??'');
    if(!head)throw new PatchError(/^delta \d+$/.test(lines[i]??'')?'Binary deltas are not supported':'Corrupt binary patch');
    const size=Number(head[1]);
    if(size>maxBinaryBytes)throw new PatchError(`Binary file ${f.to} is over ${maxBinaryBytes} bytes`);
    const data:string[]=[];
    while(++i<lines.length&&lines[i]!=='')data.push(lines[i]!);
    if(!data.length)throw new PatchError('Corrupt binary patch');
    blocks.push(literal(size,data));
   }
   if(blocks[1]!.length)throw new PatchError('Corrupt binary patch');
   if(blobId(blocks[0]!)!==f.index.new)throw new PatchError(`Binary file ${f.to} does not match its blob id`);
   f.binary=blocks[0]!;
   continue;
  }
  if(/^Binary files .* differ$/.test(line))throw new PatchError('Binary changes are not supported without git diff --binary');
  // A gitlink names a commit, not a blob. Reject its metadata before application
  // or containment can mistake a non-blob for an absent file. Fall back to the
  // diff header for paths with spaces that Git leaves unquoted.
  if(/^(?:(?:new file|deleted file|old|new) mode|index [0-9a-f]+\.\.[0-9a-f]+) 160000\s*$/.test(line))
   throw new PatchError(`Unsupported gitlink (mode 160000): ${f.to??f.from??header}`);
  let m:RegExpExecArray|null;
  if((m=/^new file mode (\d{6})$/.exec(line))){f.from=null;f.mode=m[1]!;f.created=true;continue}
  if(/^deleted file mode \d{6}$/.test(line)){f.to=null;continue}
  if((m=/^new mode (\d{6})$/.exec(line))){f.mode=m[1]!;continue}
  if((m=/^index ([0-9a-f]+)\.\.([0-9a-f]+)/.exec(line))){f.index={old:m[1]!,new:m[2]!};continue}
  if(/^old mode \d{6}$/.test(line)||/^(similarity|dissimilarity) index /.test(line))continue;
  if((m=/^rename from (.+)$/.exec(line))){f.from=unquote(m[1]!);f.rename=true;continue}
  if((m=/^rename to (.+)$/.exec(line))){f.to=unquote(m[1]!);f.rename=true;continue}
  if(/^copy (from|to) /.test(line))throw new PatchError('Copies are not supported');
  if(line.startsWith('--- ')){f.from=strip(line.slice(4).replace(/\t.*$/,''),'a/');continue}
  if(line.startsWith('+++ ')){f.to=strip(line.slice(4).replace(/\t.*$/,''),'b/');continue}
  if((m=/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line))){
   if(f.binary)throw new PatchError('Corrupt binary patch');
   hunk={oldStart:Number(m[1]),lines:[]};f.hunks.push(hunk);
   remainingOld=m[2]===undefined?1:Number(m[2]);remainingNew=m[4]===undefined?1:Number(m[4]);
   continue;
  }
  throw new PatchError(`Unexpected line in patch: ${line.slice(0,80)}`);
 }
 if(remainingOld>0||remainingNew>0)throw new PatchError('Truncated hunk');
 let total=0;
 for(const f of files)if(f.binary){
  if(f.rename||f.to===null||f.from!==null)throw new PatchError('Binary changes other than new regular files are not supported');
  if((total+=f.binary.length)>maxBinaryTotal)throw new PatchError(`Binary files of the patch are over ${maxBinaryTotal} bytes`);
 }
 return files;
}
// The paths a patch names (old and new), from its headers alone: hunk bodies are counted, not read, and
// binary literals are skipped, never decoded or checked. For classifying a patch (scope.ts, scopeOf),
// so the answer does not depend on whether this hub can apply its binaries, or on their size.
export function patchPaths(text:string):string[]{
 const lines=text.split('\n'),paths=new Set<string>();
 if(lines.at(-1)==='')lines.pop();
 let remainingOld=0,remainingNew=0,binary=false,diff=false;
 const add=(p:string|null)=>{if(p)paths.add(p)};
 for(const line of lines){
  if(remainingOld>0||remainingNew>0){
   const c=line[0];
   if(c===' '||line===''){remainingOld--;remainingNew--;continue}
   if(c==='-'){remainingOld--;continue}
   if(c==='+'){remainingNew--;continue}
   if(c==='\\')continue;
   throw new PatchError('Truncated hunk');
  }
  if(line.startsWith('diff --git ')){
   diff=true;binary=false;
   for(const p of headerPaths(line)??[])add(p);
   continue;
  }
  if(!diff)throw new PatchError('Not a git diff');
  if(binary)continue;
  if(line==='GIT binary patch'){binary=true;continue}
  let m:RegExpExecArray|null;
  if((m=/^rename (from|to) (.+)$/.exec(line))){add(unquote(m[2]!));continue}
  if(line.startsWith('--- '))add(strip(line.slice(4).replace(/\t.*$/,''),'a/'));
  else if(line.startsWith('+++ '))add(strip(line.slice(4).replace(/\t.*$/,''),'b/'));
  else if((m=/^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line))){remainingOld=m[1]===undefined?1:Number(m[1]);remainingNew=m[2]===undefined?1:Number(m[2])}
 }
 if(remainingOld>0||remainingNew>0)throw new PatchError('Truncated hunk');
 return [...paths];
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
 const toEnd=pos===src.length;
 for(;pos<src.length;pos++)out.push(src[pos]!);
 if(!out.length)return '';
 // Only a patch that reaches the file's end says how it ends.
 const newline=f.noNewline.new?false:f.hunks.length&&toEnd?true:hadNewline;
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
  if(f.binary){changes.push({path:f.to,from:null,mode:f.mode!,content:f.binary.toString('base64'),encoding:'base64'});continue}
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
  // A binary file: there with the same bytes (read gives text, so bytes that are not UTF-8 are never there).
  if(f.binary){if(!Buffer.from(now.content,'utf8').equals(f.binary))return false;continue}
  const lines=now.content.replace(/\n$/,'').split('\n');
  for(const h of f.hunks){
   const after=h.lines.filter(l=>l[0]!=='-').map(l=>l.slice(1)),before=h.lines.filter(l=>l[0]!=='+').map(l=>l.slice(1));
   if(!has(lines,after))return false;
   if(h.lines.some(l=>l[0]==='-')&&has(lines,before))return false;
  }
 }
 return true;
}
