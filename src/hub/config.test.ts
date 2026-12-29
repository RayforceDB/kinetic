import {test,expect} from 'bun:test';
import {envName,formatEnvFile,gather,parseEnvFile,parseFlags,resolve} from './config';

const verifier='ab'.repeat(32);
const files=(map:Record<string,string>)=>(path:string)=>{if(path in map)return map[path]!;throw Object.assign(Error('missing'),{code:'ENOENT'})};
const load=(argv:string[],env:Record<string,string>={},fs:Record<string,string>={})=>{
 const {flags}=parseFlags(argv);
 const raw=gather(flags,env,files(fs));
 return {raw,...resolve(raw,files(fs)),gathered:raw.errors};
};

test('every flag has a KINETIC_HUB_ variable',()=>{
 expect(envName('github-app-key')).toBe('KINETIC_HUB_GITHUB_APP_KEY');
 expect(envName('operator-verifier-file')).toBe('KINETIC_HUB_OPERATOR_VERIFIER_FILE');
});

test('env files parse the way systemd and Docker write them',()=>{
 expect([...parseEnvFile('# comment\n\nA=1\nexport B = two words \nC="quoted"\nD=\'x\'\nE=\n')]).toEqual(
  [['A','1'],['B','two words'],['C','quoted'],['D','x'],['E','']]);
 expect(()=>parseEnvFile('A=1\nnot a pair\n')).toThrow('line 2');
 const text=formatEnvFile(['Header'],[['KINETIC_HUB_ORIGIN','https://x.test']]);
 expect(text).toBe('# Header\n\nKINETIC_HUB_ORIGIN=https://x.test\n');
 expect(()=>formatEnvFile([],[['KINETIC_HUB_X','a\nb']])).toThrow();
});

test('flags win over the environment, which wins over the env file',()=>{
 const fs={'/etc/hub.env':`KINETIC_HUB_ORIGIN=https://file.test\nKINETIC_HUB_DB=/file.db\nKINETIC_HUB_LISTEN=0.0.0.0:9000\nKINETIC_HUB_OPERATOR_VERIFIER=${verifier}\nTZ=UTC\n`};
 const {config,errors,raw}=load(['--origin=https://flag.test'],{KINETIC_HUB_CONFIG:'/etc/hub.env',KINETIC_HUB_DB:'/env.db',PATH:'/bin'},fs);
 expect(errors).toEqual([]);
 expect(config).toMatchObject({origin:'https://flag.test',db:'/env.db',hostname:'0.0.0.0',port:9000,verifier,trustProxy:false});
 expect(raw.sources.get('listen')).toEqual({kind:'file',file:'/etc/hub.env'});
});

test('the database defaults into systemd\'s state directory',()=>{
 const {config}=load([`--origin=https://x.test`,`--operator-verifier=${verifier}`],{STATE_DIRECTORY:'/var/lib/kinetic-hub'});
 expect(config?.db).toBe('/var/lib/kinetic-hub/hub.db');
 expect(load(['--origin=https://x.test']).errors).toContain('--db or KINETIC_HUB_DB is required.');
});

test('typos and bad values are reported in the terms the operator used',()=>{
 expect(load(['--orign=x'],{KINETIC_HUB_ORIGN:'x'}).gathered).toEqual(['Unknown option --orign.','Unknown variable KINETIC_HUB_ORIGN.']);
 expect(load([],{KINETIC_HUB_CONFIG:'/nope'}).gathered).toEqual(['Config /nope does not exist; kinetic-hub init writes it.']);
 expect(load([],{KINETIC_HUB_CONFIG:'/c'},{'/c':'KINETIC_HUB_COLOUR=red\n'}).gathered).toEqual(['Unknown variable KINETIC_HUB_COLOUR in /c.']);
 const {errors}=load(['--db=/x'],{KINETIC_HUB_ORIGIN:'http://x.test',KINETIC_HUB_GITHUB_APP_ID:'Iv23li',KINETIC_HUB_TRUST_PROXY:'maybe'},{});
 expect(errors).toEqual([
  'KINETIC_HUB_ORIGIN must be a bare https origin, such as https://kinetic.example.org (got http://x.test).',
  'KINETIC_HUB_TRUST_PROXY must be true or false.',
  'KINETIC_HUB_GITHUB_APP_ID and --github-app-key or KINETIC_HUB_GITHUB_APP_KEY go together.',
 ]);
});

