// Raw terminal input as keys. A chunk may hold several keys (fast typing, a paste); arrows come as
// CSI (ESC [ A) or SS3 (ESC O A, in application cursor mode), with or without modifiers.
export type Key=
 |{name:'up'|'down'|'left'|'right'|'home'|'end'|'pageup'|'pagedown'|'tab'|'backtab'|'enter'|'escape'|'backspace'|'delete'|'space'|'ctrl-c'|'ctrl-u'|'ctrl-l'}
 |{name:'char',ch:string};

const CSI:Record<string,Key['name']>={A:'up',B:'down',C:'right',D:'left',H:'home',F:'end',Z:'backtab'};
const TILDE:Record<string,Key['name']>={'1':'home','7':'home','4':'end','8':'end','3':'delete','5':'pageup','6':'pagedown'};

export function decode(chunk:string):Key[]{
 const out:Key[]=[];
 const s=[...chunk];
 for(let i=0;i<s.length;i++){
  const c=s[i]!;
  if(c==='\x1b'){
   const n=s[i+1];
   if(n===undefined){out.push({name:'escape'});continue}
   if(n==='['||n==='O'){
    // Parameters, then a final byte.
    let j=i+2,params='';
    while(j<s.length&&/[0-9;<>?]/.test(s[j]!)){params+=s[j];j++}
    const f=s[j];
    if(f===undefined){out.push({name:'escape'});i=s.length;continue}
    i=j;
    if(f==='~'){const k=TILDE[params.split(';')[0]!];if(k)out.push({name:k} as Key);continue}
    const k=CSI[f];if(k)out.push({name:k} as Key);
    // Anything else (mouse, focus, unknown) is dropped.
    if(f==='M'&&n==='['&&!params)i=Math.min(s.length-1,i+3); // X10 mouse: three bytes follow
    continue;
   }
   if(n==='\x1b'){out.push({name:'escape'});continue}
   // Alt+key: the key alone.
   continue;
  }
  if(c==='\r'||c==='\n'){if(c==='\n'&&s[i-1]==='\r')continue;out.push({name:'enter'});continue}
  if(c==='\t'){out.push({name:'tab'});continue}
  if(c==='\x7f'||c==='\b'){out.push({name:'backspace'});continue}
  if(c==='\x03'){out.push({name:'ctrl-c'});continue}
  if(c==='\x15'){out.push({name:'ctrl-u'});continue}
  if(c==='\x0c'){out.push({name:'ctrl-l'});continue}
  if(c===' '){out.push({name:'space'});continue}
  if(c<' '||c==='\x7f'||(c>='\x80'&&c<='\x9f'))continue;
  out.push({name:'char',ch:c});
 }
 return out;
}
/** The key's letter, lower case, or '' when it is not a character. */
export const letter=(k:Key)=>k.name==='char'?k.ch.toLowerCase():'';
