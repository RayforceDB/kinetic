import { isVersion } from './version';
import { isChoices, type Choice } from './choices';
import { isContext, isContextWhole, type ContextEntry, type ContextWhole } from './context';
export type { Choice } from './choices';
// The kinetic.bus.v1 contract between hub and nodes, operators and subscribers:
// JSON-RPC 2.0 over one WebSocket, one message per text frame. See ARCHITECTURE.md.
export const PROTOCOL = 'kinetic.bus.v1';
export const BUS_PATH = '/bus/v1';
// Signed by a node to prove its key: "kinetic.bus.v1\n" + the hub's nonce.
export const authMessage = (nonce: string) => `${PROTOCOL}\n${nonce}`;
// Bounds a message must respect; the hub closes a socket that sends more.
export const limits = Object.freeze({ frame: 4 * 1024 * 1024, entries: 200, patch: 2 * 1024 * 1024, output: 256 * 1024, prompt: 32 * 1024, agents: 32, instructions: 16 * 1024, watches: 64 });

// Legacy nodes require empty node.resources params but ignore extra envelope fields.
// A hub opts into each extended field per request; absence means exactly four fields.
export type ResourceOptions = { managed_temp?: true; cgroup_memory?: true };
export type Request = ResourceOptions & { jsonrpc: '2.0'; id: number | string; method: string; params?: unknown };
export type Notification = { jsonrpc: '2.0'; method: string; params?: unknown };
export type Response = { jsonrpc: '2.0'; id: number | string; result?: unknown; error?: { code: number; message: string; data?: unknown } };
export type Message = Request | Notification | Response;

// JSON-RPC error codes: the standard ones, then Kinetic's.
export const codes = Object.freeze({ parse: -32700, invalid: -32600, method: -32601, params: -32602, internal: -32603, unauthorized: 4001, denied: 4003, stale: 4009, busy: 4029 });

export type Kind = 'pr' | 'issue';
// What a task's role asks its run for (#84). model: a tier, not a model name, since one role runs on any
// CLI; each harness maps it to its own model (Claude Code: haiku, sonnet, opus). effort: how hard the
// agent thinks, lowest first, passed to the CLI's own option where it has one. Both are floors: the hub
// gives the task only to a node with an agent that will run at least that (AgentDetail tiers, effort),
// and the node runs at least that, never above what its contributor capped. Older hubs send neither.
export const TIERS = ['fast', 'standard', 'strong'] as const;
export type Tier = typeof TIERS[number];
export const isTier = (v: unknown): v is Tier => typeof v === 'string' && (TIERS as readonly string[]).includes(v);
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = typeof EFFORTS[number];
export const isEffort = (v: unknown): v is Effort => typeof v === 'string' && (EFFORTS as readonly string[]).includes(v);
// Lowest first: rank(a) <= rank(b) when a is at most b.
export const tierRank = (t: Tier) => TIERS.indexOf(t);
export const effortRank = (e: Effort) => EFFORTS.indexOf(e);
export type RunNeeds = { model?: Tier; effort?: Effort };
// kind (1.6.0): whether the role's tasks change the code (writes) or only report (reads), as the hub
// decides it (catalog.ts, kindOf); the node words the end of the prompt by it. Older hubs leave it out.
export type Role = { name: string; prompt: string; kind?: 'reads' | 'writes' } & RunNeeds;
export type JournalEntry = Record<string, unknown>; // one stream-json event from the agent

// latest (optional): the newest Kinetic release the hub knows of; a node older than it updates
// itself when its owner allows (README, Updates). Hubs before 1.0.4 do not send it.
export type Hello = { protocol: typeof PROTOCOL; nonce: string; now: number; latest?: string };
// Hub to node, later: the hub learned of a newer release while the node was connected.
export type HubLatest = { latest: string };
// Hub to node: an operator asked this node to update to latest. It drains first (finishes what runs,
// takes nothing new) and updates only when its owner allows remote updates (automatic updates on).
export type NodeUpdate = { latest: string; by?: string };
// What a node says of its own updates in ready: mode, whether it updates by itself (auto) or only
// when its owner runs kinetic update (off); updater, whether the host's updater is attached (it is
// what replaces the container); state, current, an update is available, draining (taking no new
// work before it updates), or updating (the host is replacing it); to, the version it goes to.
export type UpdateMode = 'auto' | 'off';
export type UpdateState = { mode: UpdateMode; updater: boolean; state: 'current' | 'available' | 'draining' | 'updating'; to?: string };
// session: a signed-in board's per-session token (the CSRF token /auth/session returns); the
// session itself comes from the HttpOnly cookie on the WebSocket upgrade, from the hub's own origin.
export type Auth = { device: string; signature: string } | { token: string } | { session: string };
// What a node tells its hub on every change of what it may take. Past agents and projects, all
// optional (the board's Nodes view shows them to operators and the node's owner): name, the computer's
// name; version, of kinetic; limit, the agents it runs at most; paused and reason, why it takes less
// than limit now (paused, outside active hours, daily cap, out of quota, ...); agents_detail, each
// coding-agent CLI with its state (until: when out of quota, epoch ms, 0 for until resumed), how
// many tasks it runs now, and the model the contributor chose for it ('default': the CLI decides).
// tiers: the model tiers it runs a role's task on, lowest first, within its contributor's cap; nodes
// that do not know of tiers do not say, and get no task whose role sets model or effort. effort: the highest effort it
// runs with (its contributor's cap, else its CLI's highest); absent beside tiers, its CLI has no effort
// option, so a role's effort is not applied there (and the run reports it unsupported).
// max: the most tasks it runs at once, when its contributor gave it a limit of its own below the node's;
// a hub sends a task only such an agent can run only while running is below it. Older nodes do not say.
export type AgentState = 'ready' | 'quota' | 'disabled' | 'missing' | 'signed-out';
export type AgentDetail = { name: string; state: AgentState; until?: number; running?: number; max?: number; model?: string; tiers?: Tier[]; effort?: Effort };
// Whether an agent a node reported runs a task that needs this: a role without model or effort needs
// nothing; otherwise the agent must say its tiers (a node that knows of them), offer the tier, and run
// the effort unless its CLI has no effort option.
// (Takes what a hub kept of an older ready too: anything else in tiers or effort meets nothing.)
export type Offer = { state?: unknown; tiers?: unknown; effort?: unknown; running?: unknown; max?: unknown };
// Whether an agent a node reported has room for one more task under a limit of its own (max), if it gave one.
const hasRoom = (a: Offer): boolean => typeof a.max !== 'number' || (typeof a.running === 'number' ? a.running : 0) < a.max;
// A value this hub does not know (a newer node's tier or effort) is kept out of the match, never trusted.
export const meets = (a: Offer, need: RunNeeds | null | undefined): boolean =>
  !need || (!need.model && !need.effort) || (Array.isArray(a.tiers)
    && (!need.model || a.tiers.includes(need.model))
    && (!need.effort || a.effort === undefined || (isEffort(a.effort) && effortRank(need.effort) <= effortRank(a.effort))));
// Whether a node's ready agents_detail has a ready agent that meets it.
export const runsNeeds = (agents: readonly Offer[] | null | undefined, need: RunNeeds | null | undefined): boolean =>
  !need || (!need.model && !need.effort) || (agents ?? []).some(a => a.state === 'ready' && meets(a, need));
// Whether it has such an agent with room now: one at a limit of its own (max) takes no task only it can run.
export const runsNeedsNow = (agents: readonly Offer[] | null | undefined, need: RunNeeds | null | undefined): boolean =>
  !need || (!need.model && !need.effort) || (agents ?? []).some(a => a.state === 'ready' && hasRoom(a) && meets(a, need));
