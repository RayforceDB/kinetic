// Asks an agent CLI something short (its model list): its standard output, or '' when it fails or
// takes longer than `ms`.
export async function ask(argv:string[],env:Record<string,string>,ms=20000):Promise<string>{
 try{
  const p=Bun.spawn(argv,{env,stdin:'ignore',stdout:'pipe',stderr:'ignore'});
  const t=setTimeout(()=>p.kill(),ms);
  const [text,code]=await Promise.all([new Response(p.stdout).text(),p.exited]);clearTimeout(t);
  return code===0?text:'';
 }catch{return ''}
}
/** Tokens per model, added up. */
export const addModel=(m:Record<string,number>,name:unknown,tokens:number)=>{
 if(typeof name!=='string'||!/^[A-Za-z0-9._:/@\[\]-]{1,120}$/.test(name))return;
 m[name]=(m[name]??0)+Math.max(0,Math.round(tokens)||0);
};
