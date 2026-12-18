import {randomBytes} from 'node:crypto';
import type {Rdb} from './rdb';

// Pictures in messages (HUB.md, Rooms): a signed-in person pastes or drops one on the board, which sends it
// here (POST /files, with the session's CSRF token) and writes its address into the message as
// ![image](ORIGIN/f/NAME). The file is kept as it came (never recompressed or resized), as one of the
// database's files (Rdb.putFile: synced before the message can name it, and in every backup), under a
// random name: who has the address sees it, as with a picture on GitHub, and nobody can guess one.
// PNG, JPEG, GIF and WebP only, known by their first bytes, never by what the browser says: no SVG, no HTML.

export const fileLimit=10*1024*1024;
const TYPES:{ext:string,mime:string,is:(b:Uint8Array)=>boolean}[]=[
 {ext:'png',mime:'image/png',is:b=>b.length>24&&b[0]===0x89&&b[1]===0x50&&b[2]===0x4e&&b[3]===0x47&&b[4]===0x0d&&b[5]===0x0a&&b[6]===0x1a&&b[7]===0x0a},
 {ext:'jpg',mime:'image/jpeg',is:b=>b.length>4&&b[0]===0xff&&b[1]===0xd8&&b[2]===0xff},
 {ext:'gif',mime:'image/gif',is:b=>b.length>10&&b[0]===0x47&&b[1]===0x49&&b[2]===0x46&&b[3]===0x38},
 {ext:'webp',mime:'image/webp',is:b=>b.length>30&&b[0]===0x52&&b[1]===0x49&&b[2]===0x46&&b[3]===0x46&&b[8]===0x57&&b[9]===0x45&&b[10]===0x42&&b[11]===0x50},
];

/** A picture's size from its header, so the board lays it out before it loads; null when it cannot tell. */
export function pictureSize(b:Uint8Array,ext:string):{width:number,height:number}|null{
 const dv=new DataView(b.buffer,b.byteOffset,b.byteLength);
 try{
  if(ext==='png')return {width:dv.getUint32(16),height:dv.getUint32(20)};
  if(ext==='gif')return {width:dv.getUint16(6,true),height:dv.getUint16(8,true)};
  if(ext==='webp'){
   const kind=String.fromCharCode(b[12]!,b[13]!,b[14]!,b[15]!);
   if(kind==='VP8X')return {width:1+(b[24]!|b[25]!<<8|b[26]!<<16),height:1+(b[27]!|b[28]!<<8|b[29]!<<16)};
   if(kind==='VP8 ')return {width:dv.getUint16(26,true)&0x3fff,height:dv.getUint16(28,true)&0x3fff};
   if(kind==='VP8L'){const v=dv.getUint32(21,true);return {width:(v&0x3fff)+1,height:((v>>14)&0x3fff)+1}}
   return null;
  }
  if(ext==='jpg'){
   // The first start-of-frame marker holds the size.
   for(let i=2;i+9<b.length;){
    if(b[i]!==0xff){i++;continue}
    const m=b[i+1]!;
    if(m>=0xc0&&m<=0xcf&&m!==0xc4&&m!==0xc8&&m!==0xcc)return {width:dv.getUint16(i+7),height:dv.getUint16(i+5)};
    if(m===0xd8||m===0x01||(m>=0xd0&&m<=0xd7)){i+=2;continue}
    i+=2+dv.getUint16(i+2);
   }
  }
 }catch{}
 return null;
}

export type Attachment={name:string,mime:string,bytes:number,width:number|null,height:number|null,url:string};

export function attachments(db:Rdb,origin:string,now:()=>number=Date.now){
 return {
  /** Keeps a picture a person sent; refuses what is not a PNG, JPEG, GIF or WebP, or larger than fileLimit. */
  put(bytes:Uint8Array,who:{account:number,login:string}):Attachment{
   if(!bytes.length)throw new AttachmentError('empty');
   if(bytes.length>fileLimit)throw new AttachmentError(`at most ${fileLimit/1024/1024} MB`);
   const type=TYPES.find(t=>t.is(bytes));
   if(!type)throw new AttachmentError('a PNG, JPEG, GIF or WebP picture');
   const name=`${randomBytes(16).toString('base64url')}.${type.ext}`;
   const size=pictureSize(bytes,type.ext);
   const ok=size&&size.width>0&&size.height>0&&size.width<=65535&&size.height<=65535?size:null;
   db.putFile(name,bytes);
   db.insert('attachment',{name,mime:type.mime,bytes:bytes.length,width:ok?.width??null,height:ok?.height??null,account:who.account,login:who.login,at:now()});
   return {name,mime:type.mime,bytes:bytes.length,width:ok?.width??null,height:ok?.height??null,url:`${origin}/f/${name}`};
  },
  /** A kept picture to serve: its type and where it is. */
  get(name:string):{mime:string,file:{path:string}|{bytes:Uint8Array}}|null{
   const a=db.get<{mime:string}>('attachment',{name},{cols:['mime']});
   const file=a?db.file(name):null;
   return a&&file?{mime:a.mime,file}:null;
  },
 };
}
export class AttachmentError extends Error{}