// A task that needs a model tier or effort, just sent to a node: the agent that will run it, as the node chooses
// (the least busy of those that run it with room), counts it as running until the node's next ready says so itself.
const runningOf = (a: Offer): number => (typeof a.running === 'number' ? a.running : 0);
export const claim = (agents: readonly Offer[] | null | undefined, need: RunNeeds | null | undefined): void => {
  if (!need || (!need.model && !need.effort)) return;
  const a = (agents ?? []).filter(a => a.state === 'ready' && hasRoom(a) && meets(a, need)).sort((x, y) => runningOf(x) - runningOf(y))[0];
  if (a) a.running = runningOf(a) + 1;
};
// tools: the build toolchains its agents can run, by command, with the version each reports
// (python3, gcc, make, cargo, go, node, ...; see TOOLS), and the Debian packages its agents added
// (kinetic-install), as pkg:NAME. A task that requires one goes only to a node that has it
// (REQUIREMENTS); a node that does not say has none.
// machine: which computer it runs on, the same across restarts, updates and reinstalls (a new key):
// SHA-256 hex of its owner's login and its host's name (machineId), never the name itself. A hub
// takes a node that reports the machine of an offline node of the same owner as its replacement.
// drafts: the node reviews Kinetic's drafts (TaskAssign draft.patch, 1.2.0); a node that does not say is
// given no task that reviews a draft, since it would take the draft's changes for its own.
// context: the node renders TaskAssign.context and scope itself (1.5.0); for a node that does not say,
// the hub appends them to the instructions as text.
// context_whole: the node also renders TaskAssign.context_whole, cut messages of context given whole; a node that does not
// say gets their excerpts and pointers only.
// recover: the node opts into one interrupted review of a draft's current revision and nothing else (HUB.md, A node for
// one interrupted review; #413). The hub binds the node's key to it at the first ready that says it, for good: it gives
// this node that task only, and only while task, role, base (the ref the review starts from), revision and digest
// (SHA-256 hex of the revision's patch) all hold and its GitHub account is none of the draft's writers'.
export type Recover = { task: string; role: string; base: string; revision: number; digest: string };
export type Ready = { agents: number; projects: 'all' | string[]; name?: string; version?: string; limit?: number; paused?: boolean; reason?: string; agents_detail?: AgentDetail[]; tools?: Tools; update?: UpdateState; machine?: string; drafts?: boolean; context?: boolean; context_whole?: boolean; project_work?: boolean; recover?: Recover };
export const isRecover = (v: unknown): v is Recover => isObj(v) && Object.keys(v).length === 5 && typeof v.task === 'string' && /^[1-9][0-9]{0,14}$/.test(v.task)
  && isRoleName(v.role) && typeof v.base === 'string' && /^[0-9A-Za-z._\/-]{1,256}$/.test(v.base) && pos(v.revision) && typeof v.digest === 'string' && /^[0-9a-f]{64}$/.test(v.digest);
export const isMachine = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
export type Tools = Record<string, string>;
// The commands a node looks for and reports in ready's tools.
export const TOOLS: readonly string[] = ['python3', 'pip', 'uv', 'pipx', 'gcc', 'g++', 'clang', 'clang++', 'make', 'cmake', 'ninja', 'meson', 'gdb', 'valgrind',
  'cargo', 'rustc', 'go', 'node', 'npm', 'bun', 'zig', 'java', 'javac', 'sqlite3', 'mise'];
// What a task may require (item_give, task_instruct, a role, task_spawn), and which reported tools
// satisfy each: any one of them. cc: a C compiler; cxx: a C++ compiler. Past these, pkg:NAME is a
// Debian package an agent added on the node with kinetic-install. macos is a node on macOS itself
// (kinetic mac): it takes only the tasks that require it, every other task is for Linux.
export const REQUIREMENTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  python: ['python3'], cc: ['gcc', 'clang'], cxx: ['g++', 'clang++'], make: ['make'], cmake: ['cmake'], rust: ['cargo'], go: ['go'],
  ninja: ['ninja'], meson: ['meson'], gdb: ['gdb'], valgrind: ['valgrind'],
  node: ['node'], npm: ['npm'], bun: ['bun'], java: ['javac'], zig: ['zig'], uv: ['uv'], sqlite: ['sqlite3'], mise: ['mise'],
  macos: ['macos'],
});
const isPackage = (v: string) => /^pkg:[a-z0-9][a-z0-9+.-]{0,62}$/.test(v);
const satisfiers = (r: string): readonly string[] => REQUIREMENTS[r] ?? (isPackage(r) ? [r] : []);
export const isRequirement = (v: unknown): v is string => typeof v === 'string' && (Object.hasOwn(REQUIREMENTS, v) || isPackage(v));
// At most 8 requirements, each from REQUIREMENTS, no repeats.
export const isRequires = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 8 && v.every(isRequirement) && new Set(v).size === v.length;
// Which requirements a node's tools satisfy, and the requirements of a list they leave unmet.
export const provides = (tools: Tools | null | undefined): string[] => Object.keys(REQUIREMENTS).filter(r => REQUIREMENTS[r]!.some(t => !!tools && Object.hasOwn(tools, t)));
export const unmet = (tools: Tools | null | undefined, requires: readonly string[] | null | undefined): string[] => [
  ...(requires ?? []).filter(r => !satisfiers(r).some(t => !!tools && Object.hasOwn(tools, t))), ...onMacos(tools) && !requires?.includes('macos') ? ['linux'] : []];
export const onMacos = (tools: Tools | null | undefined): boolean => !!tools && Object.hasOwn(tools, 'macos');
// Work whose title says it is about macOS.
export const aboutMacos = (title: string): boolean => /\b(mac ?os|os ?x|darwin|apple silicon)\b/i.test(title);
const isTools = (v: unknown): v is Tools => isObj(v) && Object.keys(v).length <= 64
  && Object.entries(v).every(([k, x]) => (/^[a-z][a-z0-9+._-]{0,31}$/.test(k) || isPackage(k)) && typeof x === 'string' && x.length <= 64);
// The board's Nodes view: operators see every node, a signed-in person their own. Operators hold a
// node (it takes no new work) and release what it runs (back to the queue, with its work).
export type NodeRef = { pin: string };
export type NodeHold = { pin: string; hold: boolean };
// nodes.clean: what earlier attempts left on the nodes (pins, else all online), and with apply its removal.
export type NodesClean = { pins?: string[]; apply?: boolean };
// nodes.list: replaced (default false) also lists nodes replaced by a reinstall or forgotten.
export type NodesList = { replaced?: boolean };
// node.forget (board to hub, the node's owner or an operator): hide an offline node for good; its
// open attempts go back to the queue, its history and credit stay. It shows again if it reconnects.
// node.update (board to hub, operators): ask a node to update to the latest release.
// agent (optional, on journal, usage and done): the coding-agent CLI the node ran the attempt with,
// such as claude, codex, gemini or opencode. The hub records it on the attempt; nothing depends on it.
export type TaskJournal = { task: string; attempt: number; n: number; entries: JournalEntry[]; agent?: string };
// omitted (optional, #225): untracked nested Git repositories the patch leaves out (their files, and the gitlink git
// would add), as paths for a message: escaped and cut (omittedLimits), at most omittedLimits.paths of them. Absent:
// the capture is complete. An older hub ignores the field.
export type TaskCheckpoint = { task: string; attempt: number; n: number; patch: string; omitted?: string[] };
// paths and path bound what is sent and kept, text the characters of paths one message shows.
export const omittedLimits = Object.freeze({ paths: 20, path: 256, text: 1200 });
// checks (1.13.0): a writer's own CHECK commands, as its node ran them on a clean checkout (checks.ts). Older hubs ignore the field.
export type TaskDone = { task: string; attempt: number; output: string; patch: string; usage?: Omit<TaskUsage, 'task' | 'attempt' | 'agent'>; agent?: string; checks?: unknown };
export type YieldReason = 'paused' | 'limit' | 'quota' | 'stopped';
export type TaskYield = { task: string; attempt: number; reason: YieldReason };
// incomplete (optional, #225): the attempt finished, and its result was refused because the work it started from
// lacks what an earlier capture left out (TaskAssign.omitted). Another attempt would end the same way, so the hub
// gives the task to nobody else by itself. An older hub ignores the field.
// stage (optional, #380): 'checkout' when the node could not clone the repository, get or resolve the ref, or check it
// out, so the agent never ran. The hub waits before it gives the task to that node again. An older hub ignores the field,
// and a failure without it is any other.
export type TaskFail = { task: string; attempt: number; reason: string; incomplete?: true; stage?: 'checkout' };
/** A round before a writer's on its draft (1.13.7): the task that made that revision, what its agent reported and said in its
 * room, and its journal, long outputs cut; left_out counts the entries missing at its start. */
