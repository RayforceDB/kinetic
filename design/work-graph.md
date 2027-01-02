# The work graph: one dependency graph as the hub's model of work

Status: proposal, 2026-12-17. Storage: Rayforce alone, with its own
journal; no SQLite (the user, same day). Prompted by beads (github.com/gastownhall/beads):
its `bd ready` is a dependency graph that answers "what can be worked on now".
Kinetic takes the idea, not the tool (no `.beads/` in projects, no Dolt, no
agents claiming work themselves: the hub stays the only writer and assigner).

## Why

The hub already holds a graph; it just never says so. Its edges are spread
over a dozen tables and rebuilt by hand on every pass:

| Edge today | Where it lives |
| --- | --- |
| subtask of | `task.parent` |
| fixes issue | a task's result, `closes #N` in a pull request body (`prs.ts`) |
| depends on / stacked on | parsed from pull request bodies and base branches (`dependsOn`, `chain-link`) |
| superseded by | `task.state = superseded`, 1.8.3's consolidation |
| revision of draft, round of draft | `draft_revision`, `draft_round` |
| opened by rule at head | `rule_task` |
| waits on a person | room questions, `asked` |
| held | `pr_hold`, draft holds |
| deferred until | `backlog_turn` (`defer` with `until`) |
| touches the same files | `overlaps`, computed from triage `PATHS` |

