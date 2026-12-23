import {omittedLimits} from './bus';

// What a workspace capture leaves out (#225): untracked Git repositories nested in the checkout. Neither their
// files nor the gitlink (mode 160000) git would make of one is work a patch can carry: nobody can fetch the commit.

/** What a partial capture leaves out, for a message: the first paths, within omittedLimits.text characters, and how many there are in all. */
export function omittedText(paths:readonly string[],total?:number):string{
 const shown:string[]=[];let size=0;
 for(const p of paths){if(shown.length&&size+p.length>omittedLimits.text)break;shown.push(`"${p}"`);size+=p.length}
 // Past the limit the sender's count is not on the wire: only that there are at least so many.
 const n=total??paths.length,some=total===undefined&&n>=omittedLimits.paths;
 return `${shown.join(', ')}${n>shown.length?` and ${n-shown.length} more`:''} (${some?'at least ':''}${n} untracked nested Git ${n===1?'repository':'repositories'})`;
}

const quoted=(p:string)=>p.startsWith('"')&&p.endsWith('"')&&p.length>1;
// A path git quoted ("caf\303\251"), as the text it stands for.
export function unquoted(p:string):string{
 if(!quoted(p))return p;
 const out:Buffer[]=[],one:Record<string,string>={a:'\x07',b:'\b',t:'\t',n:'\n',v:'\v',f:'\f',r:'\r'};
 for(const m of p.slice(1,-1).matchAll(/\\([0-7]{3})|\\(.)|([^\\]+)/gs))
  out.push(m[1]?Buffer.from([parseInt(m[1],8)&255]):Buffer.from(m[2]?one[m[2]]??m[2]:m[3]!));
 return Buffer.concat(out).toString('utf8');
}

/** A `git diff` without the gitlinks it adds for repositories that are no submodule, and the paths of those, as git
 * shows them, with a trailing slash. A submodule's gitlink stays: one the base has (its change adds no file), and a
 * new one that the patch's .gitmodules names. */
export function withoutGitlinks(patch:string):{patch:string,paths:string[]}{
 const mode='\nnew file mode 160000\n',mark='\ndiff --git ';
 if(!patch.includes(mode))return {patch,paths:[]};
 // The mark is no line of a hunk or a binary literal: those start with their own character, or have no space.
 const parts:string[]=[];
 for(let at=0;at<patch.length;){const next=patch.indexOf(mark,at),end=next<0?patch.length:next+1;parts.push(patch.slice(at,end));at=end}
 const path=(part:string)=>/^\+\+\+ (.*?)\t?$/m.exec(part)?.[1]??'';
 const modules=new Set(parts.filter(x=>path(x)==='b/.gitmodules')
  .flatMap(x=>[...x.matchAll(/^[ +]\s*path\s*=[ \t]*(.*?)[ \t]*$/gm)].map(m=>unquoted(m[1]!))));
 const paths:string[]=[];
 const kept=parts.filter(x=>{
  if(!x.slice(x.indexOf('\n')).startsWith(mode))return true;
  const p=path(x);
  if(modules.has(unquoted(p).replace(/^b\//,'')))return true;
  paths.push((quoted(p)?p.slice(1,-1):p).replace(/^b\//,'')+'/');
  return false;
 });
 return {patch:kept.join(''),paths};
}

/** Paths as a peer sent them, safe in a message or a prompt: printable, cut, each once, at most omittedLimits.paths. */
export const omittedPaths=(paths:readonly string[]):string[]=>[...new Set(paths.map(p=>{
 const s=p.replace(/[^\x20-\x7e…]/g,'?');
 return s.length>omittedLimits.path?s.slice(0,omittedLimits.path-1)+'…':s;
}))].slice(0,omittedLimits.paths);
