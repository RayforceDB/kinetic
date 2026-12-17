import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {createHash,generateKeyPairSync} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {gather,parseEnvFile} from './config';
import {check,init,type Ask} from './setup';
import {schemaVersion} from './schema';

const rsa=()=>generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({type:'pkcs1',format:'pem'}) as string;
function dir(run:(d:string)=>Promise<void>){
 return async()=>{const d=mkdtempSync(join(tmpdir(),'kinetic-setup-'));try{await run(d)}finally{rmSync(d,{recursive:true,force:true})}};
}
const scripted=(answers:string[]):{ask:Ask,asked:string[]}=>{
 const asked:string[]=[];
 return {asked,ask:async q=>{asked.push(q);return answers.length?answers.shift()!:null}};
};

test('init asks, re-asks bad answers and writes a private env file with a fresh password',dir(async d=>{
 writeFileSync(join(d,'github-app.pem'),rsa());
 const path=join(d,'conf','hub.env'),out:string[]=[];
 // An http origin, then a good one; a client ID; the App ID; the key at its default path.
 const {ask,asked}=scripted(['http://hub.test','https://hub.example.org','Iv23liEXAMPLE','not-a-secret','c'.repeat(40),'alice, @bob','123456',join(d,'github-app.pem')]);
 expect(await init({path,given:new Map(),ask,out:l=>out.push(l)})).toBe(0);
 expect(asked.length).toBe(8);
 expect(out).toContain('  Expected a bare https origin, such as https://kinetic.example.org');
 expect(statSync(path).mode&0o777).toBe(0o600);
 const env=parseEnvFile(readFileSync(path,'utf8'));
 const password=out[out.indexOf('Operator password. It is shown only now; store it in a password manager:')+1]!.trim();
 expect(password).toMatch(/^[a-f0-9]{64}$/);
 expect(Object.fromEntries(env)).toEqual({
  KINETIC_HUB_ORIGIN:'https://hub.example.org',KINETIC_HUB_DB:'/var/lib/kinetic-hub/hub.db',KINETIC_HUB_LISTEN:'127.0.0.1:8080',
  KINETIC_HUB_TRUST_PROXY:'true',KINETIC_HUB_GITHUB_CLIENT_ID:'Iv23liEXAMPLE',KINETIC_HUB_GITHUB_CLIENT_SECRET:'c'.repeat(40),KINETIC_HUB_OPERATORS:'alice,bob',KINETIC_HUB_GITHUB_APP_ID:'123456',
  KINETIC_HUB_GITHUB_APP_KEY:join(d,'github-app.pem'),KINETIC_HUB_GITHUB_WEBHOOK_SECRET:expect.stringMatching(/^[0-9a-f]{48}$/),
  KINETIC_HUB_OPERATOR_VERIFIER:createHash('sha256').update(password).digest('hex'),
 });
 expect(out).toContain('  Webhook URL:    https://hub.example.org/github/webhook');
 expect(out).toContain(`  Webhook secret: ${env.get('KINETIC_HUB_GITHUB_WEBHOOK_SECRET')}`);
 expect(out).toContain('  https://hub.example.org/auth/github/callback');
 expect(readFileSync(path,'utf8')).not.toContain(password);
 // A second run would replace the password, so it needs --force.
 expect(await init({path,given:new Map(),ask,out:l=>out.push(l)})).toBe(2);
 expect(await init({path,force:true,given:new Map([['origin','https://hub.example.org'],['github-client-id',''],['operators',''],['github-app-id','']]),ask,out:()=>{}})).toBe(0);
 expect(parseEnvFile(readFileSync(path,'utf8')).has('KINETIC_HUB_GITHUB_APP_ID')).toBe(false);
}));

test('init from flags alone refuses a bad value and stops at end of input',dir(async d=>{
 const out:string[]=[];
 expect(await init({path:join(d,'a.env'),given:new Map([['origin','https://hub.test'],['github-client-id','Iv23liEXAMPLE'],['github-client-secret',''],['operators',''],['github-app-id','1'],['github-app-key',join(d,'none.pem')]]),
  ask:scripted([]).ask,out:l=>out.push(l)})).toBe(2);
 expect(out.at(-1)).toContain('Cannot read');
 expect(await init({path:join(d,'b.env'),given:new Map(),ask:scripted([]).ask,out:()=>{}})).toBe(2);
}));

