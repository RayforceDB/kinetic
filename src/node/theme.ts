// The terminal's colours, one place for the whole TUI (setup and dashboard). The palette is the
// site's (web/src/site/style.css): the terminal's own black background, white text, grey for what
// is secondary, hairlines, and one accent, amber, for focus, live states, progress and the logo's
// lower slab. Red is kept for errors. Colour depth follows the terminal: 24-bit when it says so
// (COLORTERM=truecolor or 24bit), else the nearest of the 256 xterm colours, else none (NO_COLOR,
// TERM=dumb), where bold, dim and reverse video still mark what matters.
export type ColorLevel='truecolor'|'256'|'none';

export const PALETTE={
 ink:'#ffffff', // primary text, the logo's upper slab
 ink2:'#a3a3a3', // secondary text
 mute:'#8a8a8a', // labels
 faint:'#5e5e5e', // column heads, hints that recede
 line:'#2a2a2a', // hairlines
 sel:'#1c1c1c', // the focused row
 panel:'#0b0b0b',
 accent:'#f5a524', // amber
 accentHi:'#ffc766', // the logo's lower slab, top of its gradient
 inkLo:'#d9d9d9', // the logo's upper slab, bottom of its gradient
 bad:'#f87171',
} as const;
// Each agent's own colour, as the site shows its logo (web/src/site/brands.ts).
export const AGENT_COLOR:Record<string,string>={claude:'#d97757',codex:'#ffffff',gemini:'#8e75b2',opencode:'#ffffff'};

/** The colour depth to use for this environment. */
export function colorLevel(env:Record<string,string|undefined>=process.env):ColorLevel{
 if(env.NO_COLOR!==undefined&&env.NO_COLOR!=='')return 'none';
 const term=(env.TERM??'').toLowerCase();
 if(term==='dumb')return 'none';
 const ct=(env.COLORTERM??'').toLowerCase();
 if(ct==='truecolor'||ct==='24bit'||/-direct$/.test(term))return 'truecolor';
 return '256';
}

const rgb=(hex:string):[number,number,number]=>{const n=parseInt(hex.replace('#',''),16);return [n>>16&255,n>>8&255,n&255]};
const CUBE=[0,95,135,175,215,255];
/** The xterm-256 colour closest to `hex` (the 6×6×6 cube or the grey ramp). */
export function nearest256(hex:string):number{
 const [r,g,b]=rgb(hex);
 const d=(x:number[],y:number[])=>(x[0]!-y[0]!)**2*2+(x[1]!-y[1]!)**2*4+(x[2]!-y[2]!)**2*3;
 const idx=(v:number)=>{let best=0;for(let i=1;i<6;i++)if(Math.abs(CUBE[i]!-v)<Math.abs(CUBE[best]!-v))best=i;return best};
 const ci=[idx(r),idx(g),idx(b)],cube=ci.map(i=>CUBE[i]!);
 let best=16+36*ci[0]!+6*ci[1]!+ci[2]!,bd=d([r,g,b],cube);
 for(let i=0;i<24;i++){const v=8+10*i,dd=d([r,g,b],[v,v,v]);if(dd<bd){bd=dd;best=232+i}}
 return best;
}
/** SGR parameters for a foreground (or background) colour at this depth; '' at none. */
export function fg(hex:string,level:ColorLevel,bg=false):string{
 if(level==='none')return '';
 if(level==='256')return `${bg?48:38};5;${nearest256(hex)}`;
 const [r,g,b]=rgb(hex);return `${bg?48:38};2;${r};${g};${b}`;
}
const join=(...p:string[])=>p.filter(Boolean).join(';');

// The roles the screens use. Each is a list of SGR parameters, ready for "\x1b[0;" + style + "m".
export type Styles={
 text:string,strong:string,muted:string,faint:string,rule:string,
 accent:string,key:string,good:string,warn:string,info:string,bad:string,
 sel:string,bar:string,badge:string,title:string,logoTop:string,logoLow:string,
 agent:(name:string)=>string,
};
const cache=new Map<ColorLevel,Styles>();
export function styles(level:ColorLevel):Styles{
 const hit=cache.get(level);if(hit)return hit;
 const c=(hex:string)=>fg(hex,level);
 const none=level==='none';
 const s:Styles={
  text:c(PALETTE.ink),
  strong:join('1',c(PALETTE.ink)),
  muted:c(PALETTE.ink2),
  faint:none?'2':c(PALETTE.faint),
  rule:none?'2':c(PALETTE.line),
  accent:none?'1':c(PALETTE.accent),
  key:join('1',c(PALETTE.accent)),
  // Ready and live: amber, as the site marks what is alive. Waiting: white. Off: grey.
  good:none?'1':c(PALETTE.accent),
  warn:join('1',c(PALETTE.ink)),
  info:c(PALETTE.ink2),
  bad:none?'1':c(PALETTE.bad),
  sel:none?'7':fg(PALETTE.sel,level,true),
  bar:'',
  badge:none?'7':join('1',fg('#000000',level),fg(PALETTE.accent,level,true)),
  title:join('1',c(PALETTE.ink)),
  logoTop:c(PALETTE.ink),
  logoLow:none?'':c(PALETTE.accent),
  agent:(name:string)=>join('1',c(AGENT_COLOR[name]??PALETTE.ink)),
 };
 cache.set(level,s);return s;
}
/** Spaced capitals, the terminal's stand-in for the site's wide display face: "K I N E T I C". */
export const wide=(text:string)=>[...text.toUpperCase()].join(' ');
