// What the hub sends the board (src/hub/board.ts and the bus). Fields are only ever added.

export type Usage = { input_tokens: number; output_tokens: number; cost_usd: number };
export type Column = "todo" | "doing" | "waiting" | "done" | "closed";
/** model: the model the agent runs on (the one with the most tokens so far), models: each it ran on with its tokens; null until its node says. */
export type Models = Record<string, number>;
export type Live = { login: string | null; agent: string | null; since: number; attempt: number; model?: string | null; models?: Models | null } & Usage;
export type Card = {
  id: number;
  parent: number | null;
  repo: string;
  kind: "pr" | "issue";
  number: number;
  role: string;
  title: string;
  state: string;
  column: Column;
  priority: number;
  attempts: number;
  created_at: number;
  ended_at: number | null;
  comment_url: string | null;
  pull_url: string | null;
  live: Live | null;
  /** What became of the pull request Kinetic opened for the task; null without one. */
  outcome: Outcome | null;
  /** When the pull request moved past the head this task was done for (pipeline rules); null while current. */
  stale_at?: number | null;
  /** A finished read's verdict (approve, changes, comment), when it gave one. */
  verdict?: string | null;
  /** On an issue with a draft: the revision the task continues or reviews. */
  draft_rev?: number | null;
  contributors: string[];
  agents: string[];
  handoffs: number;
  usage: Usage;
};
export type Outcome = { state: "open" | "merged" | "closed"; merged_at: number | null; closed_at: number | null; review: string | null; checks: "success" | "failure" | null; failing: string[] };
/** What happened lately on a project's items (operators only): its item.* and result.* events. */
export type Activity = {
  seq: number; ts: number; type: string; number: number; kind: "pr" | "issue"; title: string; action: string | null; by: string | null; url: string | null;
  label?: string; merged?: boolean; review?: string; check?: string; conclusion?: string; checks?: string; task?: number; item?: number; text?: string;
  /** action.* events: by is the token that acted, scope says whether it is the lead's or an operator's ("brain": the lead's, before 1.2.0). */
  scope?: "lead" | "brain" | "advisor" | "operator"; method?: string; event?: string; role?: string; added?: string[]; removed?: string[]; forced?: boolean;
  /** action.item_give from 1.5.0: the task it opened on the hub (nothing went to GitHub but a public note's comment: github); action.item_withdraw: the tasks it cancelled; via board: a person on the board. */
  given?: string; cancelled?: string[]; github?: boolean; via?: string;
  /** action.autofill: the backlog step the hub opened by itself (triage, fix). */
  step?: string;
};
/** kind "brain" is the lead (or an operator's token, or the hub itself: name "hub") on the wire in 1.2; "lead" is accepted too.
 *  A token's newer messages say which it was (scope) and, for a lead token with one, its GitHub login when it posted (github). */
export type From = { kind: "agent" | "person" | "advisor" | "lead" | "brain"; login?: string; task?: number; name?: string; scope?: "lead" | "operator"; github?: string };
export type MessageKind = "message" | "question" | "answer" | "note" | "approval.request" | "approval.reply" | "decision";
export type Message = {
  seq: number;
  ts: number;
  room: string;
  from: From;
  kind: MessageKind;
  text: string;
  mentions: string[];
  passes?: number;
  copy_of?: number;
  undecided?: boolean;
  reply_to?: number;
  decision?: "approve" | "deny";
  /** The lead is the one to answer it (nobody working got it); "brain" on the wire in 1.2. */
  for?: "brain" | "lead";
  /** A question to people that is the lead's first, until then (ms); set on a room's last messages as the hub gives them. */
  lead_until?: number;
  /** In an item's room: the task the message is about (the board threads them). */
  task?: number;
  /** A question's choices to pick from (in older messages, labels alone: see choicesOf). */
  options?: Choice[];
  /** The hub read the options from the text (an agent on an older node wrote them out). */
  derived?: true;
  /** An answer's pick: the label of one of the question's options. */
  choice?: string;
};
/** One option of a question: label, the button; detail, what it means; recommended, the asker's pick. */
export type Choice = { label: string; detail?: string; recommended?: boolean };
/** An issue's or pull request's room (#owner/repo/N), or a task thread's item: what the room is about. */
export type RoomItem = { repo: string; number: number; kind: string; title: string };
/** last: the seq of its newest message; seen: how far this viewer read it; unread: messages since that address the viewer (at most 99);
 * new: others wrote something since; settled: its work is over (no live task, nothing unanswered). */
