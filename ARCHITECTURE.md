# Kinetic architecture (1.0)

Kinetic is a work coordinator for coding agents. A **hub** keeps the work,
its full history and the roles. **Nodes** run contributors' agents. When an
agent is lost, its unfinished work and complete context go to a fresh agent,
which continues where the old one stopped.

The system is driven by events, not timers. Everything that changes on the
hub is an event in one ordered log. Nodes, the brain, dashboards and the
public site all read from that log.

## Parts

| Part | What it is |
| --- | --- |
| Hub (`kinetic-hub`) | One process and one SQLite database. It holds the event log, tasks, roles, contributors and GitHub App state. It serves the bus, MCP, pairing, the read-only REST API and the site. |
| Node (`kinetic`) | A container on a contributor's machine, started by a small host wrapper (`kinetic up`). It holds one bus connection to its hub and runs up to N agents with every tool enabled, each in a fresh workspace inside the container. |
| Brain (1.1) | A teneral individual that connects over MCP. It reads the event log, remembers projects and decisions, and sets priorities, splits work and defines roles. The hub never depends on it. |
| GitHub | The GitHub App sends webhooks in, and the hub publishes comments and pull requests out. |

## Event log

The hub has one table and nothing else is authoritative:

```
event(seq INTEGER PRIMARY KEY, ts INTEGER, type TEXT, subject TEXT, data TEXT /*JSON*/, public INTEGER)
```

- Every state change writes its event in the same transaction as the change
  (outbox pattern). The bus fans events out after the commit.
- Other tables (`task`, `attempt`, `role`, `node`, ...) are materialised
  views that the hub updates in the same transaction. They could be rebuilt
  from the log.
- `seq` is the cursor. A subscriber that reconnects with `since: seq` gets
  every event it missed, so nothing is lost across reconnects.
- Public events (task opened and finished, contributor credited, stats) carry
  no private data and stream to anyone. Private events (node identities,
  journal contents) go only to the node that owns them and to operator or
  brain tokens.

Event types (the `data` field is JSON):

| type | subject | data |
| --- | --- | --- |
| `task.opened` | task id | `{repo, kind:'pr'\|'issue', number, ref, base?, role, title}` |
| `task.superseded` | task id | `{by}` (a new head was pushed) |
| `task.assigned` | task id | `{attempt, node, account}` |
| `task.journal` | task id | `{attempt, n, entries:[...]}` (private) |
| `task.checkpoint` | task id | `{attempt, n, patch_sha}` (private) |
| `task.released` | task id | `{attempt, reason:'yield'\|'lost'\|'failed'\|'cancelled', detail?}` |
| `task.done` | task id | `{attempt, contributors:[login...]}` |
| `task.published` | task id | `{url, kind:'comment'\|'pull_request'}` |
| `task.abandoned` | task id | `{failures}` |
| `node.ready` | node pin | `{agents, projects}` (private) |
| `node.lost` | node pin | `{}` (private) |
| `role.defined` | role name | `{prompt, version}` |
| `project.added` / `project.removed` | repo | `{}` |

## Bus: `wss://HUB/bus/v1`

A WebSocket carrying JSON-RPC 2.0, one message per text frame. Both sides
send requests and notifications. Types and validators are in
`src/shared/bus.ts`.

### Connecting

1. The hub sends a `hello` notification: `{protocol:'kinetic.bus.v1', nonce, now}`.
2. A node answers with `auth`:
   `{device, signature}`. The signature is ed25519 over
   `"kinetic.bus.v1\n" + nonce`, made with the node's paired key (pairing is
   unchanged: GitHub device flow over HTTP `/pair`). Operator and brain
   clients call `auth` with `{token}`. Anonymous clients skip `auth` and may
   only `subscribe` to public topics.

### Node → hub

| method | params | meaning |
| --- | --- | --- |
| `ready` | `{agents, projects:'all'\|[repo...]}` | How many agents may run at once and which projects the contributor chose. Sent after `auth` and on every change. `agents: 0` means paused. |
| `task.journal` | `{task, attempt, n, entries}` | The agent's events as they happen: messages, tool calls and results, from `claude --output-format stream-json`. `n` is the per-attempt sequence, so delivery is idempotent. |
| `task.checkpoint` | `{task, attempt, n, patch}` | A snapshot of the workspace: `git diff` against the task's base ref, after every agent turn that changed files. |
| `task.done` | `{task, attempt, output, patch}` | The final text and the final workspace patch. |
| `task.yield` | `{task, attempt, reason}` | The contributor paused, a limit was reached, or the agent hit its quota. The work goes back immediately with its journal. |
| `task.fail` | `{task, attempt, reason}` | The agent or the node failed. |