export type EarlierRound = { task: string; revision: number; agent?: string; report: string; notes: string[]; journal: JournalEntry[]; left_out: number };
const isEarlier = (e: unknown): e is EarlierRound => isObj(e) && str(e.task, 128) && pos(e.revision) && (e.agent === undefined || str(e.agent, 64))
  && typeof e.report === 'string' && Array.isArray(e.notes) && e.notes.every(n => typeof n === 'string') && Array.isArray(e.journal) && e.journal.every(isObj) && nat(e.left_out);
export type TaskAssign = {
  confirm_checkout?: true;
  task: string; attempt: number; role: Role;
  repo: string; kind: Kind; number: number; ref: string; base?: string; title: string; body?: string;
  journal: JournalEntry[]; patch: string;
  // The hub's MCP endpoint and a token scoped to this attempt: rooms and task notes for the agent.
  mcp?: { url: string; token: string };
  // Set when this task was spawned by another agent's task.
  parent?: string;
  // What the coordinator (the lead or an operator) asks of this one task, past its role's prompt:
  // scope, branch, head, what to avoid, when it is done. Private: never posted on GitHub.
  instructions?: string;
  // Kinetic's draft for the issue (1.2.0): work on an issue is iterated inside Kinetic before GitHub sees
  // it. revision: the draft revision the task starts from (a writer: its changes are in patch, as a
  // previous agent's are, and the task's result becomes the next revision) or reviews. patch, only
  // for a task that reviews the revision: the node applies it on ref and commits it before the agent
  // starts, so the task's own patch is only what it changes itself. Sent only to nodes that say drafts
  // in ready; older nodes ignore the field.
  draft?: { revision: number; patch?: string };
  // The room the task's agent talks in: its item's room (#OWNER/REPO/N), or #task/ID for a subtask
  // and for tasks that had their own thread before 1.2.0. Older hubs leave it out: #task/ID.
  room?: string;
  // The coding-agent CLI that wrote the draft revision a writer continues (1.2.0): the node runs the task
  // with it when it is ready there, else chooses as usual. Older nodes ignore the field.
  prefer_agent?: string;
  // Referenced work the coordinator attached (1.5.0, context.ts): tasks, room messages and items its
  // instructions mention, each resolved to an excerpt. Sent only to nodes that say context in ready;
  // older nodes get the same text appended to instructions.
  context?: ContextEntry[];
  // Cut room messages of context given whole, each with its entry's ref and digest, within the context's budget
  // (context.ts). Sent with context only to nodes that say context_whole in ready, never to the focused internal reads.
  context_whole?: ContextWhole[];
  // How much of the issue the task is meant to do, as the coordinator said with item_give (1.5.0):
  // partial (its pull request will not close the issue) or fix. Sent with context, under the same rule.
  scope?: 'partial' | 'fix';
  // Paths an earlier attempt's checkpoint left out (#225): the patch is partial, so the node refuses to report
  // this attempt done. The hub says so in instructions too, for older nodes, and refuses their task.done.
  omitted?: string[];
  // The rounds before a writer's on its draft, oldest first (hub: earlier.ts). A review has none. Older nodes ignore the field.
  earlier?: EarlierRound[];
  // The task whose agent this round is for (1.13.7): the writer of the revision it continues, or who reviewed the draft before, when
  // that ran on this node. The node goes on with that agent's session if it still has it (node: sleep.ts), else starts afresh.
  resume?: string;
  // For a writer: the reviews that asked for changes, as messages of the room to answer point by point.
  reviews?: { room: string; seq: number; task: string }[];
};
export type TaskCancel = { task: string; attempt: number; reason: string };
// A read a board shows now: id is the board's own name for it, method and params are what it asked with.
export type Watched = { id: number; method: string; params?: Record<string, unknown> };
export type Subscribe = { topics: string[]; since?: number };
export type Event = { seq: number; ts: number; type: string; subject: string; data: unknown };
// decision: a decision a person or the lead recorded (rooms.ts); it is kept, and the lead reads them in its playbook.
export type MessageKind = 'message' | 'question' | 'answer' | 'note' | 'approval.request' | 'approval.reply' | 'decision';
/** Which task cards a board view asks for (work.list): live ones, those ended in the last week, a project's, an item's, or by id. */
/** The lead opened a session (lead.started): when, and the hub's version whose tools it got. */
export type LeadStarted = { at: number; hub?: string; standalone?: true; resumed?: boolean };
/** Whether the lead can think now, as its kit sees it (lead.status): unavailable when its model's provider fails
 * (a limit, a key, an outage), with why in a few words and when it is tried again. Never what the provider said:
 * it may name an account or part of a key; a field the kit adds beyond these is dropped (bus-server.ts). */
