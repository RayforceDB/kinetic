# The work graph: one dependency graph as the hub's model of work

Status: proposal, 2026-12-17. Prompted by beads (github.com/gastownhall/beads):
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

**Division of labour.** SQLite stays the system of record: the event log and
every change are written in one transaction, as now, and edges and gates are
two more tables there. Rayforce is the reasoning engine, in process: it
loads facts from those tables at start and applies each committed edge or
state change as a fact, then answers `ready`, `accounted`, `graph` and
cycle checks. Losing its state loses nothing: it is rebuilt from SQLite.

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

**To check before step 3 of the rollout.**

- Incremental cost: today each query recompiles the fixpoint. Measure
  `ready` over a prod-sized graph (about 2,000 tasks, 30 projects, 500 open
  items each) per event; if too slow, evaluate per affected item only.
- Facts are entity/attribute/value with `I64` values: task, item and gate
  ids need one id space (a kind tag in the high bits), strings stay in
  SQLite.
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

## Rollout

1. **Edges, read-only.** `edge` and `gate` tables. Write the edges the hub
   already knows (parent, fixes, stacked, depends-on, superseded, rule at
   head, holds, questions, deferrals) as they happen, and backfill. MCP
   `graph`, item graph on the board. Nothing reads it for decisions.
2. **The lead links.** `link`/`unlink`, cross-repo `blocks`, epics with
   `part-of`. The backlog honours `blocks` as one new accounted reason. This
   is useful on its own and is the smallest step that changes behaviour.
3. **Shadow readiness, on Rayforce.** Load the facts into an embedded
   Rayforce and compute ready and accounted with the rules above, beside
   the backlog; log every difference as an event; fix until the diff is
   empty on prod for a week.
4. **Planned tasks.** Rules expand the graph; auto-fill assigns ready tasks;
   the backlog becomes a view of the frontier.
5. **Delete** the per-case derivation in `backlog.ts` and the parallel
   bookkeeping (`rule_task`, `pending_*`, `backlog_turn`) the graph replaces.

## Open questions

- `blocks` across projects where one project is paused: wait, or tell the lead?
- Should `overlaps` be hard (serialize writers) or stay advisory as today?
- Do people get `link` on the board (maintainers of the project), or only the
  lead and operators?
- Import from a project's own `.beads/issues.jsonl` as an intake source:
  later, only if a project asks.
