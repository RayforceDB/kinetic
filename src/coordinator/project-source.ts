import {projectTask} from '../shared/project-packet';
import {createHash} from 'node:crypto';

type Selection={repo:string,number:number,base:string,head:string,role:'review'|'code'|'test',round:number};
type PatchStats={files:number,additions:number,deletions:number};

const fileHeader=/^diff --git "?a\/.+ "?b\/.+$/;
const fileMetadata=/^(?:index [0-9a-f]+\.\.[0-9a-f]+(?: [0-7]{6})?|(?:old mode|new mode|new file mode|deleted file mode) [0-7]{6}|(?:similarity|dissimilarity) index \d{1,3}%|(?:rename|copy) (?:from|to) .+)$/;
const hunkHeader=/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/;

function completePatch(source:string,expected:PatchStats,segments:string[]){
 if(!source.endsWith('\n'))return false;
 const lines=source.slice(0,-1).split('\n');
 let line=0,files=0,additions=0,deletions=0;
 while(line<lines.length){
  const start=line;
  if(!fileHeader.test(lines[line++]))return false;
  files++;
  while(fileMetadata.test(lines[line]))line++;
  if(!/^--- (?:"?a\/.+|\/dev\/null)$/.test(lines[line++])||
     !/^\+\+\+ (?:"?b\/.+|\/dev\/null)$/.test(lines[line++]))return false;

  // Every file needs a supported text hunk. The PR totals catch missing whole hunks.
  do{
   const header=hunkHeader.exec(lines[line++]);
   if(!header)return false;
   const oldStart=Number(header[1]),newStart=Number(header[3]);
   const oldCount=Number(header[2]??1),newCount=Number(header[4]??1);
   if(![oldStart,newStart,oldCount,newCount].every(Number.isSafeInteger)||
      (oldStart===0&&oldCount!==0)||(newStart===0&&newCount!==0))return false;

   let oldLines=0,newLines=0,changed=false;
   while(line<lines.length){
    const prefix=lines[line][0];
    if(prefix===' '){oldLines++;newLines++}
    else if(prefix==='-'){oldLines++;deletions++;changed=true}
    else if(prefix==='+'){newLines++;additions++;changed=true}
    else break;
    if(oldLines>oldCount||newLines>newCount)return false;
    line++;
    if(lines[line]==='\\ No newline at end of file')line++;
   }
   if(oldLines!==oldCount||newLines!==newCount||!changed)return false;
  }while(lines[line]?.startsWith('@@ '));
  segments.push(lines.slice(start,line).join("\n")+"\n");
 }
 return files===expected.files&&additions===expected.additions&&deletions===expected.deletions;
}

// Anonymous GitHub reads only. Never fall back to a local checkout or a private token.
async function read(path:string,accept:string,maxBytes:number){
 const r=await fetch('https://api.github.com/repos/'+path,{headers:{Accept:accept,'User-Agent':'kinetic-project'},redirect:'error',signal:AbortSignal.timeout(20000)});
 if(!r.ok||!r.body)throw Error(`GitHub response ${r.status}`);
 const chunks:Buffer[]=[];let size=0;
 for await(const part of r.body){size+=part.length;if(size>maxBytes)throw Error('Oversize GitHub response');chunks.push(Buffer.from(part))}
 return new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks));
}
export async function publicReviewSource(selection:Selection,request=read){
 if(selection.role!=="review")throw Error("Expected review");
 return fetchPatch(selection,request,2*1024*1024);
}
export async function publicPacket(selection:Selection,request=read){
 const fixed={...selection};
 const {source,patchHash}=await fetchPatch(fixed,request,65536);
 const {repo,number,base,head,role,round}=fixed;
 return {task:projectTask({repo,number,base,head,role,round,source}),patchHash};
}
async function fetchPatch(selection:Selection,request:typeof read,maxBytes:number){
 const {repo,number,base,head,role,round}=selection;
 const fixed={repo,number,base,head,role,round};
 projectTask({...fixed,source:'validation'});
 const path=`${repo}/pulls/${number}`;
 async function confirm():Promise<PatchStats>{
  const pr=JSON.parse(await request(path,'application/vnd.github+json',1024*1024));
  if(pr.number!==number||pr.state!=='open'||pr.draft!==false||pr.base?.repo?.full_name!==repo||pr.base.repo.private!==false||pr.head?.repo?.private!==false||pr.base.sha!==base||pr.head.sha!==head)throw Error('Public PR identity or state changed');
  const {changed_files:files,additions,deletions}=pr;
  if(!Number.isSafeInteger(files)||files<1||![additions,deletions].every(count=>Number.isSafeInteger(count)&&count>=0))throw Error('Invalid PR patch counts');
  return {files,additions,deletions};
 }
 const stats=await confirm();
 const source=await request(`${repo}/compare/${base}...${head}`,'application/vnd.github.diff',maxBytes);
 const segments:string[]=[];
 if(!completePatch(source,stats,segments))throw Error('Incomplete or unsupported patch');
 if(maxBytes>65536)await verifyFiles(path,segments,request);
 const confirmed=await confirm();
 if(confirmed.files!==stats.files||confirmed.additions!==stats.additions||confirmed.deletions!==stats.deletions)throw Error('Changed PR');
 if(Buffer.byteLength(source)>maxBytes)throw Error("Oversize patch");
 return {source,segments,patchHash:createHash('sha256').update(source).digest('hex')};
}

// Compare each LF-delimited section with GitHub's independent PR file inventory.
// Reject quoted paths and unsupported statuses rather than guessing their identity.
async function verifyFiles(path:string,segments:string[],request:typeof read){
 if(segments.length>3000)throw Error('Unsupported file count');
 const expected=new Map<string,any>();
 for(let i=0;i<segments.length;i+=100){
  const page=JSON.parse(await request(`${path}/files?per_page=100&page=${1+i/100}`,'application/vnd.github+json',8*1024*1024));
  if(!Array.isArray(page)||page.length!==Math.min(100,segments.length-i))throw Error('Incomplete file inventory');
  for(const f of page){
   if(!['modified','added','removed','renamed'].includes(f.status))throw Error('Unsupported file status');
   const old=f.status==='renamed'?f.previous_filename:f.filename;
   if(![old,f.filename].every(p=>typeof p==='string'&&p.length&&!/[\x00-\x1f"\\]/.test(p)))throw Error('Unsupported path');
   const key=`diff --git a/${old} b/${f.filename}`;
   if(expected.has(key))throw Error('Duplicate file');
   expected.set(key,{old:f.status==='added'?'/dev/null':'a/'+old,next:f.status==='removed'?'/dev/null':'b/'+f.filename,a:f.additions,d:f.deletions});
  }
 }
 for(const segment of segments){
  const lines=segment.split('\n'),f=expected.get(lines[0]);
  let i=1;while(fileMetadata.test(lines[i]))i++;
  if(!f||lines[i++]!=='--- '+f.old||lines[i++]!=='+++ '+f.next)throw Error('File identity changed');
  let a=0,d=0;
  for(;i<lines.length;i++){if(lines[i][0]==='+')a++;if(lines[i][0]==='-')d++}
  if(f.a!==a||f.d!==d)throw Error('File totals changed');
  expected.delete(lines[0]);
 }
}