export type LeadStatus = { state: 'ok' | 'unavailable'; reason?: string; retry_at?: number | null; since?: number };
/** The messages somebody waits on that the lead's turn now deals with (lead.turn), as its kit tells; none: the turn is over. */
export type LeadTurn = { messages: number[] };
export type WorkQuery = { live?: boolean; recent?: boolean; repo?: string; number?: number; ids?: number[]; limit?: number };
export const MESSAGE_KINDS: readonly MessageKind[] = ['message', 'question', 'answer', 'note', 'approval.request', 'approval.reply', 'decision'];
// @lead (the coordinating agent: a role any lead token fills; its token's name is display only, never
// an address), @LOGIN (a person), @agent:TASK (the agent working on TASK), and two addresses that mean
// people by what they do: @operators (every operator of the hub) and @maintainers (the maintainers
// of the room's project). Those three are not logins. @brain, the lead's name before 1.2.0, still
// reaches the lead in 1.2 (the hub suggests @lead where it is used).
export const OPERATORS = 'operators', MAINTAINERS = 'maintainers', LEAD = 'lead';
export const LEAD_ADDRESSES: readonly string[] = [LEAD, 'brain'];
/** Who the lead consults before a person (HUB.md, The advisor): an address, not a login, and no person. */
export const ADVISOR = 'advisor';
export const isAdvisorAddress = (v: unknown): boolean => typeof v === 'string' && v.toLowerCase() === ADVISOR;
/** An address that means no person: the lead, the advisor or an agent. */
export const isNoPerson = (v: unknown): boolean => isLeadAddress(v) || isAdvisorAddress(v) || (typeof v === 'string' && v.startsWith('agent:'));
export const isLeadAddress = (v: unknown): boolean => typeof v === 'string' && LEAD_ADDRESSES.includes(v.toLowerCase());
export const isMention = (v: unknown): v is string => typeof v === 'string' && /^([A-Za-z0-9-]{1,39}|agent:[A-Za-z0-9._-]{1,128})$/.test(v);
// choice (1.4): an answer that picks one of the question's options, by its label; text may then be
// left out (the hub writes the label) or add to it.
// task (1.4): in an item's room, the topic a person or the lead posts into: a task on that item.
export type RoomPost = { room: string; text: string; kind?: MessageKind; mentions?: string[]; reply_to?: number; decision?: 'approve' | 'deny'; choice?: string; task?: string };
// Asking a person (ARCHITECTURE.md, Rooms): a question addressed to who (a login, operators or
// maintainers), with options to pick from if given: {label, detail?, recommended?} (at most one
// recommended), or labels alone as before 1.4. task: the live task that waits on the answer
// (the lead asking on a task's behalf); it waits as on an approval and the answer resumes it.
export type RoomAsk = { room: string; who: string; text: string; options?: (string | Choice)[]; task?: string };
// "Needs you": what waits on the signed-in person; dismiss takes one entry (by its message seq) off their list.
/** later: put a question aside for a day (it comes back while nobody answers it); without it, off the list for good. */
export type NeedsDismiss = { seq: number; later?: boolean };
// models (optional): the models the agent actually ran on in this attempt so far, each with the tokens
// (input and output) it used, as the CLI reports them; the model the contributor chose when the CLI
// does not say. Cumulative, like the totals.
// tier, effort, effort_unsupported (optional, from nodes that know of tiers): what the node ran the attempt with: tier,
// the tier of the model it ran (absent: not known, such as the CLI's own default); effort, the effort level passed to the CLI;
// effort_unsupported, an effort the role or contributor asked for that the CLI has no option for, so it
// was not applied. Never both effort and effort_unsupported.
export type TaskUsage = { task: string; attempt: number; input_tokens: number; output_tokens: number; cost_usd?: number; agent?: string; models?: Models; tier?: Tier; effort?: Effort; effort_unsupported?: Effort };
export type Models = Record<string, number>;
// Agents dividing and passing work (MCP tools on an attempt token; see ARCHITECTURE.md).
export const spawnLimits = Object.freeze({ depth: 3, children: 8 });
// requires (optional): what the subtask needs on its node (REQUIREMENTS); omitted, its role's.
// model, effort (optional): more than its role asks for, for this subtask (never less: a cheaper run is a
// cheaper role); omitted, its role's.
export type TaskSpawn = { role: string; title: string; prompt: string; budget_tokens?: number; requires?: string[]; model?: Tier; effort?: Effort };
export type TaskHandoff = { to: 'queue' | `agent:${string}`; note: string };
// last: only the newest N messages (after since, when given).
export type RoomRead = { room: string; since?: number; last?: number };
// The board's reads: one task with what the caller may see of it, and recent messages by one person.
export type TaskGet = { task: string };
export type MessagesBy = { login: string; limit?: number };
// The board's roles: anyone reads them; operators define and remove them. base is the version the
// editor started from (0 for a new role): a change made meanwhile is refused as stale.
// project: the repository a role belongs to (OWNER/NAME); omitted, the hub-wide role.
// requires: what its tasks need on a node by default (REQUIREMENTS); omitted, kept as it was.
// model, effort: the tier and effort its tasks run with at least (Tier, Effort); omitted, kept as they
// were; null clears one.
export type RoleName = { name: string; project?: string };
export type RoleDefine = { name: string; prompt: string; base?: number; project?: string; requires?: string[]; model?: Tier | null; effort?: Effort | null };
// A project's open issues and pull requests; maintainers and operators give one to agents (the hub opens the task) or withdraw it (cancels its live tasks).
export type ProjectItemsQuery = { repo: string };
// The board: the pull requests Kinetic has a part in (all, or one project's), one pull request's status, and metrics.
export type ProjectPrs = { repo?: string; state?: 'open' | 'all' };
export type PrRef = { repo: string; number: number };
/** Hold a pull request's merge on the hub (HUB.md, Holding a merge): why it waits. */
export type PrHold = { repo: string; number: number; why: string };
export type MetricsQuery = { repo?: string; since?: number };
export type ProjectGive = { repo: string; number: number; role?: string };
export type ProjectWithdraw = { repo: string; number: number };
// An operator turns a project on or off (HUB.md, Projects on and off).
export type PrRepo = { repo: string };
export type ProjectSet = { repo: string; active: boolean };
/** The built-in pipeline's settings of a project (settings.ts): read by operators and maintainers, changed by operators. */
export type ProjectConfigure = { repo: string; work?: 'auto' | 'given'; autopublish?: 'on' | 'off'; automerge?: 'off' | 'kinetic'; review_delivery?: 'comment' | 'request_changes' | 'off'; lead_merges_people_prs?: 'on' | 'off'; lead_merges_own_prs?: 'on' | 'off'; importance?: 'low' | 'normal' | 'high'; audit?: 'on' | 'off'; readiness?: 'on' | 'off'; rules?: Record<string, 'on' | 'off'> };
// Findings and recommendations on the board (HUB.md, Findings; Retrospective).
export type FindingsQuery = { repo?: string; state?: 'open' | 'filed' | 'dismissed' | 'merged' | 'all' };
export type FindingAct = { id: number; why?: string };
export type FindingMerge = { id: number; into: number };
export type RecommendationsQuery = { repo?: string; state?: 'open' | 'adopted' | 'dismissed' | 'merged' | 'all' };
export type RecommendationDecide = { id: number; state: 'adopted' | 'dismissed' | 'open' | 'merged'; note?: string; into?: number };
// The lead's notes on the board (HUB.md, The lead's memory): operators only.
export type MemoryQuery = { query?: string; at?: string; topic?: string; repo?: string };
export type MemoryKeep = { title: string; text: string; repo?: string | null; id?: number; topics?: string[]; about?: string[] };
export type MemoryForget = { id: number; why?: string };
// Who a question may be put to: a person's login, operators or maintainers (not the lead or an agent).
export const isAddress = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9-]{1,39}$/.test(v) && !isLeadAddress(v);
export const isRoom = (v: unknown): v is string => typeof v === 'string' && /^#[A-Za-z0-9._/-]{1,140}$/.test(v);
// Live delivery (ARCHITECTURE.md, Rooms). Hub to node: a room message for a running agent, one that
// mentions @agent:TASK, answers something the agent said, or was written in its task thread by a
// person or the lead. The node puts it in front of the agent at its next step.
export type RoomDelivery = { task: string; attempt: number; seq: number; room: string; from: Record<string, unknown>; kind: MessageKind; text: string; reply_to?: number };
// Node to hub: how far a delivered message got. delivered: in the agent's inbox; read: shown to the agent.
export type DeliveryState = 'delivered' | 'read';
export type RoomDelivered = { task: string; attempt: number; seq: number; state: DeliveryState };
// The board: a signed-in person has read a room up to seq.
export type RoomSeen = { room: string; seq: number };
// The board's composer, before sending: who a message like this would reach (the working agents and
// whether the lead answers). Nothing is posted.
export type RoomRoute = { room: string; text?: string; kind?: MessageKind; mentions?: string[]; reply_to?: number; task?: string };
// The lead on the wire (ARCHITECTURE.md, Rooms). A room.message's from.kind for what the lead (or an
// operator's token, or the hub itself) said, and its for when the lead is the one expected to answer
// it. 1.2 still writes 'brain', the name before the lead, so that 1.1 nodes and lead kits read it as
// they did; readers accept 'lead' as well (isLeadKind), so a later release can write 'lead'.
export const LEAD_WIRE = 'brain';
export const isLeadKind = (v: unknown): boolean => v === 'lead' || v === 'brain';
/** @deprecated The wire value of for; LEAD_WIRE. */
export const FOR_BRAIN = LEAD_WIRE;