`backlog.ts` (642 lines) and `prs.ts` derive from these, per pass, a next step
for every open item, or one of twenty `accounted` reasons why it has none.
Every new kind of work adds a step, a reason and a special case to auto-fill.
The rules of 1.8 ("nothing silently missing", "no busywork", "never two
writers on one item") are properties of that code, checked only by tests.

What is missing is equally telling: the lead cannot say "#120 waits for #118",
"rayforce-py#44 waits for the rayforce fix", or "these three issues are one
piece of work". It can only defer by time or by item closure.

## The model

One graph per hub. Vertices are what the hub already has; only edges and
gates are new tables.

**Vertices**

- `item`: an issue or pull request (the `item` table, a mirror of GitHub).
- `task`: agent work. New state `planned`: the task exists, with its role,
  instructions and requires, but is not yet ready. Today's backlog "next
  step" becomes a planned task instead of a recomputed entry.
- `gate`: something outside agents that work waits on, closed by an event:
  `person` (a question in a room), `checks` (at a head), `approval`, `hold`,
  `time` (until a moment), `merge` (a pull request merged), `base` (a base
  branch moved). A gate is a row with an owner, a reason and the event that
  closes it.
- `artifact`: a draft revision or a published pull request head.

**Edges** `(from, to, kind, why, by, at)`

| Kind | Meaning | Hard? |
| --- | --- | --- |
| `blocks` | `to` cannot start until `from` closes | yes |
| `part-of` | decomposition (replaces `task.parent`; also item to item: an epic) | no |
| `produces` | a task made an artifact | no |
| `fixes` | an artifact or pull request resolves an item | no |
| `reviews` | a task reads an artifact at a head | no |
| `supersedes` | `from` replaces `to`; `to` closes as superseded | closes `to` |
| `duplicates` | `from` is the same work as `to` | closes one |
| `overlaps` | same files: never two live writers across it | serializes writers |
| `relates` | context only | no |

Edges may cross repositories. A cycle of `blocks` is refused when the edge is
added.

**Ready.** A task is ready when it is `planned`, every `blocks` predecessor
is closed, and no gate on it or on its item is open. Assignment is
unchanged: ready tasks go to free eligible agents, priority then age. That is
the whole of auto-fill.

**Accounted.** An open item with no ready or live task has open blockers, and
those blockers are the reason. `accounted` becomes a query ("the open
vertices that block this item's frontier") instead of a table of twenty
cases. "Nothing silently missing" becomes a checkable invariant: every open
item of an active project has a live task, a planned task, an open gate, or
a lead decision (`skip` is itself a gate closed by a person's word).

## How work flows

Rules stop opening tasks directly. A rule expands the graph when its
trigger fires, one step ahead, never more:

- issue opened → planned `triage` on it;
- triage done with `ACCEPT` → planned `fix`, `blocks` from any live writer
  it `overlaps`;
- revision produced → planned reviews `reviews` the revision; a `publish`
  step `blocks`-depends on every required review approving;
- checks red at a head → gate `checks` closes, planned round;
- person asked → gate `person`; the round behind it stays planned.

Only the frontier and the next step exist. That is the guard against
busywork: no speculative chains of tasks, nothing created to fill capacity.

**The lead edits the graph.** New MCP tools: `link {from, to, kind, why}`,
`unlink`, `graph {item | task, depth}`, `ready {repo?}`. `item_give` creates
a planned task (ready at once unless linked). `backlog_decide defer` becomes
a `time` or `blocks` edge; `skip` a `person` gate. The lead's turn asks
about the frontier, not a recomputed list.

**Handoff and context.** A task's context is its neighbourhood: the results
of the closed tasks that block it, the artifacts it reviews, the items it is
part of. This replaces the hand-assembled `context` in instructions, and a
fresh agent after a lost one gets the same neighbourhood plus the journal.

**Compaction.** A closed subgraph (an item merged, its tasks done) folds
into one summary vertex: what was decided, what merged, the lessons from the
retrospective. The lead and future triage read that, not 40 tasks.

**Board.** An item page shows its graph: done, live, ready, planned, and
the gates with who must act. A project page shows the frontier.

## The engine: Rayforce

The hub's projects are RayforceDB's, and Rayforce already has what the graph
needs, so the graph runs on it rather than on hand-written TypeScript.

- **Datalog with recursion, negation and stratification**
  (rayforce `docs/docs/guides/datalog-reference.md`). Readiness and
  accounting are rules, not code:

  ```lisp
  (rule (open-blocker ?x ?t) (?x :blocks ?t) (?x :state open))
  (rule (open-blocker ?g ?t) (?g :gates ?t)  (?g :state open))
  (rule (blocked ?t) (open-blocker ?x ?t))
  (rule (ready ?t) (?t :state planned) (not (blocked ?t)))
  (rule (upstream ?x ?t) (?x :blocks ?t))
  (rule (upstream ?x ?t) (?x :blocks ?y) (upstream ?y ?t))
  ```

  `accounted` is `open-blocker` joined to the item's frontier; the
  transitive `upstream` gives why an item waits several links away.
- **CSR graph algorithms** (`.graph.*`): `topsort` refuses a cycle of
  `blocks` when an edge is added; `var-expand` gives a task's context
  neighbourhood to a depth; `connected` groups items into pieces of work for
  the board and for compaction.

**Storage: Rayforce alone.** SQLite goes, in the hub and in the node, and
nothing is kept beside Rayforce: its own write-ahead log is the durability
(rayforce `docs/docs/namespaces/log.md`).

- **State** is Rayforce tables in memory: task, attempt, item, draft, node,
  room, token, rule, edge, gate, the event log itself, and the rest.
- **Durability** is Rayforce's journal in `'sync` mode: every entry is
  `fsync`ed before the call returns. `.log.snapshot` writes the current state
  and rolls to a fresh segment; at start the hub loads the latest snapshot
  and replays the log after it. The journal has one writer and an exclusive
  lock (`<base>.lk`), which is the hub's model already.
- **A write** of the hub (`store.write()`) becomes one journal entry: the
  journal has no transaction grouping, so everything one write changes (its
  rows and its events) is one frame that applies whole on replay. Then
  events go to listeners, as now.
- **Entries are data, not calls.** Replay re-evaluates what was logged, so
  an entry is an upsert of rows (a table of changes per table), never a call
  to a hub function whose meaning a later release may change. Replay then
  gives the same state under any build.
- **Snapshots** are taken on every hub start after replay, on every update
  before the new release runs, and daily. A snapshot replaces schema
  migrations: a new release loads the old snapshot and converts its tables
  once, then writes its own snapshot.
- **Backups** are the snapshot plus the segments after it. **Retention**
  deletes closed history from the tables; the next snapshot no longer holds
  it.
- **In process**, through Bun's FFI, like teneral's `ray.ts`: the hub is one
  thread, Rayforce's runtime belongs to one thread, and every decision in the
  hub reads state synchronously. Everything is checked in TypeScript before
  a call, only source written in this repository is evaluated, and data
  goes in through bind.
- **The node** has a few settings and its agents' records: the same, at a
  smaller scale.

**The cost.** About 945 SQL call sites in 46 files (125 `json_extract`, 30
upserts, 25 joins, 2 recursive CTEs), all behind `Store.db`. They move
module by module to query functions over Rayforce tables; nothing else in
the hub changes shape, because `write()`, events and listeners stay. JSON
columns (event data, specs, findings, statuses) stay JSON strings:
`.json.get` reads a field by a dotted path for every row of a column
without parsing the rest, as `json_extract` does, `.json.parse` gives the
whole value and `.json.format` writes one (rayforce
`docs/docs/namespaces/json.md`). Upserts, joins and the recursive CTEs have
their counterparts in Rayforce's `upsert`, joins and Datalog.

**Integration.** Rayforce builds a shared library (`make shared`); the hub
loads it with Bun's FFI and evaluates Rayfall. The hub and node images carry
the library, built in the release workflow for x64 and arm64 from a pinned
Rayforce tag. Fallback, if FFI turns out fragile: the wasm build
(`rayforce-wasm`).

**Why not keep it in SQL.** Recursive CTEs can do reachability, but
readiness with negation over several kinds of blocker, explained per item,
is exactly what stratified Datalog states in six lines. It also makes Kinetic
a real user of Rayforce's graph and Datalog engine, on a live workload, and
what it finds there (rule evaluation per event, incremental facts) is
feedback for Rayforce.

**To check first (step 0 of the rollout).**

- Incremental cost: today each query recompiles the fixpoint. Measure
  `ready` over a prod-sized graph (about 2,000 tasks, 30 projects, 500 open
  items each) per event; if too slow, evaluate per affected item only.
- Facts are entity/attribute/value with `I64` values: task, item and gate
  ids need one id space (a kind tag in the high bits); strings are symbols
  or live in the state tables.
- Point updates: the hub changes single rows all the time (task state,
  attempt ends). Measure upsert by key on in-memory tables of prod size.
- A fault in the library takes the hub down. Everything is checked in
  TypeScript before a call (as teneral's `ray.ts` does), only source written
  in this repository is evaluated, and data goes in through bind.
- Thread and memory model of an embedded Rayforce inside Bun: one context,
  owned by the hub's event loop.

## Spike results (2026-12-17, local stand, prod copy)

Prod copy: 881 MB, schema 31; `event` 375,107 rows (832 MB, of which
`task.journal` 692 MB), `journal` 281k, `task` 2,064, `attempt` 2,571,
`room` 1,972, `item` 419; the rest tiny. Peak write rate on prod: 119 events
in one second, 1,256 in one minute. Rayforce 3.6.0 built from source
(the published Linux archive needs glibc 2.38; the hub image is Debian 12,
2.36), in process through Bun FFI (`src/hub/ray.ts`, from teneral).

| Measure | Result |
| --- | --- |
| One-time import of every table from SQLite (migration only) | 1.4 s |
| Task by id / attempts of a task | 0.03 / 0.02 ms |
| Events after a seq (100) | 0.25 ms |
| Events grouped by type (375k rows) | 3.2 ms |
| `.json.get` one field over every event (832 MB JSON) | 1.15 s |
| Bind one row and upsert it into `task` in place | 0.025 ms |
| AOF append + commit (fsync), one per write | 5.1 ms |
| SQLite WAL commit as the hub runs it today (`synchronous=FULL`) | 5.3 ms |
| AOF, one commit per 10 writes | 0.5 ms per write |
| Checkpoint every table splayed to disk | 3.8 s, 803 MB |
| Open the saved tables (mapped): the hub's start | 9 ms |

Durability costs what it costs SQLite now: the disk's fsync. Group commit
(one fsync per event-loop turn) is available if the write rate needs it.

**Layout on disk.** The database is Rayforce's own on-disk tables under one
root with one `.sym`; nothing is loaded at start, tables are mapped.

- **State** (task, attempt, item, draft, room, node, token, rule, edge, gate
  and the rest): splayed tables. Mapped at start; an `upsert`, `update` or
  `delete` moves the table to memory and leaves the files as they were
  (checked: a mapped splayed table takes in-place upserts); a checkpoint
  writes it back with `.db.splayed.set`, atomic per table.
- **History** (`event`, `journal`): parted by day. Past days are immutable
  partitions on disk; the current day is the live tail in memory (`insert
  'event day rows`); at the day's end the tail is written as its partition
  and the table is reopened. `task.journal` (692 of 832 MB of events) is
  never held in memory beyond its day.

**Durability: AOF, not `.log`.** Rayforce's `.log` journal treats a torn
tail as fatal (`badtail`, manual recovery), which a hub that loses power
mid-write must not need. The AOF C API (`ray_aof_*`) is made for embedders:
explicit commit barriers with fsync, a torn uncommitted tail truncated on
open, CRC on committed data. The hub appends one record per `write()` (its
row operations, as data) and commits. The AOF covers what is not on disk
yet: state changed since the last checkpoint and the current day's history.
A checkpoint (state tables saved) and a day's rollover record the AOF
position they include; at start the hub maps the tables and applies the AOF
after that position. A new AOF directory starts at each checkpoint, so old
ones are deleted whole.

## What it costs, and the risks

- It touches the core: backlog, auto-fill, pipeline, drafts, `pr_status`.
  It must ship in shadow first (below), never as one rewrite.
- GitHub stays the truth for external state; gates mirror it. A missed
  webhook leaves a gate open: the existing reconciling read (every five
  minutes, `pr_status` in bounded passes) closes it, and the shadow phase
  measures how often that happens.
- The graph must not become a planning tool for its own sake: no vertex
  without an event or a person behind it, expansion one step ahead only.
- Two models during migration: the shadow diff is the price of not breaking
  the prod hub.
- The storage move is the larger half of this work, and it lands under a
  live hub: every step has a shadow and a way back until step 2.

## Rollout

Done on the branch `rayforce-store` (2026-12-17):

0. **Spike**: above.
1. **Storage on Rayforce, SQLite gone** (the hub and the node): `src/shared/rdb.ts`
   (transactions with undo, AOF synced per transaction, checkpoints staged and
   made durable with one syncfs, the event log kept by day, flock on the
   database), the whole hub and node ported (design/rdb-guide.md), SQLite files
   imported once at first start by 1.10.x (the importer and every SQLite remnant
   removed after 1.10.2), `kinetic-hub` commands through the running hub,
   `kinetic` commands beside a running node on a copy, packaging building
   Rayforce from the pinned source. A test kills a writing process and checks
   the database holds exactly what was committed; the whole suite also runs
   with every database on disk (`KINETIC_RDB_TEST_DIR`, an absolute directory
   such as `KINETIC_RDB_TEST_DIR=$(mktemp -d) bun test`; a relative one is
   refused, so the databases never land in the checkout). `bun test` keeps the
   run's databases in an `rdb-*` directory of its own there and removes it when
   the tests end, with those left open and those of children it stopped.
2. **The lead links**: `link`/`unlink`/`graph`, cross-repo `blocks`, cycles
   refused, the backlog accounting for a held item as `blocked`; the edges the
   hub's tables already say are read as derived edges, not written twice.

3. **Rounds** (2026-12-29): a draft's revisions are vertices; `produces`,
   `continues` and `reviews` are read as derived edges. Context follows them:
   a writer gets the journals of the writers before it (`src/hub/earlier.ts`).

4. **Gates** (2026-12-29): a person's answer, checks at a head, a hold and a
   time are vertices (`src/hub/gates.ts`), read as derived edges, so `held_by`
   names everything an item waits on. A hold says what it waits for (`until`)
   and is released once that is met.
5. **Participants** (2026-12-29): who writes and who reviews a draft, across
   its rounds (`src/hub/participants.ts`, `src/node/sleep.ts`). A writer that
   handed in sleeps (its CLI's session kept; no checkout, no slot) and is woken
   by findings in that session, at the same path. It answers point by point in
   the room; refused again on an answer alone, the lead decides. When its node
   is gone, another writer takes over with the rounds before.

6. **One planner** (2026-12-29): `src/hub/planner.ts` alone says what stands
   before a piece of work the hub would give by itself; rules, the pipeline and
   auto-fill ask it instead of checking on their own. It was first computed
   beside them over the whole test suite (7255 openings, the differences each
   settled), then their checks went. Production had no such run.

Next:

7. **Planned tasks**: rules expand the graph one step ahead; auto-fill assigns
   ready tasks; the backlog becomes a view of the frontier; then the per-case
   derivation in `backlog.ts` goes.

## The private reader

The goal view needs the links around many tasks, goals and criteria at once.
`privateGraph(store, {scope, goals}).slice(refs)` (`src/hub/private-graph.ts`)
gives them for at most 500 different refs: the edges one link away in both
directions, whether each vertex is `open`, and what holds each vertex asked
for (`held_by`). It is internal: no tool or route gives it, and the `graph`,
`link` and `recall` tools still refuse the three refs it adds, `goal:KEY`,
`criterion:KEY/CRITERIA_REVISION/INDEX` (index from 0) and `attempt:TASK/N`.

| Edge | Kind |
| --- | --- |
| task to goal, attempt to task, current criterion to goal | `part-of` |
| criterion of an earlier criteria revision to goal | `was-part-of` |
| criterion to the one with the same words in the revision before | `continues` |
| attempt to criterion: recorded, and it holds (whatever its verdict) | `evidence` |
| attempt to criterion: recorded, but it no longer holds | `evidence-stale` |
| attempt to criterion: cleared, replaced, or for an earlier criteria revision | `evidence-past` |

- **Attached is not met.** An evidence edge says a report was attached to a
  criterion, not that the lead accepted it. A criterion of the current
  revision is closed only when its current evidence holds (not stale) and its
  verdict is `accepted`, as `goal_get` counts it; unassessed, `partial` or
  `rejected` evidence leaves it open, and so does accepted evidence gone
  stale. The verdict comes from the ledger's `lineage`, recorded with each
  attachment and carried with it to every revision it applies to. A
  criterion of an earlier revision is closed.

- **Attempt 0** is a report completed without a run (`review_complete`), which
  has no row in `attempt`. `attempt:TASK/0` is there while its task is done
  with 0 attempts and has a report, and once a goal recorded it, also after the
  task is reopened. It is closed, and `part-of` its task like any attempt. A
  task that waits for its first run has none.
- **Two sources, no second copy.** The work graph's own links come from
  `hop` (`graph.ts`), which reads rows in batches and applies the same rules
  as `around`; the goals come from the ledger's `lineage` (`goals.ts`), which
  alone says what is stale. Nothing is stored.
- **More than `around` finds.** Each link is found from either end: a
  question from the task that asked it, a pull request's item from the pull
  request, an item's revisions and subtasks from the item. Number 0, the
  project as a whole, is no item and never appears.
- **Scope.** The caller passes the repositories its reader may see, in lower
  case, or `all`. A link shows only when both ends may be seen, and one that
  may not is not evaluated. A ref out of scope is absent, like one that does
  not exist. Notes and topics belong to no repository: only `all` sees them.
- **`held_by` is not readiness.** It names the holders the reader may see, so
  an empty list never says that work may start. Goals, criteria and attempts
  have no entry.
- **Cost.** The number of fetches does not grow with the refs, each `blocks`
  edge is evaluated at most once, no Datalog runs, and `lineage` is called at
  most twice.

## Open questions

- `blocks` across projects where one project is paused: wait, or tell the lead?
- Should `overlaps` be hard (serialize writers) or stay advisory as today?
- Do people get `link` on the board (maintainers of the project), or only the
  lead and operators?
- Import from a project's own `.beads/issues.jsonl` as an intake source:
  later, only if a project asks.