export type RoomInfo = { room: string; public: boolean; task: number | null; item?: RoomItem | null; settled?: boolean; messages: number; last?: number | null; last_ts: number | null; recent: Message[];
  seen?: number; unread?: number; new?: boolean;
  /** With any unread, as the hub last listed them: which (their seqs), but those taken off "Needs you" and those that were
   * the lead's first. An older hub does not say. */
  unread_seqs?: number[] };
/** What became of a message meant for a running agent: in its inbox (delivered), shown to it (read). */
export type Delivery = { seq: number; task: number; attempt: number; state: "delivered" | "read" };
/** Who a message would reach (room.route). settled: the room's work is over (a message wakes it). */
export type Route = { agents: number[]; lead: boolean; mentions: string[]; lead_online: boolean; settled?: boolean };
/** An entry of "Needs you": an approval the viewer decides, a question put to them, a message that mentions them. */
export type Waiting = {
  kind: "approval" | "question" | "mention";
  request: number;
  ts: number;
  room: string;
  task: number | null;
  repo?: string;
  number?: number;
  from: From;
  text: string;
  options?: Choice[];
  derived?: true;
  /** How it addresses the viewer: by login, as an operator, as a maintainer of the room's project. */
  to?: "you" | "operators" | "maintainers";
  /** The lead put it to the viewer instead of this question (its seq). An older hub does not say. */
  passes?: number;
  /** A question the viewer put aside then, back because nobody answered it since. */
  back?: number;
  /** Since when it is back (ms, the hub's clock). An older hub does not say. */
  back_since?: number;
  /** A question that was the lead's first until then (ms, the hub's clock): it came to the viewer then. An older hub does not say. */
  lead_until?: number;
};
/** unconfirmed: the projects GitHub has not answered about now (an older hub does not say). */
export type Viewer = { kind: "anonymous" | "person" | "lead" | "agent"; login?: string; operator: boolean; maintains: string[]; unconfirmed?: string[] };
/** The last thing the lead or the advisor did on the hub: when, with which tool, and in which room, when the viewer may read it. */
export type Acted = { at: number; tool: string; room?: string };
/** The messages the lead's turn deals with now, of those the viewer may read; none: it has none. */
export type LeadTurn = { at: number; messages: { room: string; seq: number }[] };
export type Snapshot = {
  seq: number;
  lead?: { online: boolean; name?: string; github?: string; activity?: Acted; status?: LeadStatus; turn?: LeadTurn };
  advisor?: { activity?: Acted };
  board: {
    viewer: Viewer;
    agents: { agents: number; nodes: number };
    today: { since: number; done: number } & Usage;
    /** Tasks by state: the cards themselves each view asks for (work.list). */
    counts: Counts;
    /** name: what GitHub calls the project now, where that is not the name the hub keeps it by. */
    projects: { repo: string; paused?: boolean; name?: string }[];
    rooms: RoomInfo[];
    waiting: Waiting[];
    /** The hub's clock when it made the snapshot (ms). An older hub does not say. */
    now?: number;
  };
};
export type HubEvent = { seq: number; ts: number; type: string; subject: string; data: any };
export type SessionUser = { login: string; id: number; csrf: string; operator: boolean };
export type Session = { signIn: boolean; user: SessionUser | null };
export type Attempt = {
  n: number;
  login: string | null;
  agent: string | null;
  /** The model that did most of the attempt's work, and every model it ran on with its tokens; null until its node says. */
  model?: string | null;
  models?: Models | null;
  assigned_at: number;
  ended_at: number | null;
  outcome: string | null;
  reason: string | null;
  entries: number;
  checkpoint: number;
} & Usage;
export type JournalBatch = { seq: number; ts: number; attempt: number; n: number; entries: Record<string, unknown>[] };
export type TaskDetail = {
  task: Card & { body: string | null; ref: string; base: string | null; output: string | null; budget_tokens: number | null };
  parent: Card | null;
  subtasks: Card[];
  attempts: Attempt[];
  timeline: { seq: number; ts: number; type: string; data: any }[];
  access: { thread: boolean; journal: boolean; approve: boolean };
  /** The room the task talks in: its item's (#owner/repo/N), or its own thread (#task/ID). */
  room?: string;
  thread: Message[] | null;
  journal: JournalBatch[] | null;
  checkpoints: { seq: number; ts: number; attempt: number; n: number; patch_sha: string }[] | null;
  waiting: Waiting[];
  /** What the coordinator asked of this task past its role (task_instruct, item_give): '' for none; null when the viewer may not see the thread. */
  instructions: string | null;
  /** Why it was given, who opened it (origin), the work its instructions refer to and its scope: for those who see the thread, else null. */
  brief?: TaskBrief | null;
  /** A writer that starts only under a readiness record (project setting readiness): where it stands. The record itself only for those who see the thread. */
  readiness?: Readiness;
  /** Operators only: what tokens did through the App to the task's item and its pull request (action.* events). */
  actions?: Activity[];
};
/** One piece of referenced work attached to a task (item_give, task_instruct context). */
export type ContextEntry = { kind: "task" | "message" | "item"; ref: string; title: string; text: string; url?: string; note?: string };
export type Readiness = {
  state: "current" | "missing" | "outdated" | "question" | "answered"; why: string;
  record?: { task: string; n: number; outcome: string; constraints: string; verification: string; question: number | null; answer_by: string | null; at: number };
};
export type TaskBrief = { why: string | null; origin: string | null; context: ContextEntry[]; scope: "partial" | "fix" | null };
export type Role = {
  name: string;
  /** The project the role belongs to ; null: hub-wide. */
  project: string | null;
  /** A project's role that adds to the hub-wide one of its name: prompt is only the addition. */
  adds?: true;
  prompt: string;
  version: number;
  updated_at: number;
  /** A hub-wide role of Kinetic's catalog, its prompt the catalog's: the hub keeps it up to date. */
  builtin: boolean;
  /** writes: its tasks change the code (one writer per item, its result a draft revision); reads: they report. */
  kind?: "reads" | "writes";
  default_for: ("pr" | "issue")[];
  tasks: { total: number; live: number };
};
export type RuleRole = { role: string; requires?: string[]; instructions?: string; priority?: number };
export type RuleWhen = { draft?: boolean; bots?: boolean; labels?: string[]; not_labels?: string[]; paths?: string[]; base?: string[] };
/** A pipeline rule: on these triggers, open these roles on the item at its head (HUB.md, Rules). */
export type Rule = { name: string; project: string | null; on: string[]; roles: RuleRole[]; when: RuleWhen; version: number; updated_at: number; fired: number; last_fired_at: number | null };
/** Free slots against the work they may take (operators only; HUB.md, Deficit). */
export type Reserve = { free: number; running: number; open: number; deficit: number; replenish: string[];
  by_project: { repo: string; free_slots_choosing_it: number; open: number; takeable_tasks: number; missing: number; tools: string[] }[] };
