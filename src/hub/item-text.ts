import {createHash} from 'node:crypto';
import type {Rdb} from './rdb';
import {clip} from './coordinator';
import {readinessRepos} from './settings';
import type {Emit,Store} from './store';

// The title and text of an item as the hub last learned them (table item_text), whole up to what a task keeps of them: what a
// readiness record is confirmed for, and holds a copy of (readiness.ts). A task's own title and body stay those it opened
// with. Written only with what the item's source says (Observed), never from a task. Nothing here knows GitHub: its webhooks
// and reads become an Observed in item-events.ts (observed), and a project kept elsewhere gives its own TextSource.
//
// Later text replaces earlier text by the source's time of it (at). Two different texts of the same second, or without a
// time to compare, have no order, and which arrived first says nothing: the text is then not settled, and no record of it
// is current, until a later text comes, or a read of the source that nothing overtook says which one is there.
//
// item.text  subject OWNER/REPO#N, data {repo, number, settled}: what the hub knows of it changed; only in a project with the
//            setting readiness on

export type ItemText={title:string,body:string|null};
/** What a source says an item's text is. at: when it was last changed, in ms, as the source has it; null: not said. */
export type Observed=ItemText&{at:number|null};
/** whole: how many bytes the text has at its source, where it was cut; else null. rev: goes up with all the source says, so a
 * read can tell whether something came while it was under way. */
export type Known=Observed&{whole:number|null,settled:boolean,rev:number};
/** Reads an item's text where it is kept, as it is now. Rejects when it cannot. */
export type TextSource=(repo:string,number:number,kind:'pr'|'issue')=>Promise<Observed>;

const maxBody=60*1024;
/** An item's title and text as a task keeps them: at most so many bytes. */
export const fitText=(repo:string,number:number,title:string,body:string|null|undefined):ItemText=>
 ({title:clip(title,1024)||`${repo}#${number}`,body:body==null?null:clip(body,maxBody)||null});
export const sameText=(a:ItemText,b:ItemText)=>a.title===b.title&&(a.body??'')===(b.body??'');

export function knownText(db:Rdb,repo:string,number:number):Known|null{
 const r=db.get<{title:string,body:string|null,at:number|null,whole:number|null,settled:number,rev:number}>('item_text',{repo:repo.toLowerCase(),number},{cols:['title','body','at','whole','settled','rev']});
 return r?{...r,settled:r.settled===1}:null;
}
/** Names exactly this title and text, as a task keeps them: what a caller gives back to say which one it read. */
export const textDigest=(t:ItemText)=>createHash('sha256').update(JSON.stringify([t.title,t.body??''])).digest('hex');
/** How many bytes a text has that a task does not keep whole, null when it does. */
export const cutFrom=(body:string|null)=>{const n=Buffer.byteLength(body??'');return n>maxBody?n:null};
/** What a reader is told of a text that was cut, null for a whole one. */
export const cutNote=(whole:number|null)=>whole===null?null
 :`The text is ${whole} bytes and was cut: only its first ${maxBody} bytes are kept, confirmed and sent to the writer, and an edit past them is not noticed`;
/** What a read gives back with its answer (noteText, read): taken before it starts. */
export const textRev=(db:Rdb,repo:string,number:number)=>knownText(db,repo,number)?.rev??0;

/** Takes in what the source says. read: textRev from before a read of it, whose answer decides between texts that have no
 * order when nothing came since; none for what the source sent by itself (a webhook), which may arrive in any order. Every
 * call raises rev, also one that says nothing new: what a read under way then answers may be older than it (A, then B, then
 * A again in one second). */
export function noteText(emit:Emit,store:Store,repo:string,number:number,o:Observed,read?:number):Known{
 const {db}=store,was=knownText(db,repo,number),at=o.at!==null&&Number.isFinite(o.at)?o.at:null,text=fitText(repo,number,o.title,o.body);
 const said={...text,at:at??was?.at??null,whole:cutFrom(o.body)},rev=(was?.rev??0)+1;
 const order=!was?1:at===null||was.at===null?0:Math.sign(at-was.at);
 const next:Known=!was||order>0||order===0&&(read===was.rev||was.settled&&sameText(was,text))?{...said,settled:true,rev}
  :{...was,settled:was.settled&&order<0,rev};
 db.upsert('item_text',{repo:repo.toLowerCase(),number,title:next.title,body:next.body,at:next.at,whole:next.whole,rev,settled:next.settled?1:0});
 if((!was||!sameText(was,next)||was.settled!==next.settled)&&readinessRepos(db).has(repo.toLowerCase()))emit('item.text',`${repo}#${number}`,{repo,number,settled:next.settled},false);
 return next;
}

/** Reads the source outside any write, then takes in its answer. Overtaken by anything the source sent meanwhile, it reads
 * again, a few times. */
export async function readItemText(store:Store,source:TextSource,repo:string,number:number,kind:'pr'|'issue'):Promise<Known>{
 for(let n=1;;n++){
  const rev=textRev(store.db,repo,number),o=await source(repo,number,kind);
  const {known,overtaken}=store.write(emit=>({overtaken:textRev(store.db,repo,number)!==rev,known:noteText(emit,store,repo,number,o,rev)}));
  if(known.settled&&!overtaken||n===3)return known;
 }
}