// Methods each side may call, with their params.
export type NodeToHub = {
  auth: Auth; ready: Ready; 'node.ping': Record<string, never>; subscribe: Subscribe; watch: { reads: Watched[] }; snapshot: Record<string, never>;
  'task.journal': TaskJournal; 'task.checkpoint': TaskCheckpoint; 'task.done': TaskDone; 'task.yield': TaskYield; 'task.fail': TaskFail; 'task.checked_out': {task:string;attempt:number};
  'room.post': RoomPost; 'room.read': RoomRead; 'task.usage': TaskUsage;
  'task.get': TaskGet; 'messages.by': MessagesBy;
  'project.items': ProjectItemsQuery; 'project.give': ProjectGive; 'project.withdraw': ProjectWithdraw; 'project.set': ProjectSet; 'project.settings': PrRepo; 'project.configure': ProjectConfigure; 'project.backlog': PrRepo; 'hub.backlog': Record<string, never>;
  'project.prs': ProjectPrs; 'pr.status': PrRef; 'pr.held': PrRef; 'pr.hold': PrHold; 'pr.release': PrRef; metrics: MetricsQuery;
  'draft.migration': PrRef; 'draft.migration_preview': DraftRetire; 'draft.migration_correct': DraftRetireConfirm;
  'draft.successor': PrRef; 'draft.successor_acknowledge': DraftSuccessorAck;
  'hub.update.status': Record<string, never>; 'hub.update': Record<string, never>;
  'roles.list': Record<string, never>; 'role.history': RoleName; 'role.define': RoleDefine; 'role.remove': RoleName;
  'room.delivered': RoomDelivered; 'room.seen': RoomSeen; 'room.route': RoomRoute; 'room.ask': RoomAsk;
  'needs.list': Record<string, never>; 'needs.dismiss': NeedsDismiss; 'decisions.list': { room?: string }; 'advisor.list': Record<string, never>; 'plans.list': { repo: string; number: number }; 'work.list': WorkQuery; 'work.counts': Record<string, never>; 'rooms.list': Record<string, never>; 'lead.status': LeadStatus; 'lead.view': Record<string, never>; 'lead.started': LeadStarted; 'lead.turn': LeadTurn; 'room.typing': { room: string }; 'lead.restart': { now?: boolean }; 'push.key': Record<string, never>; 'push.subscribe': { endpoint: string; keys: { p256dh: string; auth: string } }; 'push.unsubscribe': { endpoint: string };
  'findings.list': FindingsQuery; 'finding.file': FindingAct; 'finding.dismiss': FindingAct; 'finding.reopen': FindingAct; 'finding.merge': FindingMerge;
  'recommendations.list': RecommendationsQuery; 'recommendation.decide': RecommendationDecide;
  'memory.list': MemoryQuery; 'memory.keep': MemoryKeep; 'memory.forget': MemoryForget;
  'nodes.list': NodesList; 'node.get': NodeRef; 'node.hold': NodeHold; 'nodes.clean': NodesClean; 'node.release': NodeRef; 'node.update': NodeRef; 'node.forget': NodeRef;
};
export type HubToNode = { hello: Hello; 'task.assign': TaskAssign; 'task.cancel': TaskCancel; event: Event; 'room.message': RoomDelivery; 'hub.latest': HubLatest; 'node.update': NodeUpdate };

// The board's correction of a draft's report migration lines (#146): retire lines of its revisions, each by its pins,
// in favour of one line of the latest revision (revision), shown before it is recorded; the confirmation carries the
// preview's fingerprint and why.
export type MigrationPin = { revision: number; index: number; digest: string };
export type DraftRetire = { repo: string; number: number; revision: number; retire: MigrationPin[]; successor: { index: number; digest: string } };
export type DraftRetireConfirm = DraftRetire & { fingerprint: string; why: string };
// The board's acknowledgment of one metadata-only commit on a published draft's branch (#166): the preview's pins (the
// latest revision, the head Kinetic last wrote and the commit on it), its fingerprint and why.
export type DraftSuccessorAck = { repo: string; number: number; revision: number; parent: string; child: string; fingerprint: string; why: string };
const isSha = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{40}$/.test(v);
const isDigest = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const isRetire = (p: Record<string, unknown>) => isRepo(p.repo) && pos(p.number) && pos(p.revision)
  && Array.isArray(p.retire) && p.retire.length >= 1 && p.retire.length <= 10
  && p.retire.every(r => isObj(r) && pos(r.revision) && pos(r.index) && isDigest(r.digest) && Object.keys(r).length === 3)
  && isObj(p.successor) && pos(p.successor.index) && isDigest(p.successor.digest) && Object.keys(p.successor).length === 2;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, max = 1024) => typeof v === 'string' && v.length > 0 && v.length <= max;
const text = (v: unknown, max: number) => typeof v === 'string' && Buffer.byteLength(v, 'utf8') <= max;
const nat = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0;
const pos = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 1;
export const isRepo = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(v);
export const isRoleName = (v: unknown): v is string => typeof v === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(v);
export const isAgent = (v: unknown): v is string => typeof v === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(v);
const agent = (p: Record<string, unknown>) => p.agent === undefined || isAgent(p.agent);
// A model's name as CLIs spell it: claude-opus-5-5, gpt-6-luna, gemini-2.5-pro, opencode/big-pickle, claude-opus-5-5[1m].
export const isModel = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9._:/@\[\]-]{1,120}$/.test(v);
export const isModels = (v: unknown): v is Models => isObj(v) && Object.keys(v).length <= 16 && Object.entries(v).every(([k, n]) => isModel(k) && nat(n));
// The model that did most of the work: the one with the most tokens (the first named on a tie).
export const mainModel = (m: Models | null | undefined): string | null => {
  let best: string | null = null;
  for (const [k, n] of Object.entries(m ?? {})) if (best === null || n > m![best]!) best = k;
  return best;
};
const UPDATE_STATES: readonly string[] = ['current', 'available', 'draining', 'updating'];
const isUpdate = (v: unknown): v is UpdateState => isObj(v) && (v.mode === 'auto' || v.mode === 'off') && typeof v.updater === 'boolean'
  && UPDATE_STATES.includes(v.state as string) && (v.to === undefined || isVersion(v.to));
const AGENT_STATES: readonly string[] = ['ready', 'quota', 'disabled', 'missing', 'signed-out'];
const isAgentDetail = (v: unknown): v is AgentDetail => isObj(v) && isAgent(v.name) && AGENT_STATES.includes(v.state as string)
  && (v.until === undefined || nat(v.until)) && (v.running === undefined || nat(v.running)) && (v.max === undefined || (nat(v.max) && (v.max as number) >= 1)) && (v.model === undefined || (typeof v.model === 'string' && v.model.length <= 120))
  // tiers, effort: names this hub may not know yet (a newer node's) pass, so its ready is not refused; meets ignores them.
  && (v.tiers === undefined || (Array.isArray(v.tiers) && v.tiers.length <= 8 && v.tiers.every(t => str(t, 32))))
  && (v.effort === undefined || str(v.effort, 32));

export function parseMessage(raw: string | Buffer): Message | null {
  if (Buffer.byteLength(raw) > limits.frame) return null;
  let m: unknown;
  try { m = JSON.parse(String(raw)) } catch { return null }
  if (!isObj(m) || m.jsonrpc !== '2.0') return null;
  if ('method' in m) return typeof m.method === 'string' && (!('id' in m) || typeof m.id === 'number' || typeof m.id === 'string') ? m as Message : null;
  return ('id' in m) && ('result' in m || isObj(m.error)) ? m as Message : null;
}

const task = (p: Record<string, unknown>) => str(p.task, 128) && pos(p.attempt);
const noArgs = (p: unknown): Record<string, never> | null => p === undefined || (isObj(p) && !Object.keys(p).length) ? {} : null;

