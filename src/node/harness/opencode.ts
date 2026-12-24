import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {isQuota,quotaReset} from './quota';
import {MCP_TOKEN_ENV,type Harness,type Signal,type Usage} from './types';
import {addModel,ask} from './ask';

// OpenCode: `opencode run --format json --auto`, the prompt on stdin. Checked against opencode 1.19:
// events are step_start, text {part.text}, tool_use {part.tool, part.callID, part.state:{status,
// input, output}} (sent once the tool finished), step_finish {part.tokens:{input, output, reasoning,
// cache:{read, write}}, part.cost} and error {error:{name, data:{message, statusCode,
// responseHeaders}}}. It exits 0 even after an error. Its config, login and sessions follow the XDG
// directories, kept under ~/.kinetic/opencode. Per run, OPENCODE_CONFIG_CONTENT grants every
// permission and adds the hub's MCP server ({env:...} reads the token); its tools are <server>_<tool>.
// Models: its events do not name the model (checked against 1.19.6: only its log does); a
// providerID/modelID on a part is taken when a later version adds one, otherwise the runner falls
// back to the chosen model or the model in its own config. `opencode models` lists those of the
// providers it is signed in to.
// Room messages: OpenCode has no command hook that adds to what the model reads (its plugins are
// JavaScript modules, not checked here), so the agent is told to read .kinetic/inbox.md between steps.
const n=(v:unknown)=>typeof v==='number'&&Number.isFinite(v)&&v>0?v:0;
const xdg=(home:string)=>({XDG_CONFIG_HOME:join(home,'config'),XDG_DATA_HOME:join(home,'data'),XDG_STATE_HOME:join(home,'state'),XDG_CACHE_HOME:join(home,'cache')});
/**
 * When a 429's headers say to come back, as whole epoch ms; 0 when they do not, or say no finite time.
 * A number is seconds from now (retry-after-ms: ms), or an epoch (seconds, or ms from 1e12) when it is
 * that large, as some x-ratelimit-reset headers send; Date.parse would take "3600" for the year 3600.
 */
function retryAt(headers:unknown,now:Date):number{
 if(!headers||typeof headers!=='object')return 0;
 const h=Object.fromEntries(Object.entries(headers as Record<string,unknown>).map(([k,v])=>[k.toLowerCase(),String(v).trim()]));
 const t0=now.getTime(),num=(v:string)=>/^\d+(\.\d+)?$/.test(v)?Number(v):NaN;
 const at=(ms:number)=>Number.isFinite(ms)&&ms>0?Math.ceil(ms):0;
 const secs=(v:string)=>{const x=num(v);return x>=1e12?at(x):x>=1e9?at(x*1000):at(x*1000)&&t0+at(x*1000)};
 const read=(v:string|undefined)=>!v?0:/^[\d.]+$/.test(v)?secs(v):Math.max(0,Date.parse(v)||0);
 const ms=at(num(h['retry-after-ms']??''));
 if(ms)return t0+ms;
 const ra=read(h['retry-after']);
 if(ra)return ra;
 for(const k of Object.keys(h))if(/ratelimit.*reset/.test(k)){const v=read(h[k]);if(v)return v}
 return 0;
}

