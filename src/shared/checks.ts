// A writer's own proof, run again by its node (agent-run.ts): the writer names commands in its report (CHECK: make test-io), and
// the node runs each on a clean checkout with the change, then without the change but for its tests. No reviewer is given a
// change that does not pass its own check.
export const checkLimits={count:3,command:1000,output:4000};
export type Checked={command:string,with:'pass'|'fail'|'timeout',without?:'pass'|'fail'|'timeout',output?:string};
const outcomes:readonly unknown[]=['pass','fail','timeout'];

/** The commands a report names on its CHECK lines, each once, the first three. */
export function checksSaid(output:string|null|undefined):string[]{
 const out:string[]=[];let fence=false;
 for(const l of (output??'').split('\n')){
  if(/^[ \t]*(```|~~~)/.test(l)){fence=!fence;continue}
  const m=fence?null:/^[ \t]*(?:[-*][ \t]+)?(`?)CHECK:[ \t]*(.+?)[ \t]*$/.exec(l);
  if(!m)continue;
  let c=m[2]!;
  if(m[1]&&c.endsWith('`'))c=c.slice(0,-1);
  else if(/^`[^`]+`$/.test(c))c=c.slice(1,-1);
  c=c.trim();
  if(c&&c.length<=checkLimits.command&&!out.includes(c)&&out.length<checkLimits.count)out.push(c);
 }
 return out;
}

/** What a node reported, or [] when it is not in this form: the result itself stands either way. */
export function checkedOf(v:unknown):Checked[]{
 if(!Array.isArray(v)||v.length>checkLimits.count)return [];
 const out:Checked[]=[];
 for(const x of v as Checked[]){
  if(!x||typeof x!=='object'||typeof x.command!=='string'||!x.command||x.command.length>checkLimits.command||!outcomes.includes(x.with)||x.without!==undefined&&!outcomes.includes(x.without)
   ||x.output!==undefined&&(typeof x.output!=='string'||x.output.length>checkLimits.output))return [];
  out.push({command:x.command,with:x.with,...x.without?{without:x.without}:{},...x.output?{output:x.output}:{}});
 }
 return out;
}

// Whether a path is a test's: what stays when the change is taken away, so that the check has something to fail on.
export const isTestPath=(p:string)=>/(^|\/)(tests?|specs?|__tests__|testdata|fixtures)\//i.test(p)||/(^|\/)(test_[^/]*|[^/]*[._-](test|spec|tests)(\.[^/]*)?)$/i.test(p);

const word={pass:'passes',fail:'fails',timeout:'did not end in time'};
/** What a reviewer is told of the checks of the revision it reads. */
export function checkedText(list:Checked[]):string{
 if(!list.length)return '';
 return ['## What the writer\'s node ran','','The writer named these commands as proof. Its node ran them itself on a clean checkout with the change, and again without the change but with its tests. Do not repeat them: judge whether they prove what the issue asks.','',
  ...list.map(c=>`- ${JSON.stringify(c.command)} ${word[c.with]} with the change${c.without?` and ${word[c.without]} without it${c.with==='pass'&&c.without==='pass'?', so it proves nothing about the change':''}`:''}.`
   +(c.with!=='pass'&&c.output?`\n\n${c.output.split('\n').map(l=>`      ${l}`).join('\n')}\n`:''))].join('\n');
}