// Validators for every method a hub accepts. Each returns the typed params or null.
export const check = {
  'node.ping': noArgs, 'hub.update.status': noArgs, 'hub.update': noArgs,
  auth: (p: unknown): Auth | null => isObj(p) && ((str(p.device, 256) && str(p.signature, 256)) || str(p.token, 256) || str(p.session, 256)) ? p as Auth : null,
  ready: (p: unknown): Ready | null => isObj(p) && nat(p.agents) && (p.agents as number) <= limits.agents
    && (p.projects === 'all' || (Array.isArray(p.projects) && p.projects.length <= 500 && p.projects.every(isRepo)))
    && (p.name === undefined || (typeof p.name === 'string' && p.name.length <= 64)) && (p.version === undefined || (typeof p.version === 'string' && p.version.length <= 32))
    && (p.limit === undefined || (nat(p.limit) && (p.limit as number) <= limits.agents)) && (p.paused === undefined || typeof p.paused === 'boolean')
    && (p.reason === undefined || (typeof p.reason === 'string' && p.reason.length <= 120))
    && (p.agents_detail === undefined || (Array.isArray(p.agents_detail) && p.agents_detail.length <= 8 && p.agents_detail.every(isAgentDetail)))
    && (p.tools === undefined || isTools(p.tools)) && (p.update === undefined || isUpdate(p.update))
    && (p.machine === undefined || isMachine(p.machine)) && (p.drafts === undefined || typeof p.drafts === 'boolean') && (p.context === undefined || typeof p.context === 'boolean') && (p.context_whole === undefined || typeof p.context_whole === 'boolean') && (p.project_work === undefined || typeof p.project_work === 'boolean')
    && (p.recover === undefined || isRecover(p.recover)) ? p as Ready : null,
  'nodes.list': (p: unknown): NodesList | null => p === undefined || p === null ? {} : isObj(p) && (p.replaced === undefined || typeof p.replaced === 'boolean') ? p as NodesList : null,
  'node.forget': (p: unknown): NodeRef | null => isObj(p) && typeof p.pin === 'string' && /^[0-9a-f]{64}$/.test(p.pin) ? p as NodeRef : null,
  'node.get': (p: unknown): NodeRef | null => isObj(p) && typeof p.pin === 'string' && /^[0-9a-f]{64}$/.test(p.pin) ? p as NodeRef : null,
  'node.release': (p: unknown): NodeRef | null => isObj(p) && typeof p.pin === 'string' && /^[0-9a-f]{64}$/.test(p.pin) ? p as NodeRef : null,
  'node.update': (p: unknown): NodeRef | null => isObj(p) && typeof p.pin === 'string' && /^[0-9a-f]{64}$/.test(p.pin) ? p as NodeRef : null,
  'nodes.clean': (p: unknown): NodesClean | null => p === undefined || p === null ? {} : isObj(p) && Object.keys(p).every(k => k === 'pins' || k === 'apply') && (p.apply === undefined || typeof p.apply === 'boolean')
    && (p.pins === undefined || (Array.isArray(p.pins) && p.pins.length > 0 && p.pins.length <= 100 && p.pins.every(x => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x)))) ? p as NodesClean : null,
  'node.hold': (p: unknown): NodeHold | null => isObj(p) && typeof p.pin === 'string' && /^[0-9a-f]{64}$/.test(p.pin) && typeof p.hold === 'boolean' ? p as NodeHold : null,
  watch: (p: unknown): { reads: Watched[] } | null => isObj(p) && Array.isArray(p.reads) && p.reads.length <= limits.watches
    && p.reads.every(r => isObj(r) && nat(r.id) && str(r.method, 64) && (r.params === undefined || isObj(r.params))) ? p as { reads: Watched[] } : null,
  subscribe: (p: unknown): Subscribe | null => isObj(p) && Array.isArray(p.topics) && p.topics.length <= 16 && p.topics.every(t => str(t, 64))
    && (p.since === undefined || nat(p.since)) ? p as Subscribe : null,
  'task.journal': (p: unknown): TaskJournal | null => isObj(p) && task(p) && nat(p.n) && Array.isArray(p.entries)
    && p.entries.length <= limits.entries && p.entries.every(isObj) && agent(p) ? p as TaskJournal : null,
  'task.checkpoint': (p: unknown): TaskCheckpoint | null => isObj(p) && task(p) && nat(p.n) && text(p.patch, limits.patch)
    && (p.omitted === undefined || (Array.isArray(p.omitted) && p.omitted.length <= 64 && p.omitted.every(x => str(x, 1024)))) ? p as TaskCheckpoint : null,
  'task.done': (p: unknown): TaskDone | null => isObj(p) && task(p) && text(p.output, limits.output) && text(p.patch, limits.patch) && agent(p) ? p as TaskDone : null,
  'task.yield': (p: unknown): TaskYield | null => isObj(p) && task(p) && ['paused', 'limit', 'quota', 'stopped'].includes(p.reason as string) ? p as TaskYield : null,
  'task.checked_out': (p: unknown) => isObj(p) && task(p) ? {task:p.task as string,attempt:p.attempt as number} : null,
  'task.fail': (p: unknown): TaskFail | null => isObj(p) && task(p) && text(p.reason, 4096) ? p as TaskFail : null,
  'room.post': (p: unknown): RoomPost | null => isObj(p) && isRoom(p.room) && (str(p.text, 16 * 1024) || (str(p.choice, 200) && (p.text === undefined || p.text === ''))) && (p.reply_to === undefined || pos(p.reply_to))
    && (p.choice === undefined || (str(p.choice, 200) && p.kind === 'answer' && pos(p.reply_to)))
    && (p.task === undefined || (typeof p.task === 'string' && /^\d{1,15}$/.test(p.task)))
    && (p.kind === undefined || MESSAGE_KINDS.includes(p.kind as MessageKind)) && (p.mentions === undefined || (Array.isArray(p.mentions) && p.mentions.length <= 16 && p.mentions.every(isMention)))
    && (p.kind === 'approval.reply' ? (p.decision === 'approve' || p.decision === 'deny') && pos(p.reply_to) : p.decision === undefined) ? p as RoomPost : null,
  'task.spawn': (p: unknown): TaskSpawn | null => isObj(p) && isRoleName(p.role) && str(p.title, 200) && str(p.prompt, limits.prompt)
    && (p.budget_tokens === undefined || pos(p.budget_tokens)) && (p.requires === undefined || isRequires(p.requires))
    && (p.model === undefined || isTier(p.model)) && (p.effort === undefined || isEffort(p.effort)) ? p as TaskSpawn : null,
  'task.handoff': (p: unknown): TaskHandoff | null => isObj(p) && (p.to === 'queue' || (typeof p.to === 'string' && /^agent:[A-Za-z0-9._-]{1,128}$/.test(p.to)))
    && text(p.note, 4096) ? p as TaskHandoff : null,
  'task.usage': (p: unknown): TaskUsage | null => isObj(p) && task(p) && nat(p.input_tokens) && nat(p.output_tokens)
    && (p.cost_usd === undefined || (typeof p.cost_usd === 'number' && Number.isFinite(p.cost_usd) && p.cost_usd >= 0)) && agent(p)
    // tier, effort, effort_unsupported: a newer node's names pass (its tokens still count); the hub keeps only those it knows.
    && (p.models === undefined || isModels(p.models)) && (p.tier === undefined || str(p.tier, 32))
    && (p.effort === undefined || str(p.effort, 32)) && (p.effort_unsupported === undefined || str(p.effort_unsupported, 32))
    && !(p.effort !== undefined && p.effort_unsupported !== undefined) ? p as TaskUsage : null,
  'room.read': (p: unknown): RoomRead | null => isObj(p) && isRoom(p.room) && (p.since === undefined || nat(p.since))
    && (p.last === undefined || (pos(p.last) && (p.last as number) <= 1000)) ? p as RoomRead : null,
  'task.get': (p: unknown): TaskGet | null => isObj(p) && typeof p.task === 'string' && /^\d{1,15}$/.test(p.task) ? p as TaskGet : null,
  'messages.by': (p: unknown): MessagesBy | null => isObj(p) && typeof p.login === 'string' && /^[A-Za-z0-9-]{1,39}$/.test(p.login)
    && (p.limit === undefined || (pos(p.limit) && (p.limit as number) <= 200)) ? p as MessagesBy : null,
  'project.items': (p: unknown): ProjectItemsQuery | null => isObj(p) && isRepo(p.repo) ? p as ProjectItemsQuery : null,
  'project.give': (p: unknown): ProjectGive | null => isObj(p) && isRepo(p.repo) && pos(p.number) && (p.role === undefined || isRoleName(p.role)) ? p as ProjectGive : null,
  'project.prs': (p: unknown): ProjectPrs | null => isObj(p) && (p.repo === undefined || isRepo(p.repo)) && (p.state === undefined || p.state === 'open' || p.state === 'all') ? p as ProjectPrs : null,
  'pr.status': (p: unknown): PrRef | null => isObj(p) && isRepo(p.repo) && pos(p.number) ? p as PrRef : null,
  'pr.held': (p: unknown): PrRef | null => isObj(p) && isRepo(p.repo) && pos(p.number) ? p as PrRef : null,
  'pr.hold': (p: unknown): PrHold | null => isObj(p) && isRepo(p.repo) && pos(p.number) && str(p.why, 500) && !!(p.why as string).trim() ? p as PrHold : null,
  'draft.migration': (p: unknown): PrRef | null => isObj(p) && isRepo(p.repo) && pos(p.number) && Object.keys(p).length === 2 ? p as PrRef : null,
  'draft.migration_preview': (p: unknown): DraftRetire | null => isObj(p) && isRetire(p) && Object.keys(p).length === 5 ? p as DraftRetire : null,
  'draft.migration_correct': (p: unknown): DraftRetireConfirm | null => isObj(p) && isRetire(p) && isDigest(p.fingerprint)
    && str(p.why, 500) && !!(p.why as string).trim() && Object.keys(p).length === 7 ? p as DraftRetireConfirm : null,
  'draft.successor': (p: unknown): PrRef | null => isObj(p) && isRepo(p.repo) && pos(p.number) && Object.keys(p).length === 2 ? p as PrRef : null,
  'draft.successor_acknowledge': (p: unknown): DraftSuccessorAck | null => isObj(p) && isRepo(p.repo) && pos(p.number) && pos(p.revision) && isSha(p.parent) && isSha(p.child)
    && isDigest(p.fingerprint) && str(p.why, 500) && !!(p.why as string).trim() && Object.keys(p).length === 7 ? p as DraftSuccessorAck : null,
  'pr.release': (p: unknown): PrRef | null => isObj(p) && isRepo(p.repo) && pos(p.number) ? p as PrRef : null,
  metrics: (p: unknown): MetricsQuery | null => isObj(p) && (p.repo === undefined || isRepo(p.repo)) && (p.since === undefined || nat(p.since)) ? p as MetricsQuery : null,
  'project.withdraw': (p: unknown): ProjectWithdraw | null => isObj(p) && isRepo(p.repo) && pos(p.number) ? p as ProjectWithdraw : null,
  'project.settings': (p: unknown): PrRepo | null => isObj(p) && isRepo(p.repo) && Object.keys(p).length === 1 ? p as PrRepo : null,
  'project.backlog': (p: unknown): PrRepo | null => isObj(p) && isRepo(p.repo) && Object.keys(p).length === 1 ? p as PrRepo : null,
  'hub.backlog': (p: unknown): Record<string, never> | null => p === undefined || p === null || (isObj(p) && !Object.keys(p).length) ? {} : null,
  'project.configure': (p: unknown): ProjectConfigure | null => isObj(p) && isRepo(p.repo) && Object.keys(p).length >= 2
   && Object.keys(p).every(k => ['repo', 'work', 'autopublish', 'automerge', 'review_delivery', 'lead_merges_people_prs', 'lead_merges_own_prs', 'importance', 'audit', 'readiness', 'rules'].includes(k))
   && (p.rules === undefined || (isObj(p.rules) && Object.values(p.rules).every(v => v === 'on' || v === 'off'))) ? p as ProjectConfigure : null,
  'project.set': (p: unknown): ProjectSet | null => isObj(p) && isRepo(p.repo) && typeof p.active === 'boolean' && Object.keys(p).length === 2 ? p as ProjectSet : null,
  'role.history': (p: unknown): RoleName | null => isObj(p) && isRoleName(p.name) && (p.project === undefined || isRepo(p.project)) ? p as RoleName : null,
  'role.remove': (p: unknown): RoleName | null => isObj(p) && isRoleName(p.name) && (p.project === undefined || isRepo(p.project)) ? p as RoleName : null,
  'room.delivered': (p: unknown): RoomDelivered | null => isObj(p) && task(p) && pos(p.seq) && (p.state === 'delivered' || p.state === 'read') ? p as RoomDelivered : null,
  'room.seen': (p: unknown): RoomSeen | null => isObj(p) && isRoom(p.room) && pos(p.seq) ? p as RoomSeen : null,
  'room.ask': (p: unknown): RoomAsk | null => isObj(p) && isRoom(p.room) && typeof p.who === 'string' && isAddress(p.who.replace(/^@/, '')) && str(p.text, 16 * 1024)
    && (p.options === undefined || isChoices(p.options))
    && (p.task === undefined || (typeof p.task === 'string' && /^\d{1,15}$/.test(p.task))) ? p as RoomAsk : null,
  'advisor.list': (p: unknown): Record<string, never> | null => p === undefined || p === null || (isObj(p) && !Object.keys(p).length) ? {} : null,
  'needs.list': (p: unknown): Record<string, never> | null => p === undefined || p === null || (isObj(p) && !Object.keys(p).length) ? {} : null,
  'lead.view': noArgs,
  'lead.turn': (p: unknown): LeadTurn | null => isObj(p) && Array.isArray(p.messages) && p.messages.length <= 200 && p.messages.every(pos) ? { messages: p.messages as number[] } : null,
  'room.typing': (p: unknown): { room: string } | null => isObj(p) && isRoom(p.room) ? { room: p.room } : null,
  'lead.started': (p: unknown): LeadStarted | null => isObj(p) && nat(p.at) && (p.hub === undefined || str(p.hub, 64)) && (p.standalone === undefined ? p.resumed === undefined : p.standalone === true && typeof p.resumed === "boolean") ? p as LeadStarted : null,
  'lead.restart': (p: unknown): { now?: boolean } | null => isObj(p) && Object.keys(p).every(k => k === 'now') && (p.now === undefined || typeof p.now === 'boolean') ? p as { now?: boolean } : null,
  'lead.status': (p: unknown): LeadStatus | null => isObj(p) && (p.state === 'ok' || p.state === 'unavailable')
    && (p.reason === undefined || (typeof p.reason === 'string' && p.reason.length <= 64))
    && (p.retry_at === undefined || p.retry_at === null || (typeof p.retry_at === 'number' && Number.isFinite(p.retry_at)))
    && (p.since === undefined || (typeof p.since === 'number' && Number.isFinite(p.since))) ? p as LeadStatus : null,
  'push.key': (p: unknown): Record<string, never> | null => p === undefined || p === null || (isObj(p) && !Object.keys(p).length) ? {} : null,
  'push.subscribe': (p: unknown): { endpoint: string; keys: { p256dh: string; auth: string } } | null => isObj(p) && typeof p.endpoint === 'string' && p.endpoint.length <= 1000
    && isObj(p.keys) && typeof p.keys.p256dh === 'string' && /^[A-Za-z0-9_-]{80,100}=*$/.test(p.keys.p256dh) && typeof p.keys.auth === 'string' && /^[A-Za-z0-9_-]{16,30}=*$/.test(p.keys.auth)
    ? { endpoint: p.endpoint, keys: { p256dh: p.keys.p256dh.replace(/=+$/, ''), auth: p.keys.auth.replace(/=+$/, '') } } : null,
  'push.unsubscribe': (p: unknown): { endpoint: string } | null => isObj(p) && typeof p.endpoint === 'string' && p.endpoint.length <= 1000 ? { endpoint: p.endpoint } : null,
  'rooms.list': (p: unknown): Record<string, never> | null => p === undefined || p === null || (isObj(p) && !Object.keys(p).length) ? {} : null,
  'work.counts': (p: unknown): Record<string, never> | null => p === undefined || p === null || (isObj(p) && !Object.keys(p).length) ? {} : null,
  'work.list': (p: unknown): WorkQuery | null => {
    if (p === undefined || p === null) return {};
    if (!isObj(p) || !Object.keys(p).every((k) => ['live', 'recent', 'repo', 'number', 'ids', 'limit'].includes(k))) return null;
    if (p.live !== undefined && typeof p.live !== 'boolean') return null;
    if (p.recent !== undefined && typeof p.recent !== 'boolean') return null;
    if (p.repo !== undefined && !isRepo(p.repo)) return null;
    if (p.number !== undefined && !pos(p.number)) return null;
    if (p.ids !== undefined && !(Array.isArray(p.ids) && p.ids.length <= 1000 && p.ids.every(pos))) return null;
    if (p.limit !== undefined && !(pos(p.limit) && (p.limit as number) <= 1000)) return null;
    return p as WorkQuery;
  },
  'plans.list': (p: unknown): { repo: string; number: number } | null => isObj(p) && Object.keys(p).every((k) => k === 'repo' || k === 'number') && isRepo(p.repo) && pos(p.number) ? p as { repo: string; number: number } : null,
  'decisions.list': (p: unknown): { room?: string } | null => p === undefined || p === null ? {} : isObj(p) && Object.keys(p).every((k) => k === 'room') && (p.room === undefined || isRoom(p.room)) ? p as { room?: string } : null,
  'needs.dismiss': (p: unknown): NeedsDismiss | null => isObj(p) && pos(p.seq) && (p.later === undefined || typeof p.later === 'boolean') ? p as NeedsDismiss : null,
  'findings.list': (p: unknown): FindingsQuery | null => isObj(p) && (p.repo === undefined || isRepo(p.repo)) && (p.state === undefined || ['open', 'filed', 'dismissed', 'merged', 'all'].includes(p.state as string)) ? p as FindingsQuery : null,
  'memory.list': (p: unknown): MemoryQuery | null => isObj(p) && [p.query, p.at, p.topic].every(v => v === undefined || str(v, 300)) && (p.repo === undefined || isRepo(p.repo)) ? p as MemoryQuery : null,
  'memory.keep': (p: unknown): MemoryKeep | null => isObj(p) && str(p.title, 500) && str(p.text, 5000) && (p.repo === undefined || p.repo === null || isRepo(p.repo)) && (p.id === undefined || pos(p.id))
   && [p.topics, p.about].every(v => v === undefined || (Array.isArray(v) && v.length <= 20 && v.every(x => str(x, 200)))) ? p as MemoryKeep : null,
  'memory.forget': (p: unknown): MemoryForget | null => isObj(p) && pos(p.id) && (p.why === undefined || str(p.why, 500)) ? p as MemoryForget : null,
  'finding.file': (p: unknown): FindingAct | null => isObj(p) && pos(p.id) && (p.why === undefined || str(p.why, 500)) ? p as FindingAct : null,
  'finding.dismiss': (p: unknown): FindingAct | null => isObj(p) && pos(p.id) && str(p.why, 500) ? p as FindingAct : null,
  'finding.reopen': (p: unknown): FindingAct | null => isObj(p) && pos(p.id) ? p as FindingAct : null,
  'finding.merge': (p: unknown): FindingMerge | null => isObj(p) && pos(p.id) && pos(p.into) ? p as FindingMerge : null,
  'recommendations.list': (p: unknown): RecommendationsQuery | null => isObj(p) && (p.repo === undefined || isRepo(p.repo)) && (p.state === undefined || ['open', 'adopted', 'dismissed', 'merged', 'all'].includes(p.state as string)) ? p as RecommendationsQuery : null,
  'recommendation.decide': (p: unknown): RecommendationDecide | null => isObj(p) && pos(p.id) && ['adopted', 'dismissed', 'open', 'merged'].includes(p.state as string)
    && (p.note === undefined || text(p.note, 2000)) && (p.into === undefined || pos(p.into)) && (p.state !== 'merged' || pos(p.into)) ? p as RecommendationDecide : null,
  'room.route': (p: unknown): RoomRoute | null => isObj(p) && isRoom(p.room) && (p.text === undefined || text(p.text, 16 * 1024)) && (p.reply_to === undefined || pos(p.reply_to))
    && (p.task === undefined || (typeof p.task === 'string' && /^\d{1,15}$/.test(p.task)))
    && (p.kind === undefined || MESSAGE_KINDS.includes(p.kind as MessageKind)) && (p.mentions === undefined || (Array.isArray(p.mentions) && p.mentions.length <= 16 && p.mentions.every(isMention))) ? p as RoomRoute : null,
  'role.define': (p: unknown): RoleDefine | null => isObj(p) && isRoleName(p.name) && typeof p.prompt === 'string' && text(p.prompt, limits.prompt)
    && (p.base === undefined || nat(p.base)) && (p.project === undefined || isRepo(p.project)) && (p.requires === undefined || isRequires(p.requires))
    && (p.model === undefined || p.model === null || isTier(p.model)) && (p.effort === undefined || p.effort === null || isEffort(p.effort)) ? p as RoleDefine : null,
};