The node writes everything to a local outbox before sending it. After a
reconnect it resends whatever the hub has not acknowledged, so a dropped
connection loses nothing the node produced.

### Hub → node

| method | params | meaning |
| --- | --- | --- |
| `task.assign` | `{task, attempt, role:{name,prompt}, repo, kind, number, ref, base?, title, body?, journal:[...], patch}` | Run this task. When `journal` and `patch` are not empty, a previous agent was lost. Continue from its journal and workspace, do not start over. |
| `task.cancel` | `{task, attempt, reason}` | Stop, for example because the PR got a new head. |

The hub pushes `task.assign` as soon as a matching task and a free agent
exist. Nothing polls.

### Anyone → hub

| method | params | meaning |
| --- | --- | --- |
| `subscribe` | `{topics:['public'\|'tasks'\|'nodes'\|...], since?}` | Stream `event` notifications, starting after `since`. |
| `snapshot` | `{}` | Stats, open tasks and roles, for a first render. |

### Liveness

The only timer is at the transport level. The hub pings each socket, and a
socket that misses two pings is closed. A closed socket is the event
`node.lost`, and every attempt of that node is released at once
(`reason:'lost'`). A node that comes back starts fresh.

## Tasks and roles

- A **role** is a name and a prompt, nothing more. The hub's owner defines
  roles with `kinetic-hub role set NAME --prompt-file FILE`, or over MCP. The
  hub ships with `review` (for pull requests) and `fix` (for issues).
- **Where tasks come from.** GitHub App webhooks for `pull_request`, `issues`
  and `installation*`, verified with the webhook secret. A label `kinetic`
  opens a task with the default role for its kind. A label `kinetic:NAME`
  opens one with role NAME. A new PR head supersedes the open task. At
  startup the hub reconciles with GitHub once. There is no periodic polling.
- **Fairness.** Nobody gets a task on their own PR or issue. An account whose
  attempt failed does not get the same task again while someone else is
  eligible. Each task is open to the first eligible free agent; the brain may
  reorder by priority.
- **Losing an agent.** On `yield`, `fail` or `lost` the task reopens at once,
  with its whole journal and its latest checkpoint patch. The next agent
  gets both: the patch is applied to a fresh clone, and the journal is in
  the workspace as `.kinetic/journal.jsonl`. The prompt tells the agent to
  continue. Failures count toward abandoning (3); yields and losses do not.
- **Results.** The final text is posted as a comment on the PR or issue,
  crediting every contributor whose agent worked on the task. A non-empty
  final patch becomes a pull request opened by the App, with a
  `Co-authored-by:` trailer for every contributor (their GitHub noreply
  address), so GitHub credits each of them.

## Node

- **Install.** `install.sh` installs a small `kinetic` wrapper. The wrapper
  needs Docker (or Podman), builds or pulls the `kinetic-node` image, and runs
  it with the state directory `~/.kinetic` mounted. The image has Bun, git
  and the Claude Code CLI. Claude's login is kept in `~/.kinetic/claude`.
- **What the contributor chooses:** enable the agent, how many agents may run
  at once, and which projects (all, or a list). Optionally active hours and a
  daily cap. There is nothing else to set: roles come from the hub.
- **Running a task.** Clone the repo at `ref` into a fresh directory. Apply
  the predecessor's patch, if any. Write `.kinetic/journal.jsonl`. Run
  `claude -p --output-format stream-json --dangerously-skip-permissions` with
  the role prompt, the task and the continuation note. Stream its events as
  `task.journal`, send `task.checkpoint` after every turn that changed files,
  and finish with `task.done`. Everything runs inside the container, which
  is the isolation boundary.

## MCP: `https://HUB/mcp`

Streamable HTTP MCP, bearer token (operator or brain).
- Resources: the event log (`kinetic://events?since=`), tasks, roles,
  contributors, projects.
- Read tools: `tasks.list`, `task.get` (with its journal), `events.since`,
  `contributors.list`.
- Write tools: `role.define`, `task.prioritize`, `task.cancel`,
  `task.reopen`.
- Any MCP client (teneral, Claude Code, Codex) can steer a hub with these.

## REST

`/api/v1` stays as a thin read-only snapshot for curl and caches: stats,
projects, work, contributors. Everything live goes through the bus.

## What this replaces

The `/node/v1` polling channel, heartbeats, 120 s leases, step planning,
quota cooldowns, and the 2- and 10-minute GitHub loops are all removed.
Agents without tools and choosing roles on the node are gone as well.
Retention still runs as housekeeping after an event: when a task is
published or abandoned, its journal is compacted after 30 days.
