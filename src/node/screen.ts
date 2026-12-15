// What every screen of the TUI is drawn with: styled segments, safe text, display width, fitting a
// line to an exact width, and turning segments into SGR-coloured text. No I/O.
import {styles,type ColorLevel,type Styles} from './theme';
import {markCells,bigText} from './logo';

export type Seg=readonly [style:string,text:string];

const MAX_TEXT=4096;
const SPACE=/[\t\n\v\f\r\u0085\u2028\u2029]/u;
const UNSAFE=/[\p{Cc}\p{Cf}\p{Cs}]/u; // C0/C1 controls (incl. ESC, CSI), bidi/format chars, lone surrogates
const ZERO=/[\p{Mn}\p{Me}\u200b\u200d\ufe0e]/u;
const EMOJI=/\p{Emoji_Presentation}/u;
const WIDE:readonly [number,number][]=[
 [0x1100,0x115f],[0x2329,0x232a],[0x2e80,0x303e],[0x3041,0x33ff],[0x3400,0x4dbf],
 [0x4e00,0x9fff],[0xa000,0xa4cf],[0xa960,0xa97f],[0xac00,0xd7a3],[0xf900,0xfaff],
 [0xfe10,0xfe19],[0xfe30,0xfe6f],[0xff00,0xff60],[0xffe0,0xffe6],[0x16fe0,0x16fe4],
 [0x17000,0x18cff],[0x1b000,0x1b2ff],[0x1f200,0x1f2ff],[0x1f300,0x1f64f],
 [0x1f900,0x1f9ff],[0x20000,0x2fffd],[0x30000,0x3fffd],
];

/** Turns any value into single-line printable text. Unsafe characters become a visible "?". */
export function clean(value:unknown):string{
 const s=typeof value==='string'?value
  :typeof value==='number'||typeof value==='bigint'||typeof value==='boolean'?String(value):'';
 let out='',n=0;
 for(const ch of s){
  if(++n>MAX_TEXT)break;
  if(SPACE.test(ch))out+=' ';
  else if(ch!=='\u200d'&&UNSAFE.test(ch))out+='?';
  else out+=ch;
 }
 return out.replace(/ {2,}/g,' ').trim();
}

// Errs on the wide side: an over-estimate leaves a gap, an under-estimate would overflow.
export function charWidth(ch:string):number{
 const cp=ch.codePointAt(0)!;
 if(cp===0xfe0f)return 1;
 if(ZERO.test(ch))return 0;
 if(EMOJI.test(ch))return 2;
 for(const [a,b] of WIDE)if(cp>=a&&cp<=b)return 2;
 return 1;
}
export function displayWidth(text:string):number{let w=0;for(const ch of text)w+=charWidth(ch);return w}
export const segWidth=(segs:readonly Seg[])=>segs.reduce((a,[,t])=>a+displayWidth(t),0);

/** Pads or truncates (with an ellipsis) to exactly `w` columns. */
export function fit(segs:readonly Seg[],w:number,align:'left'|'right'|'center'='left'):Seg[]{
 if(w<=0)return [];
 const total=segWidth(segs);
 if(total<=w){
  const gap=w-total;
  if(align==='right')return [['',' '.repeat(gap)],...segs];
  if(align==='center'){const l=Math.floor(gap/2);return [['',' '.repeat(l)],...segs,['',' '.repeat(gap-l)]]}
  return [...segs,['',' '.repeat(gap)]];
 }
 const out:Seg[]=[];let used=0;
 outer:for(const [style,text] of segs){
  let acc='';
  for(const ch of text){
   const cw=charWidth(ch);
   if(used+cw>w-1){out.push([style,acc+'…']);used+=1;break outer}
   acc+=ch;used+=cw;
  }
  if(acc)out.push([style,acc]);
 }
 if(used<w)out.push(['',' '.repeat(w-used)]);
 return out;
}

/** Segments as SGR text: every segment resets, then sets its style (over `bg`, a background for the whole line). */
export function emit(segs:readonly Seg[],bg=''):string{
 let s='';
 for(const [style,text] of segs){
  if(!text)continue;
  const codes=[bg,style].filter(Boolean).join(';');
  s+=`\x1b[0${codes?';'+codes:''}m${text}`;
 }
 return s+'\x1b[0m';
}

/** Splits text into lines of at most `w` columns at spaces; a longer word is cut by fit(). */
export function wrap(text:string,w:number):string[]{
 const out:string[]=[];let line='';
 for(const word of text.split(' ')){
  if(line&&displayWidth(line+' '+word)>w){out.push(line);line=word}
  else line=line?line+' '+word:word;
 }
 if(line)out.push(line);
 return out;
}

/** The mark, `rows` tall, as segment lines: white upper slab, amber lower slab. */
export function markLines(rows:number,S:Styles):Seg[][]{
 const bgOf=(st:string)=>st.replace(/(^|;)38;/g,'$148;');
 return markCells(rows).map(row=>row.map(c=>{
  if(c.ch===' ')return ['',' '] as Seg;
  const f=c.fg===2?S.logoLow:S.logoTop;
  if(c.bg===0)return [f,c.ch] as Seg;
  // Upper pixel white over a lower amber one: the background carries the amber.
  const b=bgOf(c.bg===2?S.logoLow:S.logoTop);
  return [[f,b].filter(Boolean).join(';'),b?c.ch:'█'] as Seg;
 }));
}
/** A word in the block font (three rows), or null when it does not fit `w` or has no glyph. */
export function bigLines(text:string,w:number,style:string):Seg[][]|null{
 const b=bigText(text);
 if(!b||displayWidth(b[0]!)>w)return null;
 return b.map(l=>[[style,l]] as Seg[]);
}
export {styles,type ColorLevel,type Styles};
