import {test,expect,afterAll} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {offers,plan,capConflict,type Choice} from './run-plan';
import {agentChoice,readAgents,setAgent} from './agents';
import {appliedEffort,HARNESSES,type AgentName} from './harness';

// #84: what an agent runs a role's task with, within the contributor's caps.
const root=mkdtempSync(join(tmpdir(),'kinetic-run-plan-'));
afterAll(()=>rmSync(root,{recursive:true,force:true}));
const c=(over:Partial<Choice>={}):Choice=>({name:'claude',model:null,maxTier:null,maxEffort:null,...over});

test('an agent offers the tiers its CLI maps and the effort it takes, within its caps',()=>{
 expect(offers(c())).toEqual({tiers:['fast','standard','strong'],effort:'max'});
 expect(offers(c({maxTier:'standard',maxEffort:'medium'}))).toEqual({tiers:['fast','standard'],effort:'medium'});
 expect(offers(c({maxTier:'fast'}))).toEqual({tiers:['fast'],effort:'max'});
 // Codex takes efforts but Kinetic knows no tier of its models; Gemini CLI and OpenCode neither.
 expect(offers(c({name:'codex'}))).toEqual({tiers:[],effort:'max'});
 expect(offers(c({name:'gemini'}))).toEqual({tiers:[]});
 expect(offers(c({name:'opencode'}))).toEqual({tiers:[]});
});

test('unset: the role\'s tier and effort run exactly; no role setting runs as before',()=>{
 expect(plan(c(),{model:'strong',effort:'high'})).toEqual({ok:true,model:'opus',effort:'high',tier:'strong'});
 expect(plan(c(),{model:'fast'})).toEqual({ok:true,model:'haiku',effort:null,tier:'fast'});
 expect(plan(c(),{effort:'low'})).toEqual({ok:true,model:null,effort:'low'});
 expect(plan(c(),{})).toEqual({ok:true,model:null,effort:null});
 expect(plan(c(),undefined)).toEqual({ok:true,model:null,effort:null});
 expect(plan(c({model:'sonnet'}),undefined)).toEqual({ok:true,model:'sonnet',effort:null,tier:'standard'});
});

test('pinned: the contributor\'s default runs when it meets the role\'s floor, never below it',()=>{
 expect(plan(c({model:'claude-opus-5-5'}),{model:'standard'})).toEqual({ok:true,model:'claude-opus-5-5',effort:null,tier:'strong'});
 expect(plan(c({model:'fable'}),{model:'strong'})).toEqual({ok:true,model:'fable',effort:null,tier:'strong'});
 expect(plan(c({model:'haiku'}),{model:'strong'})).toEqual({ok:true,model:'opus',effort:null,tier:'strong'});
 // A default of a tier Kinetic cannot tell is not trusted to meet a floor: the role's model runs.
 expect(plan(c({model:'my-proxy-model'}),{model:'fast'})).toEqual({ok:true,model:'haiku',effort:null,tier:'fast'});
 // The default effort (#81's per-agent choice) likewise.
 expect(plan(c({effort:'max'}),{effort:'high'})).toEqual({ok:true,model:null,effort:'max'});
 expect(plan(c({effort:'low'}),{effort:'high'})).toEqual({ok:true,model:null,effort:'high'});
 expect(plan(c({effort:'medium'}),undefined)).toEqual({ok:true,model:null,effort:'medium'});
});

test('capped: nothing runs above the cap, a role above it is refused, an unconstrained task runs at the cap (its effort: the CLI\'s usual, when lower)',()=>{
 expect(plan(c({maxEffort:'max'}),undefined)).toEqual({ok:true,model:null,effort:'medium'});
 expect(plan(c({maxEffort:'low'}),undefined)).toEqual({ok:true,model:null,effort:'low'});
 expect(plan(c({name:'codex',maxEffort:'xhigh'}),undefined)).toEqual({ok:true,model:null,effort:'medium'});
 const capped=c({maxTier:'standard',maxEffort:'medium'});
 expect(plan(capped,{model:'strong'})).toMatchObject({ok:false,why:expect.stringContaining('capped at standard')});
 expect(plan(capped,{effort:'high'})).toMatchObject({ok:false,why:expect.stringContaining('capped at effort medium')});
 expect(plan(capped,{model:'standard',effort:'medium'})).toEqual({ok:true,model:'sonnet',effort:'medium',tier:'standard'});
 expect(plan(capped,{model:'fast',effort:'low'})).toEqual({ok:true,model:'haiku',effort:'low',tier:'fast'});
 expect(plan(capped,undefined)).toEqual({ok:true,model:'sonnet',effort:'medium',tier:'standard'});
 // A default within the cap still runs; the cap's own tier is the highest a default may be.
 expect(plan(c({model:'sonnet',maxTier:'standard'}),{model:'fast'})).toEqual({ok:true,model:'sonnet',effort:null,tier:'standard'});
 expect(plan(c({maxTier:'fast',model:'haiku'}),undefined)).toEqual({ok:true,model:'haiku',effort:null,tier:'fast'});
});

