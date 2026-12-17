# The work graph: one dependency graph as the hub's model of work

Status: proposal, 2026-12-17. Storage: Rayforce only, SQLite removed (the
user, same day). Prompted by beads (github.com/gastownhall/beads):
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

**Storage: Rayforce only, the journal is the truth.** SQLite goes, in the
hub and in the node. The hub takes teneral's shape (teneral `brain/journal.ts`,
`brain/store.ts`, `brain/ray.ts`):

- **The journal** is the only truth: the hub's event log as an append-only
  file, one event a line, `fsync` per `write()` batch, never rewritten. It
  already orders every change; what changes is that each event must carry
  everything needed to apply it (today some state is written beside the
  event and not in it: patches, tokens, sessions, journal entries of
  attempts). Events are versioned like teneral's: add fields as optional,
  never change what one means.
- **The store** is Rayforce, made from the journal: current-state tables
  (task, attempt, item, draft, node, room, token, rule, edge, gate, ...)
  upserted by key as each event is applied, history partitioned by day and
  mapped from disk. Nothing in it is the truth, so it needs no log of its
  own: after a crash the events not yet written out are applied again. Its
  directory carries a layout version; a new layout is built from the journal
  beside the old one, which replaces today's 31 schema migrations.
- **A write** is: check against the store, append the events to the journal,
  `fsync`, apply them to the store, then deliver them to listeners, as
  `store.write()` does now. The hub is one thread and Rayforce's runtime
  belongs to one thread, so the store is in process (Bun FFI, synchronous
  calls), unlike teneral's separate server: every decision in the hub reads
  state synchronously, and an IPC hop would make all of them async.
- **Backups** are copies of the journal. **Retention** is snapshots: a
  snapshot event folds closed history (compacted tasks, settled rooms) into
  state, and older journal files are archived.
- **Secrets** (token hashes, device keys, sessions) are events too, kept in
  a private journal file with tighter permissions.
- **The node** keeps a few settings and its agents' journal; it gets the same
  journal-plus-store shape, or plain files where a table is overkill.

**The cost.** About 945 SQL call sites in 46 files (125 `json_extract`, 30
upserts, 25 joins, 2 recursive CTEs), all behind `Store.db`. They move
module by module to query functions over the Rayforce store; nothing else in
the hub changes shape, because `write()`, events and listeners stay.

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
  live hub: every step has a shadow and a way back until step 3.

## Rollout

0. **Spike.** Pin Rayforce as teneral does (`brain/engines.json`, sha256 of a
   release), load it in the hub with FFI, replay the prod event log into
   state tables, and measure: replay time, upsert, `ready` per event, memory.
   Go or no-go on numbers.
1. **The journal.** Make events complete (every change replayable), write
   the journal file beside SQLite, and replay it in tests and on prod into
   a fresh state that must equal SQLite's. One-time genesis: export today's
   prod database as events.
2. **The store.** Rayforce state tables applied from the journal, shadowing
   SQLite; move reads module by module (the graph first: `edge`, `gate`,
   MCP `graph`, the board's item graph).
3. **The switch.** Writes go journal then Rayforce; SQLite is removed from
   the hub, then from the node.
4. **The lead links.** `link`/`unlink`, cross-repo `blocks`, epics with
   `part-of`.
5. **Readiness from rules.** Datalog `ready` and `accounted` beside the
   backlog, the difference logged until it is empty on prod for a week.
6. **Planned tasks.** Rules expand the graph; auto-fill assigns ready tasks;
   the backlog becomes a view of the frontier. Then delete the per-case
   derivation in `backlog.ts` and the bookkeeping (`rule_task`, `pending_*`,
   `backlog_turn`) the graph replaces.

Steps 4 to 6 do not depend on 3 finishing: the graph can run on the
Rayforce store while other modules still read SQLite.

## Open questions

- `blocks` across projects where one project is paused: wait, or tell the lead?
- Should `overlaps` be hard (serialize writers) or stay advisory as today?
- Do people get `link` on the board (maintainers of the project), or only the
  lead and operators?
- Import from a project's own `.beads/issues.jsonl` as an intake source:
  later, only if a project asks.
