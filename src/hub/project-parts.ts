import {createHash} from 'node:crypto';
import {publicReviewSource} from './project-source';
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
type Selection=Parameters<typeof publicReviewSource>[0];
// Controller only: no IDs in the ordinary single-review namespace and no launch.
export async function planReview(selection:Selection,request?:Parameters<typeof publicReviewSource>[1]){
 const {repo,number,base,head,round,role}=selection;
 const {source,patchHash,segments:files}=await publicReviewSource({repo,number,base,head,round,role},request);
 if(Buffer.byteLength(source)<=65536)throw Error("Use single review");
 if(!source.isWellFormed()||source.includes("\0"))throw Error("Invalid project source");
 const blocks:string[]=[];
 for(const file of files){
  if(Buffer.byteLength(file)>64000)throw Error('Single file exceeds review budget');
  const i=blocks.length-1;
  if(i<0||Buffer.byteLength(blocks[i]+file)>64000)blocks.push(file);
  else blocks[i]+=file;
 }
 if(blocks.length<2||blocks.length>64||blocks.join('')!==source)throw Error('Expected 2-64 complete parts');
 const manifest=hash(JSON.stringify(['kinetic.parts.v1',repo,number,base,head,round,role,patchHash,blocks.map(hash)]));
 let offset=0;
 const parts=blocks.map((text,index)=>{
  const start=offset;offset+=Buffer.byteLength(text);
  return Object.freeze({index,start,end:offset,digest:hash(JSON.stringify([manifest,index,hash(text)])),text});
 });
 return Object.freeze({manifest,patchHash,files:files.length,parts:Object.freeze(parts)});
}
// Check coverage against a freshly reconstructed plan, not an operator-supplied count.
export async function revalidate(selection:Selection,manifest:string,parts:readonly {index:number,digest:string,text:string}[],request?:Parameters<typeof publicReviewSource>[1]){
 const fresh=await planReview(selection,request);
 if(fresh.manifest!==manifest||parts.length!==fresh.parts.length||!fresh.parts.every((p,i)=>p.index===parts[i]?.index&&p.digest===parts[i].digest&&p.text===parts[i].text))throw Error('Changed or incomplete review plan');
 return fresh;
}
