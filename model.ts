import {maskByte} from "./example";
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';

// Only the public mask parser is supplied to the model. Never run its output.
export function assignment(id:string) {
  if (!/^[a-f0-9]{32}$/.test(id)) throw Error('Expected 32 lowercase hex digits');
  const source=readFileSync(join(import.meta.dir,'example.ts'),'utf8');
  const parser=source.match(/export function maskByte\([^{}]+\{[\s\S]*?\n\}/)?.[0];
  if (!parser || parser.length>512) throw Error('Parser unavailable');
  const task='Design regression cases for maskByte. Return only JSON {"id":...,"input":...,"cases":[[string,number|null],...]}. Use null for rejection. Include zero, maximum, mixed letter and digit, uppercase, wrong length and nonhex. Provide 6-16 distinct cases.';
  const input=createHash('sha256').update(JSON.stringify([id,task,parser])).digest('hex');
  return {id,input,task,parser};
}

export function verify(id:string,text:string,parse:typeof maskByte=maskByte) {
  const {input}=assignment(id);
  if (Buffer.byteLength(text)>4096) throw Error('Response too large');
  const r=JSON.parse(text);
  if (r?.id!==id || r.input!==input || Object.keys(r).length!==3 || !Array.isArray(r.cases) || r.cases.length<6 || r.cases.length>16) throw Error('Invalid response');
  const seen=new Set<string>();
  const coverage=new Set<string>();
  const alphabet='0123456789abcdef';
  for(const row of r.cases){
    if(!Array.isArray(row)||row.length!==2)throw Error('Invalid row');
    const [s,v]=row;
    if(typeof s!=='string'||s.length>8||seen.has(s))throw Error('Invalid input');
    seen.add(s);
    const a=alphabet.indexOf(s[0]), b=alphabet.indexOf(s[1]);
    const expected=s.length===2&&a>=0&&b>=0?a*16+b:null;
    if(v!==expected)throw Error('Incorrect expectation');
    if(s==='00'||s==='ff')coverage.add(s);
    if(v!==null && (a<10)!==(b<10))coverage.add('mixed');
    if(s.length!==2)coverage.add('length');
    else if(/^[0-9A-Fa-f]{2}$/.test(s)&&/[A-F]/.test(s))coverage.add('case');
    else if(/[^0-9a-fA-F]/.test(s))coverage.add('nonhex');
  }
  if(coverage.size!==6)throw Error('Missing coverage');
  for(const [s,v] of r.cases){
    let actual:number;
    try {actual=parse(s)}
    catch (e) {
      if(v===null && e instanceof Error && e.message==="Expected lowercase byte mask") continue;
      throw Error("Parser regression: unexpected exception");
    }
    if(v===null || actual!==v)throw Error("Parser regression: unexpected return");
  }
  return {id,input,cases:r.cases};
}

if(import.meta.main){
  const [op,id,...extra]=Bun.argv.slice(2);
  if(extra.length||!['prompt','check'].includes(op))throw Error('Expected prompt or check, then ID');
  if(op==='prompt')console.log(JSON.stringify(assignment(id)));
  else {
    const chunks:Uint8Array[]=[];
    let size=0;
    for await(const chunk of Bun.stdin.stream()){
      if((size+=chunk.length)>4096)throw Error('Response too large');
      chunks.push(chunk);
    }
    try { console.log(JSON.stringify(verify(id,Buffer.concat(chunks).toString()))); }
    catch (e) {
      if(e instanceof Error && e.message.startsWith("Parser regression:")) process.exitCode=3;
      else if(e instanceof Error && e.message==="Incorrect expectation") process.exitCode=4;
      else throw e;
      console.error(e.message);
    }
  }
}