type Reply={status:number,body:unknown};
const fakeGitHub=(app:Reply,device:Reply)=>{
 const calls:string[]=[];
 const f=(async(url:string,init:RequestInit)=>{
  calls.push(`${init.method??'GET'} ${url}`);
  const r=url.endsWith('/app')?app:device;
  return Response.json(r.body,{status:r.status});
 }) as unknown as typeof fetch;
 return {f,calls};
};
const goodApp={status:200,body:{name:'Kinetic',html_url:'https://github.com/apps/kinetic',client_id:'Iv23liEXAMPLE',installations_count:3,
 permissions:{metadata:'read',contents:'write',issues:'write',pull_requests:'write',checks:'read',statuses:'read'},
 events:['issues','issue_comment','pull_request','pull_request_review','check_suite','status']}};
const goodDevice={status:200,body:{device_code:'d',user_code:'ABCD-EFGH'}};

async function runCheck(d:string,env:Record<string,string>,app:Reply=goodApp,device:Reply=goodDevice,offline=false){
 const key=join(d,'app.pem');writeFileSync(key,rsa());
 const base={KINETIC_HUB_ORIGIN:'https://hub.example.org',KINETIC_HUB_DB:join(d,'hub.db'),KINETIC_HUB_OPERATOR_VERIFIER:'ab'.repeat(32),
  KINETIC_HUB_GITHUB_CLIENT_ID:'Iv23liEXAMPLE',KINETIC_HUB_GITHUB_APP_ID:'123',KINETIC_HUB_GITHUB_APP_KEY:key,KINETIC_HUB_GITHUB_WEBHOOK_SECRET:'s'.repeat(32)};
 const raw=gather(new Map(),{...base,...env});
 const out:string[]=[],{f,calls}=fakeGitHub(app,device);
 const code=await check(raw,raw.errors,{fetch:f,offline,out:l=>out.push(l)});
 return {code,out,calls};
}

test('check passes a complete configuration and contacts GitHub',dir(async d=>{
 const {code,out,calls}=await runCheck(d,{});
 expect(code).toBe(0);
 expect(out.filter(l=>!l.startsWith('ok')&&!l.startsWith('warn'))).toEqual(['Configuration is valid.']);
 expect(out).toContain(`ok    database ${join(d,'hub.rdb')} will be created at start`);
 expect(out).toContain('ok    GitHub App "Kinetic" (https://github.com/apps/kinetic), installed on 3 account(s)');
 expect(calls).toEqual(['GET https://api.github.com/app','POST https://github.com/login/device/code']);
 expect((await runCheck(d,{},goodApp,goodDevice,true)).calls).toEqual([]);
}));

