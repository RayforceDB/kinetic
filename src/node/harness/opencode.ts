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
/** When a 429's headers say to come back, as epoch ms; 0 when they do not. */
function retryAt(headers:unknown,now:Date):number{
 if(!headers||typeof headers!=='object')return 0;
 const h=Object.fromEntries(Object.entries(headers as Record<string,unknown>).map(([k,v])=>[k.toLowerCase(),String(v)]));
 if(h['retry-after-ms']&&Number(h['retry-after-ms'])>0)return now.getTime()+Number(h['retry-after-ms']);
 const ra=h['retry-after'];
 if(ra){if(/^\d+(\.\d+)?$/.test(ra))return now.getTime()+Number(ra)*1000;const t=Date.parse(ra);if(t>0)return t}
 for(const k of Object.keys(h))if(/ratelimit.*reset/.test(k)){const v=h[k]!;const t=Date.parse(v);if(t>0)return t;if(/^\d+(\.\d+)?$/.test(v))return now.getTime()+Number(v)*1000}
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
     if(id&&(st.status==='completed'||st.status==='error'))out.push({kind:'tool-result',id,error:st.status==='error'});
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