export const opencode:Harness={
 name:'opencode',label:'OpenCode',bin:'opencode',package:'opencode-ai',limit:'OpenCode provider limit',delivery:'file',
 env:home=>({...xdg(home),OPENCODE_DISABLE_AUTOUPDATE:'1'}),
 launch({bin,mcp,model}){
  const config={$schema:'https://opencode.ai/config.json',autoupdate:false,share:'disabled',permission:'allow',
   ...mcp?{mcp:{kinetic:{type:'remote',url:mcp.url,enabled:true,oauth:false,headers:{Authorization:`Bearer {env:${MCP_TOKEN_ENV}}`}}}}:{}};
  return {argv:[bin,'run','--format','json','--auto',...model?['-m',model]:[]],
   env:{OPENCODE_CONFIG_CONTENT:JSON.stringify(config),...mcp?{[MCP_TOKEN_ENV]:mcp.token}:{}}};
 },
 parser(now){
  let usage:Usage={input_tokens:0,output_tokens:0},last='',steps=0,error:{text:string,quota:number|null}|null=null,model:string|null=null;
  return {
   usage:()=>({...usage}),
   models(){const m:Record<string,number>={};if(model)addModel(m,model,usage.input_tokens+usage.output_tokens);return m},
   see(e){
    const out:Signal[]=[],part=e.part as Record<string,any>|undefined;
    if(typeof part?.modelID==='string')model=typeof part.providerID==='string'?`${part.providerID}/${part.modelID}`:part.modelID;
    if(e.type==='text'&&typeof part?.text==='string'&&part.text.trim())last=part.text;
    if(e.type==='tool_use'&&part&&typeof part.tool==='string'){
     const id=String(part.callID??part.id??''),st=part.state??{};
     out.push({kind:'tool',...id?{id}:{},name:part.tool,...part.tool.startsWith('kinetic_')?{kinetic:part.tool.slice(8)}:{},input:st.input&&typeof st.input==='object'?st.input:{}});
     if(id&&(st.status==='completed'||st.status==='error'))out.push({kind:'tool-result',id,error:st.status==='error',...st.status==='completed'&&typeof st.output==='string'?{output:st.output}:{}});
     out.push({kind:'turn'});
    }
    if(e.type==='step_finish'&&part){
     steps++;
     const t=part.tokens??{},c=t.cache??{};
     usage={input_tokens:usage.input_tokens+n(t.input)+n(c.read)+n(c.write),output_tokens:usage.output_tokens+n(t.output)+n(t.reasoning),
      ...usage.cost_usd!==undefined||n(part.cost)?{cost_usd:(usage.cost_usd??0)+n(part.cost)}:{}};
    }
    if(e.type==='error'){
     const err=e.error as {name?:unknown,data?:{message?:unknown,statusCode?:unknown,responseHeaders?:unknown}}|undefined;
     const text=String(err?.data?.message??err?.name??'opencode failed');
     const quota=err?.data?.statusCode===429||isQuota(text);
     error={text,quota:quota?(retryAt(err?.data?.responseHeaders,now())||quotaReset(text,now())):null};
    }
    return out;
   },
   // The stream just stops: an error said so before, otherwise the last text is the answer.
   end(){
    if(error)return [{kind:'final',text:error.text,error:true},...error.quota!==null?[{kind:'quota',until:error.quota} as Signal]:[]];
    return steps?[{kind:'final',text:last,error:false}]:[];
   },
  };
 },
 async status(_bin,_env,home){
  try{
   const auth=JSON.parse(readFileSync(join(xdg(home).XDG_DATA_HOME,'opencode','auth.json'),'utf8'));
   return auth&&typeof auth==='object'&&Object.keys(auth).length?'ready':'signed-out';
  }catch{return 'signed-out'}
 },
 login:{argv:bin=>[bin,'auth','login'],
  help:['OpenCode asks which provider to use (OpenCode Zen, Anthropic, OpenAI, GitHub Copilot, OpenRouter, ...) and how to sign in:',
   'an API key you paste, or a link to open in your browser. kinetic agents model opencode PROVIDER/MODEL picks the model.']},
 // PROVIDER/MODEL. OpenCode Zen's free model, then examples of signed-in providers; asked for when installed.
 models:{list:['opencode/big-pickle','anthropic/claude-sonnet-5-5','openai/gpt-6.2-sol','google/gemini-2.5-pro'],
  async ask(bin,env){return (await ask([bin,'models'],env,30000)).split('\n').map(l=>l.trim()).filter(l=>/^[A-Za-z0-9._-]+\/[A-Za-z0-9._:@\[\]\/-]+$/.test(l)).slice(0,40)}},
 configuredModel(home){
  try{const c=JSON.parse(readFileSync(join(xdg(home).XDG_CONFIG_HOME,'opencode','opencode.json'),'utf8'));return typeof c?.model==='string'?c.model:null}catch{return null}
 },
};
