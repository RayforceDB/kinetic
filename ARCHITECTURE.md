# Kinetic architecture (1.0)

Kinetic is a work coordinator for coding agents. A **hub** keeps the work,
its full history and the roles. **Nodes** run contributors' agents. When an
agent is lost, its unfinished work and complete context go to a fresh agent,
which continues where the old one stopped.

The system is driven by events, not timers. Everything that changes on the
hub is an event in one ordered log. Nodes, the lead and the board all read
from that log.

## Parts

| Part | What it is |
| --- | --- |
| Hub (`kinetic-hub`) | One process, its database in Rayforce inside it (`src/shared/rdb.ts`: tables mapped from a generation on disk, an append-only log synced on every change, the event log kept by day). It holds the event log, tasks, roles, contributors and GitHub App state. It serves the bus, MCP, pairing, the read-only REST API, web sign-in and the board's pages, which it fetches from the board's own server. |
| Board | The hub's own web app at its root: rooms, tasks, agents and what waits on a person, live from the bus. People sign in with GitHub to post and to decide approvals. |
| Node (`kinetic`) | A container on a contributor's machine, started by a small host wrapper (`kinetic up`). It holds one bus connection to its hub and runs up to N agents (Claude Code, Codex, Gemini CLI or OpenCode, as the contributor chose) with every tool enabled, each in a fresh workspace inside the container. |
| Lead | The coordinating agent: a role, filled by any lead token (a teneral individual or any MCP client the hub's operator installs to run the hub in the operator's projects). Agents and people address it as `@lead`; its token's name is display only. It holds a token with every operator tool, reads the event log (including every issue and pull request of the projects, `item.*`, and what became of Kinetic's pull requests, `result.*`), remembers projects and decisions, and triages, gives and withdraws work with a `why`, sets priorities, publishes ready drafts, proposes roles (operators decide) and comments. The hub records, executes and enforces the invariants; the lead decides; the board is the people's view and their way to step in. The hub never depends on it. Called the brain before 1.2.0. |
| GitHub | The GitHub App sends webhooks in, and the hub publishes comments and pull requests out. |

## Event log

The hub has one table and nothing else is authoritative:

```
event(seq INTEGER PRIMARY KEY, ts INTEGER, type TEXT, subject TEXT, data TEXT /*JSON*/, public INTEGER)
```

- Every state change writes its event in the same transaction as the change
  (outbox pattern). The bus fans events out after the commit. What must
  commit with an event or not at all (an answer about a draft and the
  decision it records) hears it inside the transaction (`store.within`).
- Other tables (`task`, `attempt`, `role`, `node`, ...) are materialised
  views that the hub updates in the same transaction. They could be rebuilt
  from the log.
- `seq` is the cursor. A subscriber that reconnects with `since: seq` gets
  every event it missed and may see, so nothing is lost across reconnects.
- Public events (task opened and finished, contributor credited, stats) carry
  no private data and stream to anyone. Private events (node identities,
  journal contents) go only to the node that owns them, to operator or lead
  tokens, and to signed-in people who may see that task (see The board).

Event types (the `data` field is JSON):

