// The Kinetic mark in the terminal: the two slabs of the K (web/src/site/brand.ts) rasterised into
// half-block characters, the upper slab white and the lower one amber, two pixels to a cell so the
// pixels are about square. And a block font for the GitHub device code, big enough to read across
// the room. Pure: lines of segments, which the screens colour.
const SLAB_LIGHT='M45 33 L84 69 Q87 72 83 72 H57 Q52 72 48.5 68.5 L26 47 Z';
const SLAB_DARK='M43 0 H84 Q89 0 86.5 4 L73 26.5 Q71 29.5 67.5 30.2 L53 33 Q39 36 29 48 L20 61.5 Q18 64.5 14.5 64.5 H3.5 Q-1 64.5 1.5 60.5 L37 3 Q39.5 0 43 0 Z';
type Pt=[number,number];

/** The path's outline as a polygon: M, L, H, V, Q (absolute) and Z, curves flattened. */
function polygon(d:string):Pt[]{
 const tok=d.match(/[MLHVQZ]|-?\d*\.?\d+/g)!;
 const pts:Pt[]=[];let i=0,cmd='',x=0,y=0;
 const num=()=>Number(tok[i++]);
 while(i<tok.length){
  if(/[A-Z]/.test(tok[i]!))cmd=tok[i++]!;
  if(cmd==='M'||cmd==='L'){x=num();y=num();pts.push([x,y])}
  else if(cmd==='H'){x=num();pts.push([x,y])}
  else if(cmd==='V'){y=num();pts.push([x,y])}
  else if(cmd==='Q'){
   const cx=num(),cy=num(),ex=num(),ey=num();
   for(let t=1;t<=8;t++){const u=t/8,a=(1-u)**2,b=2*(1-u)*u,c=u*u;pts.push([a*x+b*cx+c*ex,a*y+b*cy+c*ey])}
   x=ex;y=ey;
  }else if(cmd==='Z')cmd='';
  else i++;
 }
 return pts;
}
function inside(p:Pt[],x:number,y:number){
 let ins=false;
 for(let i=0,j=p.length-1;i<p.length;j=i++){
  const [xi,yi]=p[i]!,[xj,yj]=p[j]!;
  if((yi>y)!==(yj>y)&&x<(xj-xi)*(y-yi)/(yj-yi)+xi)ins=!ins;
 }
 return ins;
}
const DARK=polygon(SLAB_DARK),LIGHT=polygon(SLAB_LIGHT);
// 0 empty, 1 upper slab (white), 2 lower slab (amber).
export type Pixel=0|1|2;
const cache=new Map<number,Pixel[][]>();
/** The mark as pixels, `rows` terminal rows tall (2 pixels a row). Each pixel takes the slab covering most of it. */
export function markPixels(rows:number):Pixel[][]{
 const hit=cache.get(rows);if(hit)return hit;
 const ph=rows*2,scale=ph/73,pw=Math.max(1,Math.round(90*scale)),n=4;
 const out:Pixel[][]=[];
 for(let py=0;py<ph;py++){
  const row:Pixel[]=[];
  for(let px=0;px<pw;px++){
   let a=0,b=0;
   for(let sy=0;sy<n;sy++)for(let sx=0;sx<n;sx++){
    const x=(px+(sx+.5)/n)/scale-1,y=(py+(sy+.5)/n)/scale-.5;
    if(inside(LIGHT,x,y))b++;else if(inside(DARK,x,y))a++;
   }
   const half=n*n*0.42;
   row.push(a+b<half?0:a>=b?1:2);
  }
  out.push(row);
 }
 cache.set(rows,out);return out;
}
// A cell of two pixels: which glyph, and the colour of its foreground and background.
export type Cell={ch:string,fg:Pixel,bg:Pixel};
/** The mark as cells: '▀' with the top pixel's colour over the bottom one's, '▄', '█' or a space. */
export function markCells(rows:number):Cell[][]{
 const px=markPixels(rows),out:Cell[][]=[];
 for(let r=0;r<rows;r++){
  const top=px[2*r]!,low=px[2*r+1]!;
  out.push(top.map((t,i)=>{
   const b=low[i]!;
   if(!t&&!b)return {ch:' ',fg:0,bg:0};
   if(t===b)return {ch:'█',fg:t,bg:0};
   if(!b)return {ch:'▀',fg:t,bg:0};
   if(!t)return {ch:'▄',fg:b,bg:0};
   return {ch:'▀',fg:t,bg:b};
  }));
 }
 return out;
}

// A 3×5 block font for the device code: GitHub codes are A-Z, 0-9 and a dash.
const FONT:Record<string,string>={
 '0':'###|#.#|#.#|#.#|###','1':'.#.|##.|.#.|.#.|###','2':'###|..#|###|#..|###','3':'###|..#|.##|..#|###','4':'#.#|#.#|###|..#|..#',
 '5':'###|#..|###|..#|###','6':'###|#..|###|#.#|###','7':'###|..#|.#.|.#.|.#.','8':'###|#.#|###|#.#|###','9':'###|#.#|###|..#|###',
 A:'.#.|#.#|###|#.#|#.#',B:'##.|#.#|##.|#.#|##.',C:'###|#..|#..|#..|###',D:'##.|#.#|#.#|#.#|##.',E:'###|#..|##.|#..|###',
 F:'###|#..|##.|#..|#..',G:'###|#..|#.#|#.#|###',H:'#.#|#.#|###|#.#|#.#',I:'###|.#.|.#.|.#.|###',J:'..#|..#|..#|#.#|###',
 K:'#.#|#.#|##.|#.#|#.#',L:'#..|#..|#..|#..|###',M:'#.#|###|###|#.#|#.#',N:'##.|#.#|#.#|#.#|#.#',O:'###|#.#|#.#|#.#|###',
 P:'###|#.#|###|#..|#..',Q:'###|#.#|#.#|###|..#',R:'##.|#.#|##.|#.#|#.#',S:'###|#..|###|..#|###',T:'###|.#.|.#.|.#.|.#.',
 U:'#.#|#.#|#.#|#.#|###',V:'#.#|#.#|#.#|#.#|.#.',W:'#.#|#.#|###|###|#.#',X:'#.#|#.#|.#.|#.#|#.#',Y:'#.#|#.#|.#.|.#.|.#.',
 Z:'###|..#|.#.|#..|###','-':'...|...|###|...|...',
};
/** Text in the block font, three rows of half-blocks; null when a character has no glyph. Glyphs are 3 wide with a 1 gap, 2 around a dash. */
export function bigText(text:string):string[]|null{
 const rows=['','','','','',''];
 const chars=[...text.toUpperCase()];
 for(const [k,ch] of chars.entries()){
  const g=FONT[ch];if(!g)return null;
  const lines=g.split('|');
  for(let r=0;r<5;r++)rows[r]+=lines[r]!+(k<chars.length-1?'.':'');
 }
 rows[5]='.'.repeat(rows[0]!.length);
 const out:string[]=[];
 for(let r=0;r<6;r+=2){
  let s='';
  for(let i=0;i<rows[r]!.length;i++){
   const t=rows[r]![i]==='#',b=rows[r+1]![i]==='#';
   s+=t&&b?'█':t?'▀':b?'▄':' ';
  }
  out.push(s);
 }
 return out;
}