test('check names each problem',dir(async d=>{
 const fails=async(env:Record<string,string>,app?:Reply,device?:Reply)=>(await runCheck(d,env,app,device)).out.filter(l=>l.startsWith('FAIL'));
 expect(await fails({KINETIC_HUB_ORIGIN:'http://hub.example.org',KINETIC_HUB_OPERATOR_VERIFIER:''})).toEqual([
  'FAIL  KINETIC_HUB_ORIGIN must be a bare https origin, such as https://kinetic.example.org (got http://hub.example.org).']);
 expect(await fails({KINETIC_HUB_OPERATOR_VERIFIER:''})).toEqual(['FAIL  No operator verifier: set KINETIC_HUB_OPERATOR_VERIFIER or KINETIC_HUB_OPERATOR_VERIFIER_FILE (kinetic-hub init writes one).']);
 const junk=join(d,'junk.pem');writeFileSync(junk,'junk');
 expect(await fails({KINETIC_HUB_GITHUB_APP_KEY:junk})).toEqual([`FAIL  KINETIC_HUB_GITHUB_APP_KEY: ${junk} is not a PEM RSA private key.`]);
 expect(await fails({KINETIC_HUB_DB:join(d,'missing','dir','hub.db')})).toEqual([]);
 expect((await runCheck(d,{KINETIC_HUB_DB:join(d,'missing','hub.db')})).out).toContain(`warn  ${join(d,'missing')} does not exist yet. systemd creates it at first start; otherwise create it, writable by the hub's user.`);
 if(process.getuid?.()!==0)expect(await fails({KINETIC_HUB_DB:'/proc/hub.db'})).toEqual([expect.stringContaining('/proc is not writable')]);
 expect(await fails({},{status:401,body:{}})).toEqual([expect.stringContaining('GitHub rejected App ID 123')]);
 expect(await fails({},{...goodApp,body:{...goodApp.body,client_id:'Iv23liOTHER'}})).toEqual([expect.stringContaining('has client ID Iv23liOTHER')]);
 expect(await fails({},goodApp,{status:200,body:{error:'device_flow_disabled'}})).toEqual(['FAIL  Device Flow is off. Check "Enable Device Flow" in the app settings.']);
 const checked=(await runCheck(d,{},{...goodApp,body:{...goodApp.body,permissions:{metadata:'read',contents:'read',administration:'write',actions:'read'},events:['push','issues']}})).out;
 expect(checked.filter(l=>l.startsWith('warn'))).toEqual([
  expect.stringContaining('No KINETIC_HUB_GITHUB_CLIENT_SECRET'),
  expect.stringContaining('should have contents: write, issues: write, pull_requests: write, checks: read, statuses: read'),
  'warn  The app has permissions Kinetic does not use: administration. Remove them.',
 ]);
 expect(checked.filter(l=>l.startsWith('FAIL'))).toEqual(['FAIL  The app does not subscribe to the webhook events issue_comment, pull_request, pull_request_review, check_suite, status; check them under "Subscribe to events".']);
 expect(await fails({KINETIC_HUB_GITHUB_WEBHOOK_SECRET:''})).toEqual(['FAIL  No KINETIC_HUB_GITHUB_WEBHOOK_SECRET: GitHub webhooks would be refused, so the hub would not hear of pushes, reviews, checks or closed items.']);
 expect(await fails({KINETIC_HUB_GITHUB_WEBHOOK_SECRET:'short'})).toEqual([expect.stringContaining('must be 16 to 256 characters')]);
}));

test('check reports the database schema and an unreachable GitHub',dir(async d=>{
 const db=new Database(join(d,'hub.db'));db.run('PRAGMA user_version=99');db.close();
 const r=await runCheck(d,{},{status:0,body:null});
 expect(r.out).toContain(`FAIL  Database schema version 99 is newer than this hub supports (${schemaVersion}); upgrade kinetic-hub.`);
 const raw=gather(new Map(),{KINETIC_HUB_ORIGIN:'https://h.test',KINETIC_HUB_DB:join(d,'other.db'),KINETIC_HUB_OPERATOR_VERIFIER:'ab'.repeat(32),KINETIC_HUB_GITHUB_CLIENT_ID:'Iv23liEXAMPLE'});
 const out:string[]=[];
 const offline=(async()=>{throw Error('getaddrinfo ENOTFOUND')}) as unknown as typeof fetch;
 expect(await check(raw,[],{fetch:offline,out:l=>out.push(l)})).toBe(0);
 expect(out).toContain('warn  Could not reach GitHub to check sign-in (getaddrinfo ENOTFOUND).');
}));

test('check verifies the client secret for board sign-in with GitHub',dir(async d=>{
 const secret={KINETIC_HUB_GITHUB_CLIENT_SECRET:'c'.repeat(40),KINETIC_HUB_OPERATORS:'alice'};
 const good=await runCheck(d,secret,goodApp,{status:404,body:{message:'Not Found'}});
 expect(good.out).toContain('ok    GitHub accepts the client secret');
 expect(good.out).toContain('ok    operators alice');
 expect(good.calls).toContain('POST https://api.github.com/applications/Iv23liEXAMPLE/token');
 const bad=await runCheck(d,secret,goodApp,{status:401,body:{message:'Bad credentials'}});
 expect(bad.out.filter(l=>l.startsWith('FAIL'))).toContainEqual(expect.stringContaining('GitHub rejects KINETIC_HUB_GITHUB_CLIENT_SECRET'));
}));