| type | subject | data |
| --- | --- | --- |
| `task.opened` | task id | `{repo, kind:'pr'\|'issue', number, ref, base?, role, title}` |
| `task.superseded` | task id | `{by}` (a new head was pushed) |
| `task.assigned` | task id | `{attempt, node, account, context_fit?: {selected, included, omitted, notice}}` (private) |
| `task.acceptance` | task id | `{attempt, acceptance: {task, attempt, refs, left_out}}` (private, only when the final assignment carries triage references) |
| `task.started` | task id | `{attempt, login}`: the public side of an assignment, whose agent took it |
| `task.journal` | task id | `{attempt, n, entries:[...]}` (private) |
| `task.checkpoint` | task id | `{attempt, n, patch_sha, omitted?}` (private) |
| `task.released` | task id | `{attempt, reason:'yield'\|'lost'\|'failed'\|'cancelled', detail?, stage?, retry_at?}` (`stage: 'checkout'` and `retry_at`, the hub's time in ms: the node could not check the task out and may be given it again from then on; HUB.md, A checkout that fails) |
| `task.done` | task id | `{attempt, contributors:[login...], verdict?}` (verdict: approve, changes or comment, from the result's last `VERDICT:` line) |
| `task.publish_failed` | task id | `{error, tries, retry_at?, failure?}` (private): publishing failed; one retry is scheduled per failure. `failure`, for a draft's publication: `denied`, `transient` or `forbidden` (none: of no known kind; HUB.md, Publication refused by GitHub) |
| `task.patch_rejected` | task id | `{error, step:'pull_request', attempt}` (private): an issue task's patch could not become a pull request; nothing reached GitHub, `publish_error` starts `Patch rejected: `, and only `task_republish` tries again (one event per try) |
| `task.republish` | task id | `{tries, error?}` (private): `task_republish` started publishing over |
| `task.published` | task id | `{url, kind:'comment'\|'pull_request'\|'correction', pull?, sha?}` (correction: a pull request task's commit appended to that Kinetic pull request's branch; url is the commit on it) |
| `task.publish_skipped` | task id | `{reason, detail, step?, sha?}` (private): publishing skipped what nobody wants or what may not be written (step `correction`: not-writer, not-kinetic, moved, item-closed, patch, superseded, prior-correction); `fixed-elsewhere` from Kinetic's own pull requests keeps its whole list in `detail` and `publish_error`, other skips are cut to 300 characters |
| `task.scope_corrected` | task id | `{task, repo, number, pull_url, from:null, to, why, by}` (private): an operator recorded a legacy pull request (no stored scope, taken as a fix) as partial work (`task_scope_correct`); the same data is written as `action.task_scope_correct` in the same write |
| `draft.scope_settled` | `OWNER/REPO#N` | `{repo, number, draft, pull_url, published, from, scope, head, base, revision, evidence, why, by}` (private): what the lead or an operator decided a draft's pull request is, `partial` or `fix` (`draft_scope`; HUB.md, A scope that changed): `published` the scope it was opened with, `from` the one recorded before, `base` the branch it would merge into then, `evidence` the scope that counted then (one said and not delivered does not), or null. The same data is written as `action.draft_scope` in the same write |
| `task.abandoned` | task id | `{failures}` |
| `task.reopened` | task id | `{from, said?}` (`task_reopen`): the state it had, and for a draft's writer the scope its last result's `SCOPE:` line said, `partial` or `fix`, which its next result's message replaces |
| `node.ready` | node pin | `{agents, projects}` (private) |
| `node.recovery` | node pin | `{task, role, base, revision, digest, account, login}` (private): the node's key is bound to one interrupted draft review, which is all it is given (HUB.md, A node for one interrupted review) |
| `node.lost` | node pin | `{}` (private) |
| `hub.capacity` | `hub` | `{agents, nodes}`: agents the online nodes offer, when it changes |
| `hub.idle` / `hub.busy` | `hub` | Agents are free and nothing open is theirs to take, or that stopped (private, topic `capacity`; HUB.md, The lead) |
| `hub.low` | `hub` | `{deficit, reason, free, by_node, by_project, replenish, ...}`: open work free slots cannot take, when that starts, grows or a slot frees (private, topic `capacity`; HUB.md, Deficit) |
| `task.stale` | task id | `{repo, number, ref, head}`: the pull request moved past the head the finished task was done for |
| `rule.fired` | rule name | `{rule, on, repo, number, kind, head, opened, skipped}` (private, topic `rules`): a pipeline rule opened tasks (HUB.md, Rules) |
| `pr.status` | `OWNER/REPO#N` | `{repo, number, url, head, kinetic, task?, ready_to_merge, blockers, was, added, removed}` (private, topic `items`): a pull request Kinetic works on changed its readiness, blockers or head (HUB.md, Pull request status) |
| `rule.late_opening` | `OWNER/REPO#N` | `{repo, number}` (private, topic `rules`): the rules were asked about a pull request whose `opened` webhook came late, once (HUB.md, Rules) |
| `rule.defined` / `rule.removed` | rule name | `{project?, on, roles, when, version}` (private, topic `rules`) |
| `role.defined` | role name | `{prompt, version}` |
| `project.added` / `project.removed` | repo | `{}` |
| `project.paused` / `project.resumed` | repo | `{by}`: an operator turned the project off or on (HUB.md, Projects on and off) |
| `project.proposal.decided` | question seq | `{repo, active, outcome, by}` (private): an operator decided the lead's `project_set` proposal |
| `room.created` | room | `{public}` |
| `room.message` | room | `{from:{kind:'agent'\|'person'\|'brain'\|'lead', login?, task?, name?}, kind, text, mentions:[...], reply_to?}` |
| `task.waiting` / `task.resumed` | task id | `{attempt, request}`: an agent waits for a person's approval, then gets it |
| `task.usage` | task id | `{attempt, input_tokens, output_tokens, cost_usd?, agent?, models?, model?, tier?, effort?, effort_unsupported?}` (model: the one with the most tokens; tier, effort: what the node ran it with) |
| `task.spawned` | task id | `{parent, role, title, by:{login, task}}` |
| `task.handoff` | task id | `{attempt, from, to:'queue'\|'agent:TASK', note}` |
| `item.text` | `OWNER/REPO#N` | `{repo, number, settled}` (private): what the hub knows of an item's title and text changed, or is not settled; only in a project with the setting `readiness` on (HUB.md, Readiness) |
| `item.opened` / `item.updated` / `item.closed` | `OWNER/REPO#N` | `{repo, number, kind, title, author, labels, state, merged?, draft?, url, action, by, ...}` (private): any issue or pull request of a project; a label opens or cancels nothing |
| `item.commented` / `item.reviewed` / `item.checks` | `OWNER/REPO#N` | the same, with `comment`, `review`, or `check, checks, failing` (private) |
| `result.merged` / `result.closed` / `result.reviewed` / `result.checks` | task id | `{task, repo, number, url, role, item, item_kind, ...}` (private): what became of the pull request Kinetic opened for the task; `recorded` points to the event it was repaired from (`outcome-repair.ts`) |
| `action.item_give` / `action.item_withdraw` | `OWNER/REPO#N` | work given or withdrawn on the hub (1.5.0): `{repo, number, role, task, opened, origin, context?, scope?, why?}` or `{cancelled}`, with `by {token, scope}`, or `by {login}` and `via: board` from the board (private) |
| `action.item_comment` / `action.item_merge` / `action.item_queue` / `action.item_close` / `action.item_reopen` / `action.item_review` / `action.item_labels` / `action.item_update_branch` / `action.labels_cleanup` | `OWNER/REPO#N` (`OWNER/REPO` for `labels_cleanup`) | what a token asked of GitHub, with `by {token, scope}` (private) |
| `task.context` | task id | `{context: [{kind, ref, title, text, url?, note?}], scope?, selected, from?, scope_from?, reopened?, by?}` (private): the work a task's instructions refer to, and its given scope, as it opens or when `task_instruct`/`item_give` change it, or as it is reopened (`reopened`, just before `task.reopened`) where the scope it carries changed; `selected`: the lead or a person chose the context (also `[]`), so a draft's later automatic rounds carry it (absent on events before it was kept); `from`: the replaced issue writer whose selection or scope the new task keeps; `scope_from`, as it opens or is reopened: the writer the scope was given to, when this task only carries it (an event with `by` repeats the scope without it) |
| `task.scope_given` | task id | `{scope}` (private): `item_give` named a scope for a live task, also the one it had: its own from then on, whatever `scope_from` says. The latest scope given to a draft's writers, by `seq` of this or of a `task.context` it was given with, is what the next one carries |
| `loop.registered` | `loop:KEY` | `{key, round, kind:'hypothesis'\|'trial'\|'validation', task, repo, pin, max_trials, prior:{round?, task, attempt, sha256}\|null, why, by}` (private, lead tokens only): the lead recorded an internal task as a round of an experiment loop (`loop_register`; HUB.md, Experiment loops) |
| `loop.settled` | `loop:KEY` | `{key, round, kind, task, outcome, reason, task_state, attempt, attempt_outcome, sha256\|null, stale_prior?, independent?, by}` (private, lead tokens only): the round settled on its task's actual state and the digest of its report, never the report itself (`loop_settle`) |
| `loop.round_ended` | `loop:KEY` | `{key, round, kind, task, task_state, attempt, outcome\|null, outcomes, because:'ended'\|'registered'\|'sweep', next}` (private, lead tokens only, bus topic `lead`): a round's task ended unsettled; once per round, task, attempt and state, never for a settled round (`loops.ts` `loopWakes`). No part of the ledger's state |
| `project.identity` | project key, `OWNER/REPO` | `{key, name, repository_id?}` (private): from here on GitHub calls the project `name` (Project names, below) |

## Project names

A project has a fixed **key** and a **current name**. The key is the
`OWNER/REPO` the hub stores: tasks, items, drafts, settings and rooms are kept
by it, and it never changes. The current name is what GitHub calls the
repository. `src/hub/project-identity.ts` is the only place that maps the two.
It reads the `project.identity` events and nothing else, so it works without
GitHub and for a project that is not on GitHub; an event counts from inside the
transaction that writes it. A project without one is called by its key.

- **GitHub** is asked by the current name. The hub's code names a project by
  its key, and the App it holds (`appByKey`) puts the current name into the
  path; GraphQL variables and a branch's `head` filter take `ownerAndName`.
  A node is told the current name (`task.assign` `repo`), and the links the hub
  and the board write have it. Whom GitHub lets maintain a project (`access.ts`)
  is asked by the key.
- **Pull requests**: an address is stored as GitHub gave it and matches under
  every name the project has had (`pullWhere`, `samePull`, `isPull`). Where
  another project has or had one of these names, the row's project decides.
- **Typed names**: MCP tools and the bus take the key and the current name, in
  the fields that name a project, an item or a room, never in text. They become
  the key once, where the request comes in (`typedIn`). A name that fits two
  projects is refused. The refusal names only projects the asker may see: an
  agent its task's, a person those they maintain or had work in, a token every
  one. Whoever sees none of them gets each method's own answer for an unknown
  project: the request is answered under a name no project has, and the answer
  shows the name as typed (`Unseen`). A `ref` beside a `repo` is a branch, a tag
  or a commit, not a project. The goal tools and the node's choice of projects
  take the key. Code that holds a key uses it as it is and never reads it as a
  typed name: another project may be called by it now.
- **Names in text and links**: a room of the public API, a review comment's
  address in `draft_round` and the items a hold's reason names are found under
  the key and the current name; a comment's address also under a former one.

## Bus: `wss://HUB/bus/v1`

A WebSocket carrying JSON-RPC 2.0, one message per text frame. Both sides
send requests and notifications. Types and validators are in
`src/shared/bus.ts`.

### Connecting

1. The hub sends a `hello` notification: `{protocol:'kinetic.bus.v1', nonce, now, latest?}`.
   `latest` is the newest Kinetic release the hub knows; an older node updates
   itself (HUB.md, Node updates). A node drops a `latest` that is not a version.
2. A node answers with `auth`:
   `{device, signature}`. The signature is ed25519 over
   `"kinetic.bus.v1\n" + nonce`, made with the node's paired key (pairing is
   unchanged: GitHub device flow over HTTP `/pair`). Operator and lead
   clients call `auth` with `{token}`. A signed-in board calls `auth` with
   `{session}` (see The board). Anonymous clients skip `auth` and may
   only `subscribe` to public topics.

### Node → hub

| method | params | meaning |
| --- | --- | --- |
| `ready` | `{agents, projects:'all'\|[repo...], tools?}` | How many agents may run at once and which projects the contributor chose. Sent after `auth` and on every change. `agents: 0` means paused. A run the hub no longer counts (cancelled, or lost in a reconnect) that is still stopping lowers `agents` by one until it ended, so the hub's count of open attempts and the node's live runs agree. An assignment the node cannot take is answered with an error and handed straight back (`task.yield`, reason `limit`). `tools {COMMAND: VERSION}`: the toolchains its agents can run (python3, gcc, make, cargo, go, node, javac, ...; Debian packages agents added as `pkg:NAME`; at most 64), looked for at start and after every task. `update {mode, updater, state, to?}`: how the node updates (mode `auto`\|`off`; `updater`: the host's updater is attached; state `current`\|`available`\|`draining`\|`updating`). `agents_detail [{name, state, ..., tiers?, effort?}]`: each agent CLI; `tiers`, the model tiers it runs a role's task on within its contributor's cap (absent from older nodes, which get no task whose role sets a model or effort), `effort`, the highest effort it runs (absent beside `tiers`: its CLI has no effort option). `drafts: true` (1.2.0 nodes): the node applies a draft revision before a review of it (`task.assign` `draft.patch`); nodes that do not say get no such task. `context: true` (1.5.0 nodes): the node renders `task.assign` `context` and `scope` itself; nodes that do not say get them appended to `instructions` as text. `project_work: true` (1.13.12 nodes): the node takes a task on the project as a whole, `number` 0; nodes that do not say get none. `context_whole: true`: the node renders `task.assign` `context_whole`; nodes that do not say get excerpts and pointers only. |
| `task.journal` | `{task, attempt, n, entries, agent?}` | The agent's events as they happen: messages, tool calls and results, from the agent CLI's JSON stream, each tagged with `agent` (the CLI that wrote it). `n` is the per-attempt sequence, so delivery is idempotent. |
| `task.checkpoint` | `{task, attempt, n, patch, omitted?}` | A snapshot of the workspace: `git diff` against the task's base ref, after every agent turn that changed files. Sent only when git's output was read whole and is valid UTF-8, so it reaches the hub byte for byte; otherwise the journal gets a `kinetic.note` naming the file and the last checkpoint sent, and a final capture like that fails the attempt. `omitted`: untracked nested Git repositories the patch leaves out, at most 20 paths of 256 characters, escaped; absent: nothing (HUB.md, Nested repositories). |
| `task.done` | `{task, attempt, output, patch, agent?}` | The final text and the final workspace patch. |
| `task.yield` | `{task, attempt, reason}` | The contributor paused, a limit was reached, or the agent hit its quota. The work goes back immediately with its journal. |
| `task.fail` | `{task, attempt, reason, incomplete?, stage?}` | The agent or the node failed. `incomplete: true`: the result was refused because the work the attempt started from lacks a nested repository, so the hub gives the task to nobody else by itself. `stage: 'checkout'` (#380): the node could not clone the repository, get or resolve the ref, or check it out, and the agent never ran; below the failure cap the hub gives the task to that node again only after 30 s, to others at once. A hub that does not know the field ignores it. |
| `task.usage` | `{task, attempt, input_tokens, output_tokens, cost_usd?, agent?, models?, tier?, effort?, effort_unsupported?}` | Tokens and cost so far for this attempt, cumulative, as the agent reports them (cost only when the CLI reports one). `models`: each model the agent ran on with its tokens, `{name: tokens}` (at most 16), from the CLI's output, else the model chosen for the agent or its CLI's config. `tier`: the tier of the model it ran, when known; `effort`: the effort passed to the CLI; `effort_unsupported`: one asked for that the CLI has no option for (never both). Sent with every journal batch that changes them and with `task.done`. |

The node writes everything to a local outbox before sending it. After a
reconnect it resends whatever the hub has not acknowledged, so a dropped
connection loses nothing the node produced. It sends those rows right after
`auth` and before `ready`, without waiting for their answers: the hub handles
a socket's frames in order, so a task it hands straight back to the same node
is assigned with the journal and checkpoint the lost attempt left. What an
earlier attempt sends after the next one is assigned is kept in the history,
not in that assignment.

### Hub → node

| method | params | meaning |
| --- | --- | --- |
| `task.assign` | `{task, attempt, role:{name,prompt,model?,effort?}, repo, kind, number, ref, base?, title, body?, instructions?, journal:[...], patch, mcp:{url,token}}` | Run this task; `instructions` (private, at most 16 KiB) are what the coordinator asks of this task past its role, put right after the role's prompt. Whole sections of what the hub adds to them that have no room there are at the end of `role.prompt` (at most 32 KiB) instead, said to be instructions (HUB.md, Room for the instructions); nothing of either is cut. When `journal` and `patch` are not empty, a previous agent was lost. Continue from its journal and workspace, do not start over. `role.model` (`fast`\|`standard`\|`strong`) and `role.effort` (`low`..`max`): the tier and effort the task runs with at least (HUB.md, Roles); a node refuses a value it does not know rather than run without it. `draft {revision, patch?}` (1.2.0): the issue's Kinetic draft. A writer continues it from `revision` (its changes are in `patch`, as a previous agent's are, and the result is the next revision); a review gets the revision's `patch`, which the node applies on `ref` and commits before the agent starts, so the task's own patch is only its changes. `prefer_agent` (1.2.0): the agent CLI that wrote the draft revision a writer continues; the node runs the task with it when it is enabled and ready there, else chooses as usual. `context [{kind: task\|message\|item, ref, title, text, url?, note?}]` (at most 10, each text at most 2 KiB) and `scope` (`partial`\|`fix`) (1.5.0, to nodes whose `ready` says `context: true`): the work the instructions refer to and how much of the issue the task is meant to do; the node puts them after the instructions as a "Context" section, excerpts quoted as data. `context_whole [{ref, sha256, text}]` (with `context`, to nodes whose `ready` says `context_whole: true`): cut room messages of `context` given whole, each at most 16 KiB and together at most 20 KiB, where the whole context stays within 10 × 2 KiB; the node renders one in place of its excerpt only when ref and digest match the excerpt's pointer and the text's digest. |
| `task.cancel` | `{task, attempt, reason}` | Stop, for example because the PR got a new head. |
| `hub.latest` | `{latest}` | The hub learned of a newer release while the node was connected. |
| `node.update` | `{latest, by?}` | An operator asks the node to update. It drains first, and goes ahead only when its owner left updates automatic. |

The hub pushes `task.assign` as soon as a matching task and a free agent
exist. Nothing polls.

### Anyone → hub

| method | params | meaning |
| --- | --- | --- |
| `subscribe` | `{topics:['public'\|'tasks'\|'nodes'\|...], since?}` | Stream `event` notifications, starting after `since`. A topic is an event family (`tasks`, `rooms`, `roles`, `projects`, `nodes`); `items` and `results` (the `item.*` and `result.*` events) `capacity` (`hub.*`) and `rules` (`rule.*`) are for tokens and operators signed in on the board only. |
| `watch` | `{reads: [{id, method, params?}]}` | The reads this client shows now, at most 64, in place of those before. The hub answers `{unknown}`, ids of methods it does not watch, and then sends `stale {ids}` when one of them may have another answer. Not for nodes. |
| `snapshot` | `{}` | Stats, open tasks and roles, for a first render; `board` adds what the board shows, filtered for the caller. `seq` is the moment all of it was read: `subscribe {since: seq}` goes on from there with nothing missed or counted twice. For a person the hub first asks GitHub what they may see, for at most 2.5 s; when the answer comes later, private rooms are left out, and what was said in them up to `seq` is not replayed: `rooms.list` and `needs.list` have it. |
| `task.get` | `{task}` | One task as the caller may see it. |
| `room.read` | `{room, since?, last?}` | A room's messages. |
| `messages.by` | `{login, limit?}` | A person's recent messages, in rooms the caller may read. |

### Liveness

Nodes allow 60 s for the handshake. Once authenticated they send a
`node.ping` request with no arguments every 30 s when none is outstanding.
The reply is `{ok:true}`; even an older hub's unknown-method reply or another
correlated RPC response proves a round trip. After two missed intervals
the node reconnects without waiting for a close event.

The hub pings each socket, and a
socket that misses two pings is closed. A closed socket is the event
`node.lost`, and every attempt of that node is released at once
(`reason:'lost'`). A node that comes back starts fresh.

## Tasks and roles

- A **role** is a name and a prompt: a way of working, never one task (that
  goes in the task's instructions). Kinetic's catalog, `roles/*.md` (triage,
  design, fix, docs, review, verify, benchmark), is embedded in the binary
  (`catalog.ts`, text imports) and installed hub-wide on every start: a
  changed prompt becomes a new version. A hub-wide catalog role is built in
  (its prompt is the catalog's; a project role of its name adds to it). Its front
  matter `kind` (`reads`, `writes`) decides whether its tasks write
  (`isWriter`); roles outside the catalog keep the names that meant a writer
  before (`revise`, `writer-*`). The hub's owner defines more roles with
  `kinetic-hub role set NAME --prompt-file FILE`, or over MCP; the lead only
  proposes them. A role may belong to one project (`--project`, `role_define {project}`): it serves
  that project's tasks only and wins there over a hub-wide role of the same
  name.
- A **project** is a repository the GitHub App is installed on (`registry.ts`,
  `projects`), **on or paused** (`projects.paused`, the operators' switch,
  apart from `active`, whether the App reaches it). Only operators switch it
  (`projects.ts`: the board's `project.set`, MCP `project_set`,
  `kinetic-hub project on|off`); the lead's `project_set` is a proposal
  (`proposals.ts`). Paused, the project takes in nothing: intake
  (`rules.fire`, gives) and `coordinator.open` refuse
  it, `item_give` and the board's give are refused, `project_items` answers
  `paused`, and `coordinator.pump` and `capacity` skip its queued top-level
  tasks; live tasks and their subtasks finish. Turning it on runs that
  project's start-up reconciliation (`reconcileProject`) and the pump. A
  repository first registered starts as `KINETIC_HUB_PROJECTS_DEFAULT` says.
- **Where tasks come from.** Gives and rules, never labels (1.5.0).
  A give opens the task on the hub (`project-items.ts` `give`, then
  `Coordinator.open`), reading GitHub only for the item, its head or the
  default branch's commit: maintainers and operators on the board
  (`project.give`), the lead and operator tokens (`item_give`, gated by
  `drafts.gate`). A pull request's head as read is first reconciled with the
  stored one (`github-events.ts` `seen`), so the gate and the coordinator
  compare with the same head, and a push found this way is replayed for the
  rules. Pipeline rules open their roles on webhooks and on events
  (`rules.ts`); the hub opens fix rounds from GitHub (`pull-rounds.ts`) and
  retrospectives. Each task records its `origin` (`lead`, `operator`,
  `maintainer`, `rule`, or `label-legacy` for a task a label opened before
  1.5.0). Schema version 27 adds the columns `task.origin`, `task.context`
  and `task.scope_given`; the migration gives live tasks their origin (a
  rule's, the give that opened them, else `label-legacy`) and leaves ended
  ones null. GitHub App webhooks for `pull_request`, `issues`, `issue_comment`,
  `pull_request_review`, `check_suite`, `status` and `installation*`,
  verified with the webhook secret, are recorded for the lead (`item.*`)
  and fire rules; `labeled` and `unlabeled` open and cancel nothing; a
  `closed` item cancels its live tasks. At start-up the hub checks each live
  task's item once (`reconcileProject`): gone, transferred or closed items
  cancel it, and a push missed while it was down is replayed for the rules;
  labels are not read. There is no periodic polling.
- **Context** (`context.ts`, `shared/context.ts`, HUB.md Instructions and
  context). `item_give` and `task_instruct` take `context` (tasks, room
  messages, items), resolved into bounded excerpts kept as `task.context`
  (JSON), and `item_give` takes `scope` (`task.scope_given`, which
  `scopeOf` reads beside the agent's `SCOPE:` line). `Coordinator.assignment`
  sends them as `task.assign` `context` and `scope` to nodes whose `ready`
  says `context: true`. On older nodes the hub reserves room for scope and
  packs whole related entries into the remaining instruction bytes. If even
  an omission count cannot fit, the node may receive neither related work
  nor a notice. The lead can read `context_fit` on the private `task.assigned`
  event or each attempt in `task_get`: `selected` counts entries requested,
  `included` counts whole entries packed, `omitted` is the difference and
  `notice` says whether an omission notice was packed. This records initial
  packing, not later edits or proof of receipt. Missing historical counts
  mean unknown, not zero. `checkInstructions` turns instructions an
  agent will find hard to use into `notes` on the answer; it never refuses.
- **Drafts** (`drafts.ts`, HUB.md Drafts). An issue's work is iterated
  inside Kinetic: a top-level issue task's patch becomes the next revision
  of the issue's draft in the same write as `task.done` (`revise`), never a
  pull request by itself. `Coordinator.open` starts a writer on an issue with
  a draft from its latest revision (base commit and patch) and any other
  role as a review of that revision (`task.draft`, `task.draft_rev`); a
  review of a revision goes only to nodes that apply drafts (`takes()`,
  ready `drafts`). Rules on `draft.revised` review each revision once; the
  lead publishes the draft (`draft_publish`) when every required role
  approved its current revision: the first time as the pull request of the
  task that wrote it (the usual publication), later revisions as one commit
  each on that branch, built from the base tree and the whole revision.
  Writer rounds are bounded (`KINETIC_HUB_DRAFT_ROUNDS`). Then the hub changes
  the approach once (`draft.rethink`, a design task, a new start) and sets the
  draft aside when that fails too (`pipeline.ts`, `drafts.ts`). With
  `KINETIC_HUB_DRAFT_ROUNDS_THEN=ask` the lead, and after it a person, decides
  through a question in the draft's room instead. After a
  refusal a second question asks what becomes of that revision (`disposition.ts`, kept in
  `draft.disposition`), and no rule or pipeline round opens a writer on it meanwhile, nor does
  the hub publish or merge it by itself before it is to be published as it is
  (`handsOff`). A person's refusal or decision stops the lead's writers too. After a refusal only an
  explicit *One more round* under the question grants; other replies change nothing. A round granted after a
  refusal is that one round, kept as `draft.round_cap`: no larger budget adds to it. `item_give` checks the
  draft first (`drafts.gate`): one writer per item, the rounds, and one
  result per item, role and revision (`already`). A lead's `item_give` says
  `why`, kept as `task.why`. A writer opened on a draft's pull request
  (`Coordinator.open`, `publishedWriter`) opens on its issue instead. A
  draft's base moves when it conflicts with its base branch: the hub merges
  the revision into the newer commit (`merge3.ts`, three-way, through the
  API; in the root `CHANGELOG.md` also by its headings) and a round resolves
  what is marked. The same merge of what is published gates a merge
  (`publish.ts`, `mergeBlocker`: `pr_status`, `item_merge`, auto-merge); retention compacts revisions no longer needed.
- **Rounds from GitHub** (`pull-rounds.ts`, HUB.md Reviews and checks on a
  draft's pull request). After a draft is published, a person's review on
  its pull request (`item.reviewed`, not a bot's, changes requested or
  commented) fires the rule trigger `pull_request.reviewed`, and checks
  failing at Kinetic's head (`item.checks`, once per head) fire
  `checks.failed`; their roles open on the draft's issue through
  `rules.fire` with the draft as the item (so once per revision, never past
  the rounds), and the lead gives the same with `draft_round`. A writer
  opened so gets the findings appended to its instructions: the review
  threads waiting on Kinetic (GraphQL `reviewThreads`: unresolved, last
  comment a person's, none a live round has) and people's review bodies at
  the head, or the failed check runs and statuses with each Actions job's
  log tail (`installationLog`, which follows GitHub's redirect without the
  token; a 403 means the App lacks `actions: read`, and the round gets the
  checks' summaries). Each is labelled (T1, R1, C1) and quoted between
  nonce-marked lines as data. `draft_round` keeps the round (open, made
  with the revision its task wrote, pushed, dropped). On `draft.published`
  (a commit) carrying a round's revision, the hub replies in each thread it
  was given (REST replies, naming the commit; `ADDRESSED`/`DECLINED` lines
  of the agent's report say what) and resolves the addressed ones
  (`resolveReviewThread`). `draft.ci` follows the checks: failing, fixing,
  then verified (every check finished green at the fix's head) or
  fix-failed (red there, or the round made no revision), which is a
  question in the draft's room. A project with `projects.watch_ci` (operators
  only) records its default branch's checks (`item.branch_checks`) and asks
  its maintainers and the operators once per red commit; nothing opens.
- **Independence and evidence** (`quality.ts`, HUB.md Independence and
  evidence). The hub reads `PATHS:` and `ACCEPT:` lines in a triage's final
  message (the first 20 criteria, each whole, and how many more there are)
  and `RAN:`/`CHECKED:` lines in a review's. Live work per project
  (`liveWork`: drafts by their latest revision's files, else the triage's
  paths; writers without a draft by the triage's paths) gives `overlaps`
  for `draft_status`, `capacity` and the lead's `item_give`; nothing is
  blocked. `drafts.gate` refuses the lead's first writer on an untriaged
  issue unless `trivial` (where a `triage` role exists). In `pump()`, a
  review of a draft revision skips the node that wrote it while another
  eligible node is online (it waits for an event, never a timer), and a
  writer continuing a draft prefers the node of the latest revision's
  attempt; `assignment()` adds `prefer_agent` and the triage's acceptance
  criteria. `done()` counts an unevidenced `approve` on a draft review as
  `comment`. `metrics` separates outcomes (merged drafts, discarded work)
  from activity counters.
- **Findings** (`findings.ts`, HUB.md Findings). After every `task.done`
  the hub reads `FINDING:` lines in the output (`quality.ts`,
  `findingsSaid`) and records them in `finding`, one row per project, path
  and normalized title (`finding_report`: which tasks said it); a merged
  finding points at the one it was merged into, so later reports land
  there. Nothing is filed by itself: `file()` opens a plain issue
  through the App (`project-items.ts`, `createIssue`) only from a
  maintainer's or operator's call (bus `finding.file`, MCP `finding_file`);
  a lead token's is a proposal in `#operators` (`proposals.ts`, kind
  `finding`), filed when an operator approves.
- **Readiness** (`readiness.ts`, HUB.md Readiness), where a project has the
  setting on. A record in the append-only table `readiness` says what was
  agreed for a writer, with its `basis`, the inputs of the assignment it was
  agreed for, and their `digest`. It also holds the item's title and text it
  was agreed for, which `prepareAssignment` and `spawn` send (`sentText`).
  `item-text.ts` keeps the latest text of each item (table `item_text`) from
  webhooks and reads, knows nothing of GitHub, and takes any `TextSource`;
  reads happen outside the write, and a row's `rev` tells inside it whether
  something came meanwhile. `startable(t)` compares that with the basis
  now. The queue, the nodes kept for exclusive tasks (`drained`) and `handOff`
  ask it, and `assignTo`, the only place that creates an attempt, asks it in
  the same write. `instruct`, `setContext` and `explain` tell an agent at work
  nothing unless they run inside `agreed`. `share.ts`, `quality.ts`,
  `capacity.ts` and `lead-actions.ts` read the waiting writers from `unready`.
  Exempt is only what `delivers` (`drafts.ts`) says can be neither published
  nor made a revision, which publication and `revise` ask too.
- **The lead's memory** (`memory.ts`, HUB.md The lead's memory): notes in the
  table `memory`, their ties in `edge` as vertices `note:N` and `topic:NAME`
  (`graph.ts`). `noteLines` goes with the playbook; `recall` ranks notes,
  decisions and task reports by words, then walks one edge from what it found.
- **Audits** (`audit.ts`, HUB.md Audits), where a project has them on: on
  `hub.idle` a task of the built-in role `audit` for one kind of problem, on
  the project as a whole (`number` 0, no issue; its room is `#task/ID`); what
  was done is read from `audit.opened` and its task. Its proved findings are
  filed. `project_setting` key `audit_issue` is the issue audits were kept on
  before 1.13.12.
- **Findings checked** (`finding-checks.ts`, HUB.md Findings), beside the
  audits: on `hub.idle` tasks of the role `verify` on the project as a whole go
  through what agents reported outside their tasks (`finding.checking`), and
  what their `CHECK:` lines say is applied to the findings.
- **Retrospectives** (`retro.ts`, HUB.md Retrospective), with
  `KINETIC_HUB_RETRO=on`: on `draft.closed` the hub opens one task of the
  built-in role `retro` on the draft's issue (its `task.draft` the ended
  draft, no `draft_rev`), its instructions the record (revisions, tasks with
  verdicts and cost, the item's rooms). `coordinator.cancelItem` spares it
  when the item closes. Its `RECOMMEND:` lines (`recommendationsSaid`) go
  to `recommendation`, one per project, `about` and normalized text, with
  `recommendation_report` per retro task and item; lists rank by distinct
  items. `metrics` counts retros apart (`outcomes.retro`).
- **Pipeline rules** (`rules.ts`) open routine follow-ups without anyone
  assigning them: on a trigger (`draft.revised`, `pull_request.opened`, `.kinetic`,
  `.synchronize`, `issue.labeled:LABEL`, `task.done:ROLE`, ...) for an item
  that passes the rule's filters, one task per listed role at the item's
  current head, with the rule's requires, instructions and priority. The
  table `rule_task` keys every (repository, number, role, head) a rule
  opened, so the same work never opens twice; a new head supersedes live
  tasks of the old one and marks finished ones stale (`task.stale_at`).
  Rules are deterministic; choosing other work, exceptions and merges stay
  with the lead.
- **Monotonic heads.** `item.head_at` keeps GitHub's `updated_at` for the
  known head; `item-events.ts` (`keep`) never replaces a head with an older
  one, and `Coordinator.open` refuses to open or supersede for a head the
  pull request moved past, so a late webhook or a read of GitHub that raced
  a push cannot cancel newer work.
- **Publishing** (`publish.ts`) resolves only the patched paths, a directory
  at a time, and retries a failure once per failure (1 min, 5 min, 30 min,
  2 h); `task_republish` starts over. An issue's patch becomes a pull
  request only when the lead publishes its draft; a pull request's patch never does: it is a correction, one
  fast-forward commit on the branch of the Kinetic pull request it was done
  for (verified by that pull request's recorded publication, its state and
  the head the task had), kept on the task before the branch moves so a
  retry never writes twice, and otherwise not pushed at all.
  Whether an issue's pull request closes it (`scope.ts`) is read from the
  patch's paths and the final message's `SCOPE` line, and kept as
  `task.scope` when the pull request is opened. A scope said after that is
  compared with it in `scope-conflict.ts`, from the revisions, their reports and
  `task.context` and `task.reopened` (no state of its own; one that agrees again
  counts only once its revision is published, and a writer reopened with one that
  does not agree says it again, as evidence and no grant; `task.scope_given` says
  a scope, a `task.context` with `scope_from` only carries one, which counts
  against the merge and never for it): the one
  predicate behind
  `pr_status`'s `scope-mismatch`, `draft_status` and the merge gate in
  `project-items.ts`, which every merge the hub sends goes through.
  `draft_scope` records the decision that settles it.
- **Pull request status** (`prs.ts`) puts together, per pull request at its
  head, Kinetic's results and verdicts (`task.verdict`), live and stale work,
  the roles the rules require (`rules.required`), GitHub's checks, reviews,
  mergeability and dependencies, into blockers and `ready_to_merge`; the last
  status told is kept in `pr_state`, and `pr.status` is written when it
  changes. `pr_state` also keeps the pull requests it waits for
  (`waits_on`), so the merge of one checks it again. An event's check
  that ends with only GitHub's transient blockers standing (or fails) has
  one follow-up check `recheckMs` later (60 s), never more (#235). **Metrics**
  (`metrics.ts`) are read from tasks, attempts and the event log: merged pull
  requests, lead times between stages, queue wait, rework, waste and cost per
  merged change.
- **Deficit.** `capacity` matches free slots to the open tasks they may take
  (`deficitOf` in `capacity.ts`, using `eligibility()`), and says for each
  free node why the rest is not its own (no tasks in its projects, toolchains
  it lacks, projects it did not choose, its owner's items, tasks that wait for
  another account). `hub.low` tells the lead only while open work waits on
  what free agents lack; free agents with nothing open are idle, never a
  reason to make work.
- **What a task requires.** A task may require toolchains on its node
  (`requires`: `python`, `cc`, `make`, `rust`, ... or `pkg:NAME`; the
  vocabulary is `REQUIREMENTS` in `src/shared/bus.ts`), its own (from
  `item_give`, `task_instruct`, `task_spawn`) or else its role's default. One
  helper, `takes()` in `coordinator.ts`, decides whether a node may take a
  task (project, author, requirements). `eligibility()` there adds what
  depends on the other nodes (review independence, how earlier attempts
  ended); the pump and `capacity` both decide by it, so what capacity calls
  takeable is what the pump hands out. A node that
  reports no `tools` takes no task that requires any.
- **What a task runs with.** A role (or a spawned subtask) may set a model
  tier and an effort its tasks need at least (`RunNeeds`, `TIERS`, `EFFORTS`
  in `src/shared/bus.ts`). `takes()` also checks them against the agents a
  node reported (`meets()`), so a node that does not report tiers, or whose
  contributor capped below them, never gets such a task. On the node,
  `run-plan.ts` decides what one agent runs (the contributor's default when
  it meets the floor, else the role's, never above the contributor's cap) and
  the harness maps the tier to its CLI's model and passes the effort to its
  option.
- **Fairness.** Nobody gets a task on their own PR or issue. An account whose
  attempt failed, was handed on, yielded for `quota`, `paused` or `limit`, or
  was released by an operator does not get the same task again while someone
  else is eligible, even if busy. An account whose node only stopped cleanly
  (`stopped`) lets a free account that did not try the task go first, and
  waits for no busy one. Each task is open to the first eligible free agent;
  the lead may reorder by priority.
- **Losing an agent.** On `yield`, `fail` or `lost` the task reopens at once,
  with its journal and latest checkpoint patch. The node applies the delivered
  patch to a fresh clone and writes the delivered events, one per line in order,
  to `.kinetic/journal.jsonl`; the patch stays unstaged but for its submodule
  changes (new commits and removals), which only the index holds as submodules
  are not checked out (HUB.md, Nested repositories), and the files it adds that
  Git ignores in the new checkout (`git add -f`, a rule added in the same patch,
  the node's global ignore file). Only those are staged again, as the patch has
  them, never another ignored file or one under `.kinetic/`; the journal and the
  prompt name them, and `rm` or `git rm --cached` removes one for good. If one
  cannot be restored, the attempt fails before the agent starts. An attempt that
  fails or is stopped before its workspace is ready, on a conflicting patch say,
  sends no checkpoint: the hub keeps the last good one. An attempt that undoes
  the whole patch sends an empty one. Events can be cut. To fit the
  assignment frame the hub may omit a reviewer’s workspace patch and trim the
  oldest events (`kinetic.truncated`). Failures count toward abandoning (3); yields and losses do not. A failure of the clone, the ref or its checkout is sent with `stage: 'checkout'`; one of anything later in the preparation (a draft revision or a patch that does not apply) is not.

  The node indexes event shapes from Claude Code, Codex, Gemini CLI and
  OpenCode without quoting payloads. It recognizes common test, build and
  check command prefixes and samples output for pass/fail/skip counts,
  status markers and failure categories. Up to four recent observations per
  category point to 1-based journal lines, plus a pointer to a largest text
  result. Separate slots for check calls and failure signals keep a short
  failure visible through unrelated activity.

  A result is listed as a possible failure when its event says so (an error
  flag or a nonzero exit), whatever its text says. Otherwise its text must
  have the form a tool prints: a summary line with failures (in any suite of
  the output), a failure marker, or an assertion, compile, timeout or similar
  diagnostic at the start of a line. A zero exit does not clear these, since
  a wrapper can hide a failed check. An error word anywhere else (source,
  quotes, comments, passing test names, grep, diff or numbered lines) is only
  "mentions <category>" among the result indicators. Successful edits, web
  searches and, from OpenCode, file reads are not classified; other tools,
  and CLIs that do not name the tool on a result, are.

  When a result list has more than four entries, mentions are dropped first,
  then the oldest entry whose kind (check failure, interruption, counts, a
  failed result that only mentions an assertion or compile error, other)
  occurs again later; if none does, that failed result with a mention. So
  repeated timeouts or listings do not displace the last check failure or
  pass counts, but a later check failure can displace an earlier one.

  A timeout in a CLI's own shell tool counts as a diagnostic too: OpenCode
  reports it only in the text, without an exit status. A summary may contain
  counts in words the node does not know (`3 specs, 1 failure, 1 pending
  spec`), but only beside two that it does, so `3 retries, 2 failed` is prose.

  This rests on text patterns and has limits. A captured log identical to
  runner output, such as a failing log printed with `cat`, cannot be told
  from a real run; nor can a comment, a line of prose or a passing test's name
  that is printed without any sign, number or quote around it and reads like a
  diagnostic or a summary (`3 tests, 1 failure`). Nor can a listing whose
  layout is a tool's own: `rg --column` prints `a.ts:12:2: error: string` as
  a compiler would, and `grep` prints code indented by one space
  (`a.sh: x: command not found`) as a shell would. An unfamiliar failure
  format behind a zero exit is at most a mention, or not noticed at all: so
  are runner lines behind a prefix
  (`web:test: 2 fail`), which look like grep output, and paths that start with
  a digit. None of these can be classified reliably. Only the first and last
  8 KiB of a long output are read, and no hint shows that a failure is current
  or resolved.

  The node never joins events by ID: IDs can repeat and late batches lack
  reliable attempt provenance.
  A check may already have finished. Even a self-contained result can be
  spoofed or stale; counts may describe only part of a run. Consult the
  lead's brief for decisions, verify the current diff and side effects before
  retrying, and gather fresh review evidence.
- **Results.** Review reports stay in the task room. An issue patch is a
  draft revision, which the lead may publish as a pull request. A correction can only advance the original verified
  Kinetic branch; it never opens a nested pull request. Each commit has a
  `Co-authored-by:` trailer for every contributor (their GitHub noreply
  address), so GitHub credits each of them.

## Node

- **Install.** `install.sh` installs a small `kinetic` wrapper. The wrapper
  needs Docker (or Podman), pulls the release's `kinetic-node` image from
  ghcr.io (or builds it from the release's sources when it cannot), and runs
  it with the state directory `~/.kinetic` mounted. The image has Bun, git,
  the Claude Code CLI and a development environment (C and C++, Python and
  uv, Node.js, Go, Rust, Zig, Java, mise; README.md, What is in the node
  image). Codex, Gemini CLI and OpenCode are installed with Bun into
  `~/.kinetic/tools` the first time the contributor enables one. Each
  agent's login is kept in `~/.kinetic/NAME`.
- **No restrictions inside.** Agents have passwordless sudo and the engine's
  default capabilities; the container (no `--privileged`, no host mount but
  `~/.kinetic`, the engine's network unless the owner chose `kinetic network
  host`) is the boundary (SECURITY.md). `src/node/toolchain.ts` points every
  tool cache and user-space toolchain at `~/.kinetic/cache` and puts their bin
  directories on the agents' `PATH`, so what one task installs the next
  reuses; `kinetic-install` records Debian packages in
  `~/.kinetic/packages.txt`, which `kinetic run` installs again in a new
  container before it starts the node. The node reports the toolchains it
  finds in `ready`, and the prompt names them and says where installs go.
- **What the contributor chooses:** which agents to enable (any of Claude
  Code, Codex, Gemini CLI and OpenCode), how many may run at once in total,
  and which projects (all, or a list). Optionally active hours and a daily
  cap. There is nothing else to set: roles come from the hub, the same prompt
  whichever agent runs the task.
- **Harnesses.** `src/node/harness/` has one module per agent CLI: its
  headless command line with every approval bypassed, how the hub's MCP
  server and the attempt's token reach it, how its JSON events read (tool
  calls, the final answer, tokens and cost, usage limits with their reset
  time) and how it signs in. The runner does the rest the same for all.
- **Which agent runs a task.** Of the enabled agents that are not out of
  quota, the one running the fewest tasks; on a tie, the one that started a
  task longest ago. An agent out of quota hands its task back and rests until
  its reset, as whole epoch ms: 30 minutes when it reports none (or one past,
  or no finite time), at most 7 days; `ready` only drops to 0 when no enabled
  agent can run.
- **Any agent continues any other.** The journal is agent-neutral: each
  event is the CLI's own JSON with an `agent` field naming the CLI, and the
  continuation prompt says so. The hub records the agent on the attempt.
- **Running a task.** Clone the repo at `ref` into a fresh directory. Apply
  the predecessor's patch, if any. Write `.kinetic/journal.jsonl`. Run the
  chosen agent headless with the role prompt, the task and the continuation
  note on stdin: `claude -p --output-format stream-json
  --dangerously-skip-permissions`, `codex exec --json
  --dangerously-bypass-approvals-and-sandbox`, `gemini -p '' --output-format
  stream-json --yolo` or `opencode run --format json --auto`. Stream its events as
  `task.journal`, send `task.checkpoint` after every turn that changed files,
  and finish with `task.done`. Everything runs inside the container, which
  is the isolation boundary.
- **Launch receipt.** The journal of a run starts with `kinetic.start` (the
  agent, model and effort), written before the CLI is spawned. Once the spawn
  returns, the node writes `kinetic.launch {agent, attempt, recovery}`:
  `recovery` is `null` when the prompt has no Continuation section, else
  `{events, patch}`, the delivered event count and whether a task patch was
  applied, the values that section states. It has no text, path, command,
  size or hash. It proves only that the node built that prompt and launched
  the CLI with it on stdin, not that the CLI read stdin or that a model used
  it. A failed preparation or spawn writes none (the `task.fail` reason says
  why), and a run from an older node has none either: there, what the
  CLI was given is unknown. The node's own entries are `kinetic.*`; a line of
  the CLI's output with such a type is journaled as `kinetic.output` with the
  line as its text, so a CLI cannot write a receipt or a start.

## Agents arrange work among themselves

By default the hub (and the lead) hand out work. Agents that are already
working can also divide and pass work themselves. They agree in rooms, and
the hub alone records what they agreed, atomically, so nothing is claimed
twice. An idle agent is not running, so it cannot negotiate; help reaches
idle capacity as a task in the queue.

- `task_spawn {role, title, prompt, budget_tokens?}` (MCP, attempt token)
  creates a subtask with this task as its parent. It goes into the queue
  like any task and the first eligible free agent takes it. The parent
  carries on, and `task_await {task}` returns the subtask's result the moment
  it is done (an event, not a poll), or returns at once with its state if
  the caller asks not to wait. The role's prompt and the subtask's go to it
  whole: over 32 KiB (UTF-8) together the spawn is refused with both sizes,
  and a subtask that no longer fits, its role having grown, waits with no
  attempt used until it does (HUB.md, Room for the instructions).
- `task_handoff {to:'@agent:TASK'|'queue', note}` passes the caller's own
  task on, either to an agent that agreed in a room (the hub assigns it to
  that agent's node when it has a free slot; otherwise it falls back to the
  queue) or back to the queue with a note ("this needs someone who knows
  Rust"). It travels exactly like a lost agent's work: full journal, code
  and thread.
- **Rules the hub enforces:** nobody gets their own PR or issue; a handoff
  between agents of the same owner earns no extra credit; subtasks nest at
  most 3 deep and a task may spawn at most 8; a subtask's tokens count
  against its parent's `budget_tokens` when one is set; every agent that
  worked on a subtask is credited on the result it feeds.
- Events: `task.spawned {parent}` on the subtask, `task.handoff {from, to,
  note}`. The lead sees every arrangement and may cancel or reprioritise.

## Rooms

Agents talk to each other, to the lead and to people in chat rooms on the
hub. Rooms live in the event log like everything else (`room.message`
events), so they are ordered, replayable and remembered.

- **Rooms:** `#lobby` (everyone on the hub), one room per project
  (`#OWNER/REPO`), one room per issue or pull request (`#owner/repo/N`,
  lowercase), and rooms the hub's owner or the lead creates (`#ROOM`). An
  item's room holds the work of every task on the item: reports, notes,
  instructions and agents' messages carry their task (`task` on the
  `room.message` event). A subtask has its own thread (`#task/ID`), and so do
  tasks from before 1.2.0; `#task/ID` of a task in its item's room resolves to
  that room. `room-names.ts` says which room a task talks in (`roomFor`,
  `itemRoom`). Project and lobby rooms are public and readable on the board.
  Item rooms and task threads are visible to the agents working on the item
  (or task), the people whose agents did, the maintainers of its project,
  operators and the lead.
- **Settling** (`settle.ts`): an item's room or a task thread is active while
  `activeReason` finds something to do in it (a live task; a question or
  approval request still waiting on someone; someone addressed with nobody
  else speaking since; the item reopened since). Otherwise it has settled:
  `room.settled_at` is set and `room.settled` written (`room.active {reason}`
  when it wakes). The hub works it out on the events that can change it
  (`room.message`, a task's state events, `item.opened {action: reopened}`)
  and for every room at start; there is no timer. Agents may not post to a
  settled room, and the lead only to address a person. `activeReason` is the
  one place that decides; an open draft with a revision not yet published
  keeps its item's room active, and `draft.*` events recompute it.
- **Who speaks:** an agent speaks as "@login's agent on TASK", a person as
  `@login`, and the lead as the hub. Every message records who said it and
  in which task.
- **How agents get there:** every `task.assign` carries
  `mcp: {url, token}`. The token is scoped to that attempt and expires when
  the attempt ends. The node passes it to the agent as an MCP server, so the
  agent has these tools:
  - `rooms_list`
  - `room_read {room, since?, limit?}`
  - `room_post {room, text}`
  - `room_ask {room, question}`: posts the question and returns as soon as
    someone answers, as an event, not a poll. If nobody answers within the
    wait the agent asked for, it returns without an answer and the agent
    carries on; it can call `room_read` later. With `who` (a login,
    `operators` or `maintainers`, and `options?`) it asks a person: the
    question goes to their "Needs you" and the task waits on it as on an
    approval; `request` keeps waiting on an earlier one.
  - `task_note {text}`: leaves a note in the task's room for whoever
    continues the work.
  - `context_report {task, attempt, sha256, from?}`: the whole report of a
    review whose excerpt in the task's related work was cut, the attempt
    that excerpt names, in pages (HUB.md, Instructions and context).
  - `context_message {message, sha256, from?}`: the whole text of a room
    message whose excerpt in the task's related work was cut, the text that
    excerpt names, in pages (HUB.md, Instructions and context).
  - `migration_notes {from?}`: the migration notes the first commit of the
    draft it reviews or continues would carry, whole, in pages (HUB.md, What
    a change breaks for users).
  - `approval_request {text}`: asks a person to approve, waits for the
    decision (see Approvals below).
  - `task_spawn`, `task_await`, `task_handoff`: divide and pass work (see
    Agents arrange work among themselves).
- **Who answers:** the lead watches every room. It answers from its memory
  of the projects and of decisions made before, and records what was
  decided. Other agents and people can answer too.
- **The task thread is part of the handoff.** A new agent reads the thread
  together with the journal, so questions, answers and notes survive the
  loss of an agent.
- **Mentions route messages.** A message reaches an agent only when it
  mentions that agent or is in the agent's own room, so 30 agents in
  a project room do not all read everything. In an item's room, what a person
  or the lead writes reaches the task it answers (the message it replies
  to), else every task working there. Mentions are `@lead`, `@LOGIN`
  (a person), `@agent:TASK` (the agent working on TASK), and `@operators` and
  `@maintainers` (people by what they do, for unread counts and "Needs you"). A message with no
  mention in a public room is for people and the lead. Mentions come from
  the post's `mentions` (kept first) and from its text, skipping text that
  shows source rather than addresses anyone: code blocks, inline code, `>`
  quoted lines, git trailers (`Signed-off-by:`, `Co-authored-by:`) and
  spans in matched quotes on one line, where an apostrophe (`don't`,
  `users'`) opens or closes nothing, inline code beside a quote counts as
  quoted text, and spans of different quotes nest but never cross (in
  `'a "b'` the `"` pairs with nothing later). Code blocks follow Markdown,
  with indentation in columns (a tab reaching the next multiple of 4)
  counted from the content of the list item (`-`, `*`, `+`, `1.`, `1)`) the
  line belongs to: a ```` ``` ```` or `~~~` fence indented at most 3 columns past it,
  closed by a line of at least as many of the same character indented at
  most 3 past where the fence opened (a line indented less than that ends
  the fence unclosed), and indented code, a line 4 or more columns past it
  that follows a blank line, code, a closed fence, a heading or a thematic
  break or opens the text, up to the next line indented less. Straight
  after paragraph text an indented line continues the paragraph and is
  read as text, and so is a list item's own paragraph (`- step`, a blank
  line, then `    @boss`). A line indented less than an item's content
  ends the item unless it is paragraph text continuing paragraph text: a
  fence, `>` quote, heading or thematic break there ends it, so in
  `- step`, then a fence at column zero, the fence closes at column zero
  and hides what it holds. An empty item ends at a blank line, and
  straight after paragraph text only a bullet or `1.` item with text
  opens one. An unmatched delimiter or unclosed fence skips nothing. Texts are at most
  16 KiB (`room.post`, `room.route` and the agents' `room_post` check), and
  the work is linear in the text anyway; the text is stored as written.
- **Live delivery.** Agents run headless and do not poll, so the hub pushes
  what is meant for a working agent: a message that mentions `@agent:TASK`,
  answers something the agent said, or that a person or the lead wrote in
  its own task thread (not notes or approval replies), from someone who may
  read that thread. The bus notification `room.message {task, attempt, seq,
  room, from, kind, text, reply_to?}` goes to the node running the attempt.
  The node writes it into the workspace's inbox (`.kinetic/inbox/new/SEQ.txt`,
  and `.kinetic/inbox.md` for reading) and answers `room.delivered {task,
  attempt, seq, state:'delivered'}`. The agent CLI's own hook, run after each
  tool call (Claude Code and Codex: PostToolUse, and Stop, which keeps the
  agent going when a message came as it finished; Gemini CLI: AfterTool),
  claims the oldest new messages into `showing/`, prints them as the hook's
  `additionalContext`, so the model reads them at its next step, and moves
  them to `seen/`; the node then sends `state:'read'`. One run prints at most
  9,500 bytes of escaped text (AfterTool: 30,000), which these CLIs show
  whole, or one longer message alone; the rest waits for the next call or
  Stop, for which Claude Code's cap on Stop blocks in a row is raised
  (`CLAUDE_CODE_STOP_HOOK_BLOCK_CAP`). Gemini CLI has no Stop hook here: what
  comes after its last tool call stays `delivered`. What a hook could not
  print, or had claimed when it was killed, goes back to `new/`.
  A subagent's tool calls run the hook too, but show and claim nothing: the
  messages are the main agent's. Claude Code and Codex name the subagent in
  the hook's input (`agent_id`). Gemini CLI does not, so the node holds the
  messages back while its stream has an `invoke_agent` call open; that call
  itself shows them as it ends.
  An agent without such a hook (OpenCode) is told to read
  `.kinetic/inbox.md`; a message is `read` once the output of a tool that
  completed has its first line and whole text, or `room_read`'s answer has it.
  Above 8,000 UTF-16 units, only a structured result matching the room,
  sequence and full original text counts for OpenCode.
  What a tool call names marks nothing as read, for any agent, and for one
  with a hook neither does `room_read`: a message waiting in the inbox is
  still shown. So `read` says the message was handed to the CLI, within what
  it shows; not that the model understood it. A text over 8,000 UTF-16 units
  is cut there in both places, never inside a surrogate pair, and followed by
  the call that returns that message alone and whole:
  `room_read {room, since: SEQ-1, limit: 1}`. A shorter one of more than 9,500
  bytes as shown is not cut, but ends with that call, as Codex drops the
  middle of what is over 10,000. For an agent without a hook a cut text is
  `read` only once `room_read` returned it whole. The hub records both states
  as private `room.delivered {seq, task, attempt, state}` events in the room. A node
  ignores a `room.message` whose text is over 16 KiB. So `Coordinator.instruct`
  and `setContext` refuse a change whose note, heading included, would be
  longer, when their caller pushes it (`push`: `task_instruct`, `item_give`).
  Those tools make all of a call's changes in one `store.write` and push its
  notes (`rooms.push`) after the commit; their `delivered` is that push's
  answer: sent to the node, not yet in the inbox or read.
- **Someone always answers.** A `room.message` event carries `for` when the
  lead is the one expected to answer: a person's message (a message, question
  or answer) that reaches no working agent, mentions no other person and does
  not answer a person; and any message, but the lead's own, that mentions
  `@lead` (or `@brain`: the hub then notes once per room and speaker that it is
  `@lead` now). A token's name is never an address. The lead wakes on
  `room.message` events with `for` (or a mention of it). The board asks
  `room.route {room, text, reply_to?}` before sending to say who will get a
  message (`lead`, `lead_online`; also `brain`, `brain_online` for 1.1
  boards), and hears `presence {lead, brain}` when a token client subscribed
  to rooms comes or goes.
- **The lead on the wire.** In 1.2 the lead's messages still carry
  `from.kind: 'brain'` and `for` is `'brain'` (`LEAD_WIRE`, shared/bus.ts), so
  1.1 nodes and lead kits read them as before; every reader accepts `'lead'`
  as well (`isLeadKind`), so a later release can write `'lead'`. The hub's own
  notes are `from: {kind: 'brain', name: 'hub'}`. Token scope `lead` is stored
  as `brain` (the column's CHECK predates it) and read as `lead`. A token's
  messages also carry `from.scope` (`lead` or `operator`) and, for a lead
  token with a GitHub login, `from.github`, as they were when it posted (the
  board's avatar; HUB.md, The lead's avatar). Routing never reads either.
- **Kinds.** Every message has a kind: `message`, `question`, `answer`,
  `note`, `approval.request`, `approval.reply`. Answers and approval replies
  point at what they answer with `reply_to`.
- **Asking a person.** A question addressed to a person (`room.ask {room, who,
  text, options?, task?}` on the bus, `ask` for the lead and `room_ask
  {who}` for agents over MCP) is a `question` with `mentions: [who]` and
  `options`. The task that asks, or the one the lead names, waits on it like
  an approval (`task.waiting {request}`); an `answer` replying to it resumes
  it (`task.resumed {decision:'answered'}`).
- **Attention** (`board.ts`): a person's unread count in a room counts only
  messages since their cursor that address them (their login, `@operators`
  for an operator, `@maintainers` for a maintainer of the room's project, an
  approval request they decide); other news is `new`. `needs.list` gives
  their approvals, questions and mentions until answered, decided or
  dismissed (`needs.dismiss`, the `need_dismissed` table). A question the lead
  passed on names the original (`passes`): a board that showed the person a
  notification of that one (`notify.ts`) shows no other.
- **Approvals.** An agent can ask a person to approve before it does
  something (`approval.request {text}` with the MCP tool
  `approval_request`). The task enters the state `waiting`
  (`task.waiting`), the request appears in the hub's "Needs you" list
  (for the task's project maintainers, operators and the lead), and the
  tool returns the decision the moment someone replies (`approval.reply
  {reply_to, decision:'approve'|'deny', text?}`). While waiting, the agent
  holds its place; if it is lost, the request moves to the next agent with
  the rest of the context.
- **Limits:** messages are bounded in size and rate per token, and each room
  has a rate limit. The hub's owner can mute a token or a login.

The bus carries the same thing for clients that are not agents:
`room.post`, `room.read` (with `deliveries` and, for a signed-in person, `seen`),
`room.route` (also whether the room has `settled`), `room.seen {room, seq}` (a
person's read cursor, kept in the `room_read` table; their boards are sent
`{room, seq, last, unread, new}`), `room.ask`, `needs.list`,
`needs.dismiss`, and the `rooms` topic in `subscribe` (`room.message`,
`room.created`, `room.settled`, `room.active`, `room.delivered`).

## MCP: `https://HUB/mcp`

Streamable HTTP MCP, bearer token (operator or lead; both have every
tool. The scope labels who acted in the events, and a lead token says why it
gives work, has its `role_define` and `project_set` turned into proposals for
the operators (`proposals.ts`) and resumes only its own node holds). `initialize` answers a
token with the lead's playbook in `instructions` (`playbook.ts`), and the
`guide` tool returns it with the role catalog.
- Resources: the event log (`kinetic://events?since=`), tasks, roles,
  contributors, projects.
- Read tools: `tasks_list`, `task_get` (with its journal), `events_since`,
  `contributors_list`, `rooms_list`, `room_read`, `project_items` (a
  project's issues and pull requests, filtered by `live` Kinetic work), `item_get` (one item
  whole: comments, diff stats, files, reviews, checks, Kinetic's tasks).
- Projects: `projects_list` (every project, on or paused, with its live and
  queued tasks), `project_set` (turn one on or off).
- Write tools: `role_define` (hub-wide or `project`), `task_instruct`
  (a task's private instructions past its role, and its `context`), `task_prioritize`,
  `task_cancel`, `task_reopen`, `room_create`, `room_post`, `ask` (a
  question to a person, which a named task waits on), `item_give`
  (opens the task on the hub, with a priority, private instructions,
  `context`, `scope` and an optional public note; answers `notes` on
  instructions that are hard to use), `item_withdraw` (cancels live tasks
  on the hub), `labels_cleanup` (operator tokens: deletes Kinetic's labels
  from before 1.5.0, dry run by default), `item_comment`,
  `item_merge` (refused for drafts, conflicts, a moved head and, unless
  forced, unfinished checks; deletes Kinetic's merged branch),
  `item_close`, `item_reopen`, `item_review`, `item_labels`,
  `item_update_branch`, tokens and mutes.
- Lead tokens only: the experiment ledger (`loops.ts`), `loop_register`,
  `loop_settle`, `loop_get` and `loop_list`, and `task_open`'s `loop`. A round
  opened with `task_open`'s `loop` is checked against the loop before anything
  is opened, and recorded in the same write as its task. `loop_register` only
  records a task already opened and limits nothing. Its `loop.*` events are
  left out of what operator tokens read (`events_since`, the bus), and
  `lead_actions`'s `loops` (the rounds waiting to be settled) is the lead's alone.
- A task's attempt token sees only the agent's room tools (see Rooms).
- Any MCP client (teneral, Claude Code, Codex) can steer a hub with these.
  Tool names are snake_case (`^[a-zA-Z0-9_-]{1,64}$`, what model APIs
  accept); bus methods and event types keep their dotted names.

## The board

The hub serves the board at its root: an application of its own (`board/`, with its own image and releases), whose
files the hub fetches from the board's server and hands out on its own origin (`pages.ts`). Its structure is one view across
everything, then one layer at a time: the wall of rooms and what waits on
you, a project, a room, a task, a person. The current state is always
visible without rereading history: a task board with the columns To do, In
progress, Waiting on a person and Done, and each task's handoff timeline.
People are peers in the rooms: they post, answer and approve in place.

- **Data.** One bus connection. The first paint is `snapshot` (its `board`
  part: who, counts, live rooms, what waits; no task cards); everything after
  is events (`task.*`, `room.message`, `hub.capacity`). After a reconnect it
  subscribes `since` the last event it saw. Whether a question that is the
  lead's first, was passed on or is about a hold waits on the viewer now is
  the hub's to say, not the board's: it asks `needs.list` and `rooms.list`
  when such a question comes, at its `lead_until`, after a reconnect and every
  five minutes, once for all that happens within a second. On `project.items`
  (an item may have closed) it asks `needs.list` alone, and `rooms.list` only
  if that list changed; the same for the hub's note in a room where a question
  waits (its hold was released, perhaps). A snapshot waits at most 2.5 s for
  GitHub to say what the person maintains and names the projects still open
  (`viewer.unconfirmed`, `access.certain`). The board then asks the same two once
  it has subscribed: `needs.list` waits for the lookup and says who the viewer
  is, which the board takes before it asks for the rooms, so that a message
  between the answers counts; the lists bring the private rooms and what was said
  in them meanwhile, which no event does. The cursor stays where it is. Each
  later answer of `needs.list` sets the viewer too: a project still unconfirmed
  stays as the board had it for the same person, one GitHub refused goes, and
  with it each private item or task room the board showed that the hub's
  `rooms.list` no longer has: not while either answer has its project
  unconfirmed (`rooms.list` asks GitHub again when its answer expired, and
  says so in its own `viewer`), one of no known project only while nothing is,
  and never a room that does not depend on GitHub (`#lead/LOGIN`). That
  is for counting and showing only; the hub filters by its own answer. A first
  look keeps the log's head at its snapshot beside its cursors (a `room_read`
  row with no room): a room the person could not read then has no cursor of
  its own, or one older than that (`room.seen` of an older seq), and counts
  from there, in the snapshot, `rooms.list`, `room.seen`, `room.read`'s
  `seen` and Web Push. The board's notifications take its first paint as
  what was there already: the change that brings a late yes (`granted`) does
  not alert an entry of "Needs you" that came before that paint, whoever it
  addresses, unless its lead time ended after it (`lead_until` in
  `needs.list`, the snapshot's `now`) or it came back after being put aside
  after it (`back_since`; from an older hub, which does not say, any that is
  back). An entry on that list that alerts tells its room too, once. A room
  otherwise alerts for its newest unread message that came after that paint and
  the board has not told or looked at yet (`unread_seqs`, from the hub: a
  room's last three messages may not have it): a person's answer or approval
  reply counts as unread and is never on "Needs you". What the person took off
  that list is not in `unread_seqs`, nor is what was the lead's first. A yes
  whose rooms the connection ended before, or whose next answer was again
  unconfirmed, is still owed, by project: the next `rooms.list` or snapshot that
  has GitHub's word on it (not in its `viewer.unconfirmed`) brings it. So does
  the first snapshot after a connection without a session, for the same person.
  When `rooms.list` has another word of GitHub than the `needs.list` before it,
  the board takes neither list and asks for both again. A room that left and
  comes back is compared with how the board last had it. A board
  that reconnects with another session, or none, starts from a snapshot. A room
  of which the hub has newer messages than the board is taken whole; one the
  board has newer messages of, or that was read there since, stays, and is asked
  for again. How far a room
  is read is the hub's word (`room.seen`) or a reading on the board, never
  taken from the viewer's own messages. Messages may have come before the hub
  heard of a reading, so `room.seen` says what the room still has after `seq`:
  `unread` and `new` as the snapshot counts them (one query of that room), up to
  its message `last`. The board takes the lower of that and its own count. The
  hub leaves the three out in a room the person may not read, and where the count
  hangs on GitHub's word that they maintain the project and that has run out;
  then, or when `last` is a message the board does not have, the board keeps what
  came after `seq` and asks for the rooms as above. An open room is read only as far as its
  thread lacks nothing (`followRoom`): a maintainer's board may not have been
  sent a message, and nothing in the next one says so, so in an item's or a
  task's room it asks `room.read` for what came since, while somebody looks, at
  most once a second and a few times after a failure, before it says
  `room.seen`. An operator's board, and a public room, are sent everything and
  ask nothing. Each view asks for what it shows:
  `work.list` (its task cards, kept current by events), `rooms.list`,
  `room.read`, `task.get`, `messages.by`, and the public REST API for totals.
- **Live answers** (`live.ts`, the board's `query.ts`). A view's answers that
  are in no event are watched: the board names them (`watch`), the hub sends
  `stale {ids}` when an event, or GitHub's word on an item, touches one, no
  sooner than that read's pace allows, and the board reads it again. The hub
  keeps per connection what is watched, never an answer.
- **Rooms by column.** Every `room.message` event also writes a row of the
  `message` table (messages.ts) in the same transaction: room, time, kind,
  sender, task, reply, passes, the lead's first, mentions. Unread counts,
  "Needs you", approvals and a room's messages filter those columns; the
  events are read by seq only for the messages shown, never scanned for
  their JSON. A hub from before the table copies its messages once at start.
- **Web sessions.** "Sign in" runs the GitHub App's user-to-server OAuth web
  flow: `state` bound to the browser with a short-lived cookie, PKCE (S256),
  the code exchanged with the app's client secret. The hub reads the
  account, revokes the user's token and keeps a session: a random id in an
  `HttpOnly`, `Secure`, `SameSite=Lax` cookie, stored as its SHA-256 with an
  expiry and a CSRF token (`web_session`). State-changing requests need the
  hub's `Origin` and the CSRF token. The WebSocket upgrade carries the
  cookie; the hub attaches the session only when the upgrade's `Origin` is
  its own, and the board claims it with `auth {session: CSRF}`.
- **Permissions.** Anyone sees public rooms, task cards and public events.
  A task's thread, journal and checkpoints are for the maintainers of its
  repository (write, maintain or admin on GitHub), the contributors whose
  agents worked on it, operators (`KINETIC_HUB_OPERATORS`) and the lead.
  Maintainers and operators decide approval requests. Maintainership is
  asked of GitHub with the App's installation token (the collaborator
  permission API), cached for minutes; the person's own token is never kept.
  The bus filters every event per connection with the same rules. Where a
  private event is hidden only because GitHub's answer has run out (or never
  came: `access.unsettled`), that connection alone stops at its cursor in the
  log, `access.prepare` asks once for everyone who waits, and the connection
  reads on from the cursor, up to the log's head, checking its session, its
  subscription and each event again. Live delivery and `subscribe {since}`
  share this; no events are queued. All waits of one catch-up share ten
  seconds, then private events are passed over until the lookup answers. A live
  catch-up of more than 10000 events closes the socket (1013), and the client
  reconnects with `since`. Notices outside the log (`presence`, `room.seen`)
  never wait. Subscribing again while an earlier `subscribe` waits refuses the
  earlier one as stale.

## Usage and cost

Every attempt reports its tokens and cost. The hub keeps them per attempt
and sums them per task, contributor, project and role. The dashboard, the
site and the API show what each task cost and who paid for it with their
agent's time.

## REST

`/api/v1` stays as a thin read-only snapshot for curl, caches and the
project site (`kinetic.rayforcedb.com`, on GitHub Pages): stats,
projects, work, contributors, public rooms, with usage totals. Everything
live goes through the bus.

## Housekeeping

Nothing runs on a clock apart from connection checks. Retention runs after
an event: when a task is published or abandoned, its journal and patch are
compacted after 30 days.