export type RolesList = { roles: Role[]; defaults: { pr: string; issue: string }; builtin: string[]; projects: string[]; can_edit: boolean; rules?: Rule[]; reserve?: Reserve };
export type RoleVersion = { seq: number; ts: number; type: "role.defined" | "role.removed"; version?: number | null; prompt?: string; by: string | null };
export type ProjectItem = {
  number: number;
  kind: "pr" | "issue";
  title: string;
  labels: string[];
  author: string | null;
  url: string;
  updated_at: string | null;
  draft: boolean;
  comments: number;
  tasks: { id: number; role: string; state: string; pull_url?: string | null; readiness?: { state: string; why: string } }[];
  /** A pull request Kinetic opened: the item and task it came from. */
  result_of?: { task: number; number: number };
};
export type ProjectItems = { repo: string; fetched_at: number; truncated: boolean; can_give: boolean; items: ProjectItem[]; activity?: Activity[] };

/** A pull request's way to a merge at its current head (pr.status, project.prs). */
export type PrStatus = {
  repo: string; number: number; url: string; title: string; state: "open" | "closed" | "merged"; draft: boolean; author: string | null; kinetic: boolean;
  result_of?: { task: string; number: number; kind: string; role: string };
  head: { sha: string | null; ref: string | null }; base: { ref: string | null }; labels: string[];
  linked_issues: number[]; depends_on: { number: number; why: "body" | "stacked"; state: string; merged: boolean; url: string }[];
  mergeable: boolean | null; mergeable_state: string | null; merge_state_status: string | null; review_decision: string | null;
  checks: { state: string; failing: string[]; pending: string[]; required: string[] | null };
  reviews: { state: string; reviews: { author: string | null; state: string; commit_id: string | null; current: boolean }[] };
  roles: { role: string; task: string; state: string; verdict: string | null; by: string | null; ref: string; current: boolean; stale: boolean; url: string | null }[];
  running: { role: string; task: string; state: string; by: string | null; current: boolean }[];
  stale: { role: string; task: string; ref: string }[];
  required_roles: string[]; missing_roles: string[];
  /** A hold on the hub (pr_hold, pr.hold); who and why only for its maintainers and the operators. */
  held: PrHold | null;
  /** What people said on GitHub since the head: no blocker by itself. */
  attention?: { kind: "comment" | "review"; author: string; state?: string; at: number | null; url: string | null; text: string; note?: string }[];
  head_at?: number | null;
  blockers: { kind: string; detail: string; tasks?: string[] }[]; ready_to_merge: boolean; computed_at: number;
};
export type PrHold = { by: string | null; by_kind: "lead" | "advisor" | "operator" | "maintainer" | null; why: string | null; at: number };
export type Spread = { count: number; median_ms: number | null; p90_ms: number | null };
export type MergedPr = { repo: string; number: number; url: string; task: string; role: string; item: number; base: string | null; merged_at: number; lead_ms: number | null };
type MetricsBody = {
  merged_to_default: { count: number; prs: MergedPr[] }; merged_intermediate: { count: number; prs: MergedPr[] }; issues_closed_by_merge: number;
  lead_times: { issue_to_assigned: Spread; assigned_to_pr: Spread; pr_to_reviewed: Spread; reviewed_to_merged: Spread; issue_to_merged: Spread };
  /** What became of the work: merged drafts and discarded work. */
  outcomes: {
    drafts_merged: number; merged_as_published: { count: number; share: number | null }; drafts_closed_unmerged: number;
    per_merged_fix: { tasks: number | null; tokens: number | null; rounds: number | null };
    discarded: { superseded: number; stale: number; kept_off_draft: number; closed_unmerged: number; tasks: number; share: number | null; duplicate_refusals: number };
    /** Retrospectives of drafts that ended (KINETIC_HUB_RETRO), apart from the work. Older hubs leave it out. */
    retro?: { tasks: number; tokens: number; cost_usd: number };
  };
  /** How much ran: counters, not a measure of the work. */
  activity: {
    queue_wait: Spread; tasks: { opened: number; done: number; /** Who opened them: hub (auto-fill), lead, operator, maintainer, rule. Older hubs leave it out. */ by_origin?: Record<string, number> };
    rework: { revise_tasks: number; per_merged: number | null };
    wasted: { stale: number; superseded: number; cancelled: number; abandoned: number };
  };
  tokens: { total: number; per_merged: number | null }; cost_usd: { total: number; per_merged: number | null };
};
/** Merged work and the time between stages (metrics). */
export type Busy = { busy_share: number | null; offered_slot_hours: number; busy_slot_hours: number };
/** Agent slots busy over the last 24 h and 7 d, and how long free agents sat beside takeable backlog (hub-wide only). */
export type Utilization = {
  last_24h: Busy & { idle_while_backlog: { minutes: number; slot_minutes: number } };
  last_7d: Busy & { idle_while_backlog: { minutes: number; slot_minutes: number } };
  nodes: { pin: string; name: string | null; login: string | null; last_24h: Busy; last_7d: Busy }[];
};
export type Metrics = MetricsBody & { since: number; until: number; repo: string | null; utilization?: Utilization; projects?: (MetricsBody & { repo: string })[] };