// Validators a node applies to what its hub sends.
export const checkFromHub = {
  // A latest that does not parse is dropped, not a reason to refuse the hub.
  hello: (p: unknown): Hello | null => {
    if (!isObj(p) || p.protocol !== PROTOCOL || !str(p.nonce, 256) || !nat(p.now)) return null;
    const { latest, ...rest } = p;
    return (isVersion(latest) ? { ...rest, latest } : rest) as Hello;
  },
  'hub.latest': (p: unknown): HubLatest | null => isObj(p) && isVersion(p.latest) ? { latest: p.latest } : null,
  'node.update': (p: unknown): NodeUpdate | null => isObj(p) && isVersion(p.latest) && (p.by === undefined || str(p.by, 64))
    ? { latest: p.latest, ...typeof p.by === 'string' ? { by: p.by } : {} } : null,
  // A role's model or effort the node does not know (a newer hub) is refused, never run without it.
  'task.assign': (p: unknown): TaskAssign | null => isObj(p) && task(p) && isObj(p.role) && isRoleName(p.role.name) && text(p.role.prompt, limits.prompt)
    && (p.role.model === undefined || isTier(p.role.model)) && (p.role.effort === undefined || isEffort(p.role.effort))
    && (p.role.kind === undefined || p.role.kind === 'reads' || p.role.kind === 'writes')
    && isRepo(p.repo) && (p.kind === 'pr' || p.kind === 'issue') && (pos(p.number) || p.number === 0 && p.kind === 'issue') && str(p.ref, 256) && (p.base === undefined || str(p.base, 256))
    && text(p.title, 1024) && (p.body === undefined || text(p.body, 64 * 1024)) && Array.isArray(p.journal) && p.journal.every(isObj)
    && text(p.patch, limits.patch)
    && (p.parent === undefined || str(p.parent, 128))
    && (p.instructions === undefined || text(p.instructions, limits.instructions))
    && (p.draft === undefined || (isObj(p.draft) && pos(p.draft.revision) && (p.draft.patch === undefined || text(p.draft.patch, limits.patch))))
    && (p.prefer_agent === undefined || isAgent(p.prefer_agent))
    && (p.resume === undefined || str(p.resume, 128))
    && (p.reviews === undefined || (Array.isArray(p.reviews) && p.reviews.every(r => isObj(r) && isRoom(r.room) && pos(r.seq) && str(r.task, 128))))
    && (p.earlier === undefined || (Array.isArray(p.earlier) && p.earlier.every(isEarlier)))
    && (p.context === undefined || isContext(p.context)) && (p.context_whole === undefined || (p.context !== undefined && isContextWhole(p.context_whole))) && (p.scope === undefined || p.scope === 'partial' || p.scope === 'fix')
    && (p.mcp === undefined || (isObj(p.mcp) && typeof p.mcp.url === 'string' && /^https?:\/\//.test(p.mcp.url) && str(p.mcp.token, 256))) ? p as TaskAssign : null,
  'task.cancel': (p: unknown): TaskCancel | null => isObj(p) && task(p) && text(p.reason, 1024) ? p as TaskCancel : null,
  'room.message': (p: unknown): RoomDelivery | null => isObj(p) && task(p) && pos(p.seq) && isRoom(p.room) && isObj(p.from)
    && MESSAGE_KINDS.includes(p.kind as MessageKind) && typeof p.text === 'string' && text(p.text, 16 * 1024) && (p.reply_to === undefined || pos(p.reply_to)) ? p as RoomDelivery : null,
  event: (p: unknown): Event | null => isObj(p) && pos(p.seq) && nat(p.ts) && str(p.type, 64) && typeof p.subject === 'string' ? p as Event : null,
};

export const request = (id: number | string, method: string, params?: unknown): Request => ({ jsonrpc: '2.0', id, method, params });
export const notify = (method: string, params?: unknown): Notification => ({ jsonrpc: '2.0', method, params });
export const reply = (id: number | string, result: unknown): Response => ({ jsonrpc: '2.0', id, result });
export const fail = (id: number | string, code: number, message: string, data?: unknown): Response => ({ jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } });
