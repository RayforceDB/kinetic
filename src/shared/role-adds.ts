// A project's role of the same name as a hub-wide one adds to it (HUB.md, Project roles). It holds only what the project
// adds; its tasks get the hub-wide prompt, then the addition. It used to replace the hub-wide role, so a project that needed
// one more paragraph carried a copy of the whole prompt, and the copy never saw the hub-wide role change again.

export const withAddition=(base:string,own:string,project:string):string=>own.trim()
 ?`${base.trimEnd()}\n\nIn ${project} this holds as well, and where it differs from the above it wins:\n\n${own.trim()}`:base;

const plain=(s:string)=>s.trim().replace(/\s+/g,' ');
// Three-word runs, without regard to case and punctuation.
function runs(text:string):Set<string>{
 const w=text.toLowerCase().match(/[\p{L}\p{N}_]+/gu)??[],out=new Set<string>();
 for(let i=0;i+3<=w.length;i++)out.add(`${w[i]} ${w[i+1]} ${w[i+2]}`);
 return out;
}
const MIN_RUNS=20,COPY=0.5;
// Whether one text is largely the other: half the word runs of the shorter. Texts of a line or two share words by chance.
export function isCopy(a:string,b:string):boolean{
 const x=runs(a),y=runs(b),[small,big]=x.size<=y.size?[x,y]:[y,x];
 if(small.size<MIN_RUNS)return false;
 let n=0;
 for(const r of small)if(big.has(r))n++;
 return n/small.size>=COPY;
}

// What text adds to a role, given every version the role has had: a copy loses the lines any version had, so one made from
// an older version loses that version's too. A changed line stays: that is what the project wanted different. '' when it adds
// nothing. A text that is no copy stays as it is.
export function additions(text:string,versions:readonly string[]):string{
 const known=new Set(versions.flatMap(v=>v.split('\n').map(plain)));
 const lines=text.split('\n');
 const fresh=lines.map(l=>plain(l)!==''&&!known.has(plain(l)));
 if(!fresh.includes(true))return '';
 if(!versions.some(v=>isCopy(text,v)))return text;
 const blocks:string[][]=[];
 lines.forEach((l,i)=>{if(fresh[i]){if(!fresh[i-1])blocks.push([]);blocks.at(-1)!.push(l.trimEnd())}});
 return blocks.map(b=>{
  const indent=Math.min(...b.map(l=>l.length-l.trimStart().length));
  return b.map(l=>l.slice(indent)).join('\n');
 }).join('\n\n');
}
