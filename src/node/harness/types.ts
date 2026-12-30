import type {Effort,JournalEntry,Tier} from '../../shared/bus';

// A harness is one coding-agent CLI the node can run: how to start it headless with every
// permission granted (the container is the boundary), where it keeps its login, how the hub's MCP
// server is attached, and how its JSON event stream reads. The runner (agent-run.ts) does the rest
// the same way for every agent: workspace, journal, checkpoints, usage, quota, handoff.
export const AGENT_NAMES=['claude','codex','gemini','opencode'] as const;
export type AgentName=typeof AGENT_NAMES[number];
export const isAgentName=(v:unknown):v is AgentName=>typeof v==='string'&&(AGENT_NAMES as readonly string[]).includes(v);
// Effort: how hard the agent thinks, lowest first. The contributor's choice per agent (kinetic agents
// effort NAME LEVEL); unset, the CLI uses its own default and gets no option for it. A CLI takes
// only the levels in its harness's efforts; one without efforts has no such option and runs as it would.
// The levels are the bus's (shared/bus.ts), the same a role's effort takes (#84).
export {EFFORTS,isEffort,type Effort} from '../../shared/bus';
export type Usage={input_tokens:number,output_tokens:number,cost_usd?:number};
/** What the runner needs to know from one event, whatever the CLI's format. */
export type Signal=
 // A tool call started. kinetic: the hub's MCP tool it is (room_post, task_handoff, ...), if it is one.
 // subagent: it runs one whose own tool calls run the inbox hook without saying so (inbox.ts).
 |{kind:'tool',id?:string,name:string,kinetic?:string,input:Record<string,unknown>,subagent?:true}
 // output: what a completed tool returned to the model, from a CLI without a hook (delivery 'file') only.
 |{kind:'tool-result',id:string,error:boolean,output?:string}
 // A step ended in a way that may have changed files: time for a checkpoint.
 |{kind:'turn'}
 // The agent's final answer, or why it failed.
 |{kind:'final',text:string,error:boolean}
 // Out of quota; until is epoch ms, 0 when the CLI did not say.
 |{kind:'quota',until:number};
export type Parser={
 see(e:JournalEntry):Signal[],
 /** Called once the stream ended: anything the CLI only implies by stopping. */
 end?():Signal[],
 usage():Usage,
 /** The models the stream says the agent ran on, each with the tokens it used; empty when it does not say. */
 models():Record<string,number>,
};
export type Mcp={url:string,token:string};
// effort: passed only to a harness whose efforts include it (appliedEffort); null or absent leaves the command line as it was.
// hook: the inbox hook script (inbox.ts), for CLIs that run a command after each tool call.
export type LaunchInput={bin:string,dir:string,kinetic:string,home:string,mcp?:Mcp,model?:string|null,effort?:Effort|null,hook?:string,
 // session: go on with that session of the CLI (sleep.ts). keep: leave this one behind, so that a later run can.
 session?:string,keep?:boolean};
// The prompt always goes on stdin, so its size is not bound by the command line.
export type Launch={argv:string[],env:Record<string,string>};
export type AuthState='ready'|'signed-out'|'missing'|'unknown';
export type Harness={
 name:AgentName,
 label:string, // "Claude Code"
 bin:string, // the command
 package?:string, // npm package, installed when the contributor enables it; Claude Code is in the image
 /** Environment that keeps its config and login in `home` (~/.kinetic/NAME, the mounted volume). */
 env(home:string):Record<string,string>,
 /** Writes what the run needs (MCP config) and returns its command line. */
 launch(i:LaunchInput):Launch,
 parser(now:()=>Date):Parser,
 /** Signed in? `env` already has env(home). */
 status(bin:string,env:Record<string,string>,home:string):Promise<AuthState>,
 /** The interactive sign-in, run on the contributor's terminal, and what to tell them first. */
 login:{argv:(bin:string)=>string[],env?:Record<string,string>,help:string[]},
 /** The CLI's session an event names, for one that can go on with a session by its id later (launch, session); absent: it cannot. */
 session?(e:JournalEntry):string|null,
 /** What the CLI says once it is out of quota, for the contributor. */
 limit:string,
 /** How room messages reach the running agent: its own hook after each tool call, or the inbox file it is told to read. */
 delivery:'hook'|'file',
 /**
  * Models to offer when the contributor chooses one. Only a hint: any name the CLI accepts works
  * (kinetic agents model NAME MODEL). list is what to show when the CLI cannot be asked; ask, when
  * the CLI can list its models, asks it (signed in, its list follows the account).
  */
 models:{list:string[],ask?:(bin:string,env:Record<string,string>)=>Promise<string[]>},
 /**
  * The effort levels the CLI takes on its command line, lowest first; absent when it has no effort
  * option, and then launch ignores LaunchInput.effort (the node reports it unsupported, never applied).
  */
 efforts?:readonly Effort[],
 /** The effort the CLI runs at when given none (one of efforts): what an effort cap leaves a task without a setting at. */
 defaultEffort?:Effort,
 /**
  * A role's model tiers (shared/bus.ts TIERS) as this CLI's models, for a task whose role names one;
  * absent, or a tier missing, when there is no model the tier surely is: such an agent takes no task
  * that needs it. tierOf is the tier of a model the contributor named, null when it is not known.
  */
 tiers?:Partial<Record<Tier,string>>,
 tierOf?(model:string):Tier|null,
 /** The model the CLI uses when Kinetic names none, when its own config says (else null: the CLI decides). */
 configuredModel?(home:string):string|null,
};
export const MCP_TOKEN_ENV='KINETIC_MCP_TOKEN';