test('GitHub, TLS, proxy and verifier settings resolve',()=>{
 const {config,errors}=load(['--db=/x','--origin=https://x.test','--trust-proxy','--github-client-id=Iv23liEXAMPLE','--github-allow=Alice, bob',
  '--github-app-id=123','--github-app-key=/k.pem','--tls-cert=/c','--tls-key=/k','--listen=[::1]:8443'],{KINETIC_HUB_OPERATOR_VERIFIER_FILE:'/v'},{'/v':verifier+'\n'});
 expect(errors).toEqual([]);
 expect(config).toEqual({db:'/x',origin:'https://x.test',hostname:'::1',port:8443,tls:{cert:'/c',key:'/k'},trustProxy:true,
  github:{clientId:'Iv23liEXAMPLE',minAgeDays:30,allow:new Set(['alice','bob'])},operators:new Set(),githubApp:{appId:123,keyPath:'/k.pem'},verifier,verifierFile:'/v',releaseCheck:true,draftRounds:1,draftRoundsThen:"design",fillWaitMs:0,projectsDefault:'active',retro:false,autofill:true,leadWaitMs:1_800_000,autopublish:true});
 expect(load(['--db=/x','--origin=https://x.test'],{KINETIC_HUB_RETRO:'on'}).config?.retro).toBe(true);
 expect(load(['--db=/x','--origin=https://x.test','--retro=sometimes']).errors[0]).toContain('--retro must be on or off');
 expect(load(['--db=/x','--origin=https://x.test','--release-check=false']).config?.releaseCheck).toBe(false);
 // Projects a newly installed App reaches: active (as before 1.3.0) or paused until an operator turns them on.
 expect(load(['--db=/x','--origin=https://x.test'],{KINETIC_HUB_PROJECTS_DEFAULT:'paused'}).config?.projectsDefault).toBe('paused');
 expect(load(['--db=/x','--origin=https://x.test','--projects-default=off']).errors[0]).toContain('--projects-default must be active or paused');
 expect(load(['--db=/x','--origin=https://x.test','--release-check=maybe']).errors[0]).toContain('must be true or false');
 expect(load(['--db=/x','--origin=https://x.test','--operator-verifier=short']).errors[0]).toContain('64 lowercase hex');
 expect(load(['--db=/x','--origin=https://x.test','--github-allow=a']).errors[0]).toContain('need --github-client-id');
 expect(load(['--db=/x','--origin=https://x.test','--github-app-id=Iv1','--github-app-key=/k']).errors[0]).toContain('numeric App ID');
 // Without a verifier setting the caller falls back to stdin.
 expect(load(['--db=/x','--origin=https://x.test']).config?.verifier).toBeUndefined();
});

test('web sign-in takes the app\'s client secret, inline or from a file, and operators are logins',()=>{
 const secret='0123456789abcdef0123456789abcdef01234567';
 const base=['--db=/x','--origin=https://x.test','--github-client-id=Iv23liEXAMPLE'];
 expect(load([...base,`--github-client-secret=${secret}`,'--operators=Alice, @bob']).config).toMatchObject({github:{clientSecret:secret},operators:new Set(['alice','bob'])});
 expect(load([...base,'--github-client-secret-file=/s'],{},{'/s':secret+'\n'}).config?.github?.clientSecret).toBe(secret);
 expect(load([...base,'--github-client-secret-file=/missing']).errors[0]).toContain('Cannot read --github-client-secret-file');
 expect(load([...base,'--github-client-secret=short']).errors[0]).toContain('does not look like one');
 expect(load([...base,`--github-client-secret=${secret}`,'--github-client-secret-file=/s'],{},{'/s':secret}).errors[0]).toContain('not both');
 expect(load(['--db=/x','--origin=https://x.test',`--github-client-secret=${secret}`]).errors[0]).toContain('needs --github-client-id');
 expect(load([...base,'--operators=not a login']).errors[0]).toContain('is not a GitHub login');
});
