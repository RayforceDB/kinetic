import {projectTask} from './project-packet';
import {createHash} from 'node:crypto';

type Selection={repo:string,number:number,base:string,head:string,role:'review'|'code'|'test',round:number};
// Anonymous GitHub reads only. Never fall back to a local checkout or a private token.
async function read(path:string,accept:string,maxBytes:number){
 const r=await fetch('https://api.github.com/repos/'+path,{headers:{Accept:accept,'User-Agent':'kinetic-project'},redirect:'error',signal:AbortSignal.timeout(20000)});
 if(!r.ok||!r.body)throw Error(`GitHub response ${r.status}`);
 const chunks:Buffer[]=[];let size=0;
 for await(const part of r.body){size+=part.length;if(size>maxBytes)throw Error('Oversize GitHub response');chunks.push(Buffer.from(part))}
 return new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks));
}
export async function publicPacket(selection:Selection,request=read){
 const {repo,number,base,head,role,round}=selection;
 const fixed={repo,number,base,head,role,round};
 projectTask({...fixed,source:'validation'});
 const path=`${repo}/pulls/${number}`;
 async function confirm(){
  const pr=JSON.parse(await request(path,'application/vnd.github+json',1024*1024));
  if(pr.number!==number||pr.state!=='open'||pr.draft!==false||pr.base?.repo?.full_name!==repo||pr.base.repo.private!==false||pr.head?.repo?.private!==false||pr.base.sha!==base||pr.head.sha!==head||!Number.isSafeInteger(pr.changed_files)||pr.changed_files<1)throw Error('Public PR identity or state changed');
  return pr.changed_files;
 }
 const files=await confirm();
 const source=await request(`${repo}/compare/${base}...${head}`,'application/vnd.github.diff',65536);
 if(!source.startsWith('diff --git ')||!source.endsWith('\n')||source.match(/^diff --git /gm)?.length!==files||/^(Binary files |GIT binary patch)/m.test(source))throw Error('Incomplete or unsupported patch');
 if(await confirm()!==files)throw Error('Changed PR');
 const task=projectTask({...fixed,source});
 return {task,patchHash:createHash('sha256').update(source).digest('hex')};
}