test('a CLI without tiers takes no tiered task; one without an effort option gets the effort, which is not applied',()=>{
 for(const name of ['codex','gemini','opencode'] as AgentName[])expect(plan(c({name}),{model:'fast'})).toMatchObject({ok:false,why:expect.stringContaining('no fast model')});
 expect(plan(c({name:'gemini'}),{effort:'high'})).toEqual({ok:true,model:null,effort:'high'});
 expect(appliedEffort('gemini','high')).toBeNull();
 expect(appliedEffort('opencode','high')).toBeNull();
 expect(appliedEffort('claude','high')).toBe('high');
 expect(appliedEffort('codex','xhigh')).toBe('xhigh');
 expect(appliedEffort('claude',null)).toBeNull();
});

test('defaults above a cap, and caps a CLI cannot keep to, are refused with a reason',()=>{
 expect(capConflict(c())).toBeNull();
 expect(capConflict(c({maxTier:'standard',model:'sonnet'}))).toBeNull();
 expect(capConflict(c({maxTier:'standard',model:'opus'}))).toContain('above the standard cap');
 expect(capConflict(c({maxTier:'standard',model:'my-proxy-model'}))).toContain('not known');
 expect(capConflict(c({maxEffort:'medium',effort:'high'}))).toContain('above the medium cap');
 expect(capConflict(c({maxEffort:'medium',effort:'low'}))).toBeNull();
 expect(capConflict(c({name:'codex',maxTier:'fast'}))).toContain('no fast model');
 expect(capConflict(c({name:'gemini',maxEffort:'low'}))).toContain('no effort option');
 expect(capConflict(c({name:'codex',maxEffort:'low'}))).toBeNull();
});

test('caps are kept per agent in node_agents, migrated in place, and an inconsistent change is refused unchanged',()=>{
 const db=new Database(join(root,'old.db'),{create:true});
 // A database from before: no off, max_tier or max_effort columns.
 db.run('CREATE TABLE node_agents(name TEXT PRIMARY KEY,enabled INTEGER NOT NULL DEFAULT 0,quota_until INTEGER,model TEXT)');
 db.run("INSERT INTO node_agents(name,enabled,model) VALUES('claude',1,'opus')");
 expect(agentChoice(db,'claude')).toMatchObject({enabled:true,model:'opus',maxTier:null,maxEffort:null});
 expect(()=>setAgent(db,'claude',{maxTier:'standard'})).toThrow('above the standard cap');
 expect(agentChoice(db,'claude').maxTier).toBeNull();
 setAgent(db,'claude',{model:null,maxTier:'standard',maxEffort:'high'});
 expect(agentChoice(db,'claude')).toMatchObject({model:null,maxTier:'standard',maxEffort:'high'});
 expect(()=>setAgent(db,'claude',{model:'opus'})).toThrow('above the standard cap');
 expect(agentChoice(db,'claude').model).toBeNull();
 expect(()=>setAgent(db,'gemini',{maxEffort:'low'})).toThrow('no effort option');
 // Other changes (quota, enabling) never trip on it.
 setAgent(db,'claude',{quotaUntil:5});setAgent(db,'claude',{enabled:false});
 expect(agentChoice(db,'claude')).toMatchObject({maxTier:'standard',maxEffort:'high',quotaUntil:5,enabled:false});
 // A ceiling written by a newer node that this one does not know is the lowest, never none.
 db.run("UPDATE node_agents SET max_tier='huge',max_effort='ultra' WHERE name='claude'");
 expect(agentChoice(db,'claude')).toMatchObject({maxTier:'fast',maxEffort:'low'});
 expect(readAgents(db).length).toBe(Object.keys(HARNESSES).length);
 db.close();
});

test('the CLI gets the effort on its own option only when it takes it; unset leaves the command line as it was',()=>{
 const dir=mkdtempSync(join(root,'launch-'));
 const argv=(name:AgentName,over:Record<string,unknown>)=>HARNESSES[name].launch({bin:name,home:join(dir,name),kinetic:dir,dir,...over} as never).argv;
 expect(argv('claude',{effort:'high'})).toEqual([...argv('claude',{}),'--effort','high']);
 expect(argv('claude',{effort:null})).toEqual(argv('claude',{}));
 expect(argv('claude',{model:'opus',effort:'max'}).slice(-4)).toEqual(['--model','opus','--effort','max']);
 const codex=argv('codex',{effort:'xhigh'});
 expect(codex.slice(-3)).toEqual(['-c','model_reasoning_effort="xhigh"','-']);
 for(const name of ['gemini','opencode'] as AgentName[])expect(argv(name,{effort:'high'})).toEqual(argv(name,{}));
});