/** A problem agents noticed outside their task (FINDING lines; HUB.md, Findings). */
export type Finding = {
  id: number; repo: string; path: string | null; line: number | null; severity: "low" | "medium" | "high"; title: string; evidence: string | null;
  state: "open" | "filed" | "dismissed" | "merged"; merged_into: number | null; issue_url: string | null; why: string | null;
  decided_by: { login?: string; token?: string } | null; reports: number; first_task: number | null; last_task: number | null; created_at: number; updated_at: number;
  reported_by: { task: number; number: number; kind: string; role: string; at: number }[];
};
/** What retrospectives recommend (RECOMMEND lines; HUB.md, Retrospective), ranked by the items that said it. */
export type Recommendation = {
  id: number; repo: string; about: string; text: string; state: "open" | "adopted" | "dismissed" | "merged"; merged_into: number | null; note: string | null;
  decided_by: { login?: string; token?: string } | null; items: number; last_at: number | null; created_at: number; updated_at: number;
  said_on: { task: number; number: number; retro_cost: { tasks: number; tokens: number; cost_usd: number } }[];
};

/** Tasks by state on the hub and per project (lowercase repo): to do, doing, waiting on a person, done in the last week, and who works now. */
export type CountRow = { todo: number; doing: number; waiting: number; done: number; working: string[] };
export type Counts = CountRow & { by_repo: Record<string, CountRow> };
/** Which task cards a view asks for (work.list). */
export type WorkQuery = { live?: boolean; recent?: boolean; repo?: string; number?: number; ids?: number[]; limit?: number };

/** Whether the lead's model answers, as its kit tells (lead.status): unavailable with why (a limit, a key, an outage), what the provider said and the next try. */
export type LeadStatus = { state: "ok" | "unavailable"; reason?: string; retry_at?: number | null; since?: number };
