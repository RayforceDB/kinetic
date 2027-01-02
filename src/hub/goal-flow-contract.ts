// The goal flow's contract (goal-flow.ts reads it from a hub's store, goal-flow-model.ts builds it): one goal's linked
// tasks traced from their source item, through planning and the queue, each execution attempt (retries included), the
// reviews and verifications with their verdicts, the decisions recorded, to what was merged and what was recorded as
// delivered. Client neutral: plain JSON, no HTML, no links. Types only, with the limits: a client imports nothing else.
//
// A projection of the work graph (graph.ts, design/work-graph.md), not a second topology. Every vertex is named by its
// graph ref (task:345, item:owner/repo#12, plan:7, revision:9/2, and the goal:KEY, criterion:KEY/CRITERIA_REVISION/INDEX
// and attempt:TASK/N refs the graph is being given), and every relationship here (a task's item, its parent, the plan
// that opened it, the revision it made, starts from or reviews, a draft's pull request, what blocks what) is an edge the
// graph gave: drawn, or derived from the hub's own tables by graph.ts. Tables are read only for what a vertex
// is (its state, times, verdict, cost), by its ref. `links` carries the in-scope part of that graph slice as it is,
// for a client to draw.
//
// Private, like the goal ledger (goals.ts): whoever calls goalFlow has authorized the goal, its repository and its linked
// task ids already, and names the gates (question:, time:) it may show, or gives the authority that proves which are
// visible (goal-flow-waits.ts: waits). What leaves is refs, counts, ids, states, times
// and amounts: never a title, body, report, reason, note, instruction, an edge's why, URL, node, login, account or token.
// In scope: the goal's linked tasks that are on its repository and not retired (retire-content.ts), their attempts (and
// attempt:TASK/0, a report completed without a run, where the graph names it; having no run, it is never in attempts), the
// goal's repository's items, plans, drafts and holds, the goal and its criteria at its criteria revision, the goal's own
// criteria of its earlier criteria revisions as its history has them (so evidence cleared, replaced or left behind by a
// rewording or reordering is still drawn: evidence-past, was-part-of and continues edges; criteria_past counts them), and
// the gates the caller named. Nothing else is named or counted: a linked task on another repository, retired, or not on this hub
// is simply absent (the caller knows what it linked), and so is every edge with an end out of scope; no attribute is read
// from an out-of-scope task, a draft's publishing task included. Scope is settled from a task's id, repository and
// retirement marker before anything else of it is read.
// - Task ids sent are in-scope linked tasks only. Those past limits.tasks (counted in tasks_more) are in scope but not
//   traced: they are not in tasks and nothing of them is read, but a ref or id may name one (links, parent, a revision's
//   writer), as they are linked.
// - Two limited reads go past the linked tasks, only of a task on the goal's repository and not retired, and never send
//   its id or anything else of it: a draft's publishing task that is not linked has its pull request's metadata read (the
//   number, published, merged and closed times, the merge's base and default branch), which is what drafts[].merge says;
//   and the ancestors of a task are read (number, parent, origin) to tell whether its findings are recorded.
//
// Nothing is inferred. Each state is what the hub recorded; where it recorded nothing the field says unknown (or null),
// never a default that reads as a fact:
// - Approval is a verdict of approve, nothing else. A review that gives no verdict, or comments and reports no new finding,
//   is not approved (review.outcome no_verdict, no_new_findings).
// - Merged is not delivered, and nothing here says delivered. merge says what became of a pull request as GitHub's webhooks
//   told the hub. The hub keeps no record that a specific merge was delivered: delivery is at most named_in_release_notes
//   (this hub's release notes name the item's number, Kinetic's own repository only, shipped.ts), which does not prove
//   that this merge is what shipped. totals.delivered is always null.
// - A pull request is counted once: a draft writer's pull request is the draft's (its merge is via_draft), and totals count
//   merged pull requests by number, however many tasks and drafts name one.
// - A task on the project as a whole (item number 0, task_open) has nothing on GitHub by design: its merge and delivery
//   are not_applicable, which is complete, not missing. So is any task that only reports.
// - Cost: the hub stores 0 both when an attempt's agent reported no cost and when it reported zero, so 0 is unreported
//   (usd null), never $0. Totals add what was reported and count the attempts that were not: a total with unreported > 0
//   is a lower bound.
// - Readiness (FlowReadiness) is the hub's own evaluation, readiness.ts, the one the board, capacity and lead_actions show:
//   whether a record is asked of a task, its own latest record (number, time, legacy), which record each attempt started
//   under, and, for a writer in the queue, whether a confirmation is needed and who acts next. It never says a task may,
//   will or did start beyond what attempts record: other things hold a queued task too (holds, nodes, shares).
// - Lists are bounded (GOAL_FLOW_LIMITS); each says how many in-scope entries it left out (more), and `truncated` says whether anything was.

export const GOAL_FLOW_VERSION=1;

export const GOAL_FLOW_LIMITS=Object.freeze({
 /** Linked tasks traced, in link order: the goal ledger's largest budget. */
 tasks:200,
 /** Attempts per task: the newest, oldest first. */
 attempts:20,
 /** Drafts traced (those the traced tasks' revisions are of). */
 drafts:50,
 /** Revisions per draft: the newest, oldest first. */
 revisions:30,
 /** Decisions per draft (draft.decided) and recorded in its item's room (decision.recorded), newest first. */
 decisions:10,
 /** Graph edges sent in links. */
 links:500,
 /** Criterion refs of the goal's earlier criteria revisions asked of the graph, newest revision first, each in index order:
  * one slice, as the private reader takes at most 500 refs at once. Those past it are counted in criteria_past.more. */
 past_criteria:500,
 /** Refs per blocked_by, and tasks per wait (holds). */
 blockers:20,
 /** Source holds sent (live holds on the traced tasks' source items). */
 holds:100,
 /** Waits sent (question and time gates visible to the reader that hold traced tasks). */
 waits:100,
 /** The largest cost one attempt may record, in USD: above it (or not finite) it is unreported. */
 attempt_usd:10_000,
 /** The longest one attempt may take, in ms (30 days): above it, or ending before it started, its duration is unknown. */
 attempt_ms:30*24*3600*1000,
});

/** A work graph vertex, as graph.ts names it (Ref). */
export type FlowRef=string;

/** The work stage a task's role is: plan (triage, design), execution (a role that writes), review, verification (verify),
 * audit, retro, or other (a reading role the catalog does not name and whose name says no review). */
export type FlowStage='plan'|'execution'|'review'|'verification'|'audit'|'retro'|'other';
export type FlowTaskState='open'|'assigned'|'waiting'|'done'|'superseded'|'abandoned'|'cancelled'|'unknown';
/** running: not ended. unknown: ended with no outcome the hub names. */
export type FlowAttemptOutcome='running'|'done'|'yield'|'lost'|'failed'|'cancelled'|'handoff'|'unknown';

/** What holds a vertex back now, as the graph says (held_by, and the open sources of blocks edges it derives): the
 * in-scope refs that do (at most limits.blockers), and how many more in-scope ones past that. Only what is in scope is
 * visible: empty refs means no visible blocker, NOT that the vertex is clear to run (something out of scope may hold it,
 * and is neither named, counted nor flagged). Whether work runs is its state. */
export type FlowBlockers={refs:FlowRef[],more:number};

/** Who a question is addressed to, as its message recorded it: the roles it names, never a person. */
export type FlowWaitRole='lead'|'operators'|'maintainers'|'advisor';
/** An open question or a time gate that holds traced tasks now (the graph's held_by), shown only where it is proven visible
 * to the reader (goal-flow-waits.ts): a question asked in an item's room on the goal's repository or in the thread of a task
 * in scope; a time gate on a task in scope. One not proven visible is left out with no trace: not named, counted or hinted
 * at, so no wait is NOT a sign that nothing holds the work. An answered question and an elapsed time gate hold nothing and
 * are absent. Never a question's text, author, room or time.
 * - next_action: answer (an open question), wait_until (a time gate, until its time, ms), null (a time gate whose time the
 *   hub cannot read: it holds until someone removes it).
 * - responsible: the roles a question is addressed to, only when its message names roles alone and no hand-over (the lead
 *   first until a time, or passed on) is recorded; else null. Always null for a time gate. It is the gate's, never the
 *   goal's: a goal's next_actor is the ledger's alone and nothing here is read into it. */
export type FlowWait={
 ref:FlowRef,
 kind:'question'|'time',
 /** The traced tasks it holds, in link order: at most limits.blockers, the rest counted in holds_more. */
 holds:FlowRef[],
 holds_more:number,
 next_action:'answer'|'wait_until'|null,
 responsible:FlowWaitRole[]|null,
 until:number|null,
};

/** A condition a hold waits for (its until, gates.ts), as the graph judges it now: met or not. until: a time's, ms. */
export type FlowHoldCondition={ref:FlowRef,kind:'time'|'task'|'item'|'checks',met:boolean,until:number|null};
/** A hold (pr_hold) that stands now on the source item of traced tasks, and what would lift it. It is not a condition for
 * those tasks to start (gates_task_start is always false): an open task is given to a node whether its item is held or not.
 * - stops: what it stops, by the item's kind: merge (a pull request: nothing merges it through Kinetic), draft_and_new_work
 *   (an issue: its draft is not published, gets no automatic rounds, and the hub opens no new writer or triage work on it by
 *   itself), null (the item's kind is not recorded).
 * - conditions: those the reader may see (a time, the goal repository's items and checks, the goal's linked tasks in
 *   scope), at most limits.blockers (conditions_more: visible ones past it). Others are left out with no trace: the list
 *   may not be all of them, and an empty one says nothing of whether there are any.
 * - release: hub_when_all_met when a condition is shown: the hub releases it by itself once every condition it waits for
 *   is met. null: not said. A person or the lead may release any hold at any time. A condition met while the hold stands
 *   (a time gone by, with others not met, or before the hub came round to it) is met: true, and the hold is still here. */
export type FlowSourceHold={
 ref:FlowRef,
 source:FlowRef,
 /** The traced tasks that work on its item, in link order: at most limits.blockers, the rest in tasks_more. */
 tasks:FlowRef[],
 tasks_more:number,
 stops:'merge'|'draft_and_new_work'|null,
 gates_task_start:false,
 conditions:FlowHoldCondition[],
 conditions_more:number,
 release:'hub_when_all_met'|null,
};

/** What a task works on (its part-of edge to an item): an issue or pull request of the goal's repository, or the project as
 * a whole (internal, item number 0). unknown: the graph gave no such edge. */
export type FlowSource={
 ref:FlowRef|null,
 kind:'issue'|'pr'|'internal'|'unknown',
 number:number|null,
 /** The item as the hub last recorded it from GitHub; unknown when it has no record of it (and for internal). */
 item_state:'open'|'closed'|'unknown',
 /** A pull request item merged (true/false), as recorded; null for issues, internal, or not recorded. */
 item_merged:boolean|null,
 blocked_by:FlowBlockers,
};

/** The planned step (plan_*) the graph says produced the task, if one did. */
export type FlowPlan={ref:FlowRef,id:number,state:'planned'|'opened'|'cancelled'|'refused'|'unknown',created_at:number|null,ended_at:number|null};

export type FlowQueue={
 created_at:number,
 priority:number,
 plan:FlowPlan|null,
 /** When its first attempt started; null before any. */
 first_started_at:number|null,
 /** created_at to first_started_at, ms; null before any attempt or when the times disagree. */
 wait_ms:number|null,
};

/** An amount in USD: usd null when none was reported (see the header). */
export type FlowCost={usd:number|null,state:'reported'|'unreported'};
/** A sum of costs: usd adds what was reported; unreported counts the attempts that reported none (usd is then a lower bound). */
export type FlowCostTotal={usd:number,reported:number,unreported:number};
/** A sum of durations: ms adds the ended attempts' known durations; running and unknown count the others. */
export type FlowTimeTotal={ms:number,known:number,running:number,unknown:number};

export type FlowAttempt={
 /** attempt:TASK/N, the ref the graph is being given for attempts. */
 ref:FlowRef,
 n:number,
 /** Its retry index: 0 for the first attempt, 1 for the second... */
 retry:number,
 started_at:number,
 ended_at:number|null,
 outcome:FlowAttemptOutcome,
 /** ended_at - started_at; null while running or when unknown. */
 duration_ms:number|null,
 cost:FlowCost,
 tokens:{input:number,output:number},
 /** The node could not check the task out (its checkout failed) and it was put back to be retried. */
 checkout_failed:boolean,
 /** The number of the task's readiness record this attempt started under (readiness.ts; attempt.readiness), so a retry
  * shows whether it went on under the same confirmation. null: it started under none: no record was asked of it (a
  * reading role, a subtask, the setting off then), or it started before the hub kept records. */
 readiness:number|null,
};

export type FlowAttempts={
 /** Every attempt the task has, shown or not. */
 total:number,
 /** Attempts after the first. */
 retries:number,
 /** Failed attempts the hub counts against the task (task.failures). */
 failures:number,
 list:FlowAttempt[],
 /** The oldest attempts not in list. */
 more:number,
 cost:FlowCostTotal,
 time:FlowTimeTotal,
};

/** What a reading task said, as recorded. outcome, in order:
 * pending      it has not finished (open, assigned, waiting);
 * not_completed it ended without a result (cancelled, abandoned, superseded);
 * stale        its result was marked stale (what it read changed since);
 * approved     verdict approve;
 * changes_requested verdict changes;
 * findings_reported verdict comment (or none) and it reported findings new to the project;
 * no_new_findings verdict comment and it reported none new: NOT an approval;
 * commented    verdict comment where findings are not recorded (an internal task);
 * no_verdict   done, with no verdict (and no new findings): NOT an approval. */
export type FlowReviewOutcome='pending'|'not_completed'|'stale'|'approved'|'changes_requested'|'findings_reported'|'no_new_findings'|'commented'|'no_verdict';
export type FlowReview={
 verdict:'approve'|'changes'|'comment'|null,
 outcome:FlowReviewOutcome,
 /** Findings its report recorded on the project: all of them, and those it was first to report. null where findings are
  * not recorded (internal tasks, whose findings stay in their report). */
 findings:{reported:number,new:number}|null,
 /** The revision it reviewed: its reviews edge. */
 target:{ref:FlowRef,draft:number,revision:number}|null,
};

/** via_draft: the task writes on a draft (FlowTask.draft) and has no pull request of its own apart from the draft's: the
 * merge is the draft's (GoalFlow.drafts), counted there. unpublished: a draft with no pull request (drafts only).
 * unknown: not on record, as for a writer with no pull request and no draft edge (a correction pushed to an existing pull
 * request, or a draft writer the graph does not link to its draft yet), or a draft whose publishing task is out of scope. */
export type FlowMergeState='not_applicable'|'via_draft'|'unpublished'|'open'|'merged'|'closed_unmerged'|'unknown';
export type FlowMerge={
 state:FlowMergeState,
 /** The pull request's number on the goal's repository; null when none, or not on that repository. */
 pull:number|null,
 published_at:number|null,
 merged_at:number|null,
 closed_at:number|null,
 /** The branch it was merged into, and whether that is the default branch, as the merge webhook said; null: not said. */
 base:string|null,
 to_default:boolean|null,
};
export type FlowDelivery={
 /** Never delivered: no record says a specific merge was. named_in_release_notes: merged, and this hub's release notes
  * (Kinetic's own repository only) name the item's number: not proof that this merge is what shipped. not_recorded:
  * nothing of the kind. not_applicable and via_draft: as the merge. */
 state:'not_applicable'|'via_draft'|'named_in_release_notes'|'not_recorded',
};

export type FlowDecision={
 /** draft: what becomes of a draft (draft.decided: take-over, publish, close, set-aside). room: a decision recorded in the
  * item's room (decision.recorded), its text not included: the item's, so every draft on that item shows them. */
 kind:'draft'|'room',
 at:number,
 choice:'take-over'|'publish'|'close'|'set-aside'|null,
 revision:number|null,
 by:'person'|'operator'|'lead'|'hub'|'unknown',
};

/** Where a task's readiness record stands (readiness.ts, HUB.md Readiness), as the hub's own evaluation says: nothing here
 * decides or predicts whether it is dispatched. Names and numbers only: never the record's outcome, constraints,
 * verification, the issue text or its digest, the question or its answer, nor who was asked.
 * requirement, as the project is set now:
 *  required        a writer that is no subtask, in a project with the setting readiness on: an attempt starts only under
 *                  a current record;
 *  off             such a writer in a project with the setting off: it starts without one;
 *  not_applicable  a reading role or a subtask: no record is ever asked of it;
 *  unknown         not read (a flow built without it). */
export type FlowReadinessRequirement='required'|'off'|'not_applicable'|'unknown';
/** current: its next start needs nothing more. missing: no record was agreed for its item. outdated: the one there is was
 * agreed for another version (changed names what). question: the record's question is open. answered: it was answered,
 * and the record waits to be confirmed again. */
export type FlowReadinessState='current'|'missing'|'outdated'|'question'|'answered';
export type FlowReadiness={
 requirement:FlowReadinessRequirement,
 /** For a required writer in the queue (state open), where its start stands: what the board, capacity and lead_actions
  * say (readiness.ts, unready). null otherwise: not required, running (an agent at work goes on under what it started
  * with, and whether a next attempt would wait is not evaluated here), waiting, or ended. */
 state:FlowReadinessState|null,
 /** Whether a confirmation, or first an answer, is needed before it starts: state is not current. null where state is. */
 needed:boolean|null,
 /** The parts of its basis that changed since the record it would start from was agreed, by name (commit, draft revision,
  * issue title or text, answers in the item's room, ...; task: the record is another task's): never what they are. */
 changed:string[],
 /** Who acts next where state says one does: the lead or an operator confirms; or whoever was asked answers (not named). */
 next:{act:'confirm',by:'lead_or_operator'}|{act:'answer',by:'asked'}|null,
 /** Two versions of the item's title or text have the same time: which one holds is not known, so none can be confirmed. */
 unsettled:boolean,
 /** The task's own latest record: its number and when it was confirmed. legacy: confirmed before the hub kept the text
  * that was agreed (#561): it is never current again, and the writer needs one new confirmation. null: it has none. */
 record:{n:number,at:number,legacy:boolean}|null,
};

export type FlowTask={
 ref:FlowRef,
 id:number,
 role:string,
 stage:FlowStage,
 writes:boolean,
 /** The task it is a subtask of (its part-of edge to a task), when that task is the goal's; else null. */
 parent:number|null,
 origin:'lead'|'operator'|'maintainer'|'rule'|'label-legacy'|'hub'|null,
 state:FlowTaskState,
 ended_at:number|null,
 source:FlowSource,
 queue:FlowQueue,
 attempts:FlowAttempts,
 blocked_by:FlowBlockers,
 /** For reading tasks; null for writers. */
 review:FlowReview|null,
 /** The draft the task's revisions are of: the newest it produced (writer), the one it starts from (continues) or reviews,
  * and whether that revision is in what was published (revision <= the draft's published revision); null when the graph
  * gives it no edge to a revision (a writer on a draft has none before its first revision or a continues edge). */
 draft:{id:number,revision:number|null,starts_from:number|null,in_published:boolean|null}|null,
 /** What became of the pull request Kinetic opened with this task's own result (not a draft's: see drafts). */
 merge:FlowMerge,
 delivery:FlowDelivery,
 readiness:FlowReadiness,
};

export type FlowRevision={ref:FlowRef,n:number,
 /** Its writer (its produces edge), when that task is in scope; null otherwise. */
 task:number|null,
 attempt:number,
 /** It only brought the draft up to its base: no writer round. */
 refresh:boolean,
 created_at:number};

export type FlowDraft={
 id:number,
 /** Its item (the revisions' part-of edge). */
 item:FlowRef|null,
 number:number,
 state:'open'|'published'|'closed'|'unknown',
 /** Revisions in all, and the newest (at most limits.revisions), oldest first. */
 revisions_total:number,
 revisions:FlowRevision[],
 revisions_more:number,
 published_revision:number|null,
 decisions:FlowDecision[],
 decisions_more:number,
 /** Its pull request (the fixes edge to its item) and what became of it. */
 merge:FlowMerge,
 delivery:FlowDelivery,
};

/** An edge of the graph slice, both ends the goal's: kind as graph.ts names it (blocks, part-of, produces, continues,
 * reviews, fixes, supersedes, ... and those being added for goals, criteria and attempts); drawn: by the lead or an
 * operator (link), else derived from the hub's tables. */
export type FlowLink={from:FlowRef,to:FlowRef,kind:string,drawn:boolean};

export type GoalFlow={
 v:typeof GOAL_FLOW_VERSION,
 /** criteria_revision: the revision of the goal's criteria its criterion refs are of, as the caller gave it. */
 goal:{key:string,repo:string,ref:FlowRef,criteria_revision:number},
 /** When it was read, ms. */
 at:number,
 tasks:FlowTask[],
 /** In-scope linked tasks past limits.tasks, not traced: not in tasks, nothing of them read; a ref may still name one. */
 tasks_more:number,
 drafts:FlowDraft[],
 drafts_more:number,
 /** The graph slice's edges with both ends in scope; links_more: those past limits.links. The current ones first, then
  * the historical ones (was-part-of, evidence-past, or an end a criterion of an earlier revision), newest revision first:
  * what limits.links leaves out is history before the goal as it is now. */
 links:FlowLink[],
 links_more:number,
 /** The goal's earlier criteria revisions (revisions) and, of their criteria, how many were asked of the graph (asked, at
  * most limits.past_criteria, newest revision first, each in index order) and how many were not (more). Only the asked
  * ones are in scope: one not asked is neither named nor counted in links, nor are its edges (its evidence included).
  * This goal's own history only: nothing of another goal, or of a task out of scope, is counted. */
 criteria_past:{revisions:number,asked:number,more:number},
 totals:{
  tasks:number,
  attempts:number,
  retries:number,
  cost:FlowCostTotal,
  time:FlowTimeTotal,
  by_stage:Record<FlowStage,number>,
  reviews:Record<FlowReviewOutcome,number>,
  /** Distinct pull requests merged (by number), the tasks' own and the drafts', each once; drafts past limits.drafts included. */
  merged:number,
  /** Of those, the ones whose item this hub's release notes name (FlowDelivery): not a delivery count. */
  named_in_release_notes:number,
  /** Always null: the hub records no delivery of a specific merge, so none is counted or claimed. */
  delivered:null,
  /** Of the traced required writers in the queue, how many wait for a confirmation or an answer (readiness.needed). */
  readiness_needed:number,
 },
 /** What holds the traced tasks that the reader may see: open questions and time gates (FlowWait), at most limits.waits;
  * waits_more: visible ones past it. Empty never says that nothing holds the work. */
 waits:FlowWait[],
 waits_more:number,
 /** The live holds on the traced tasks' source items and what would lift them (FlowSourceHold), at most limits.holds;
  * holds_more: those past it. Not conditions for the tasks to start. */
 holds:FlowSourceHold[],
 holds_more:number,
 /** Whether any list was cut, nested ones included: tasks_more, drafts_more, links_more, criteria_past.more, waits_more,
  * holds_more, or any task's attempts.more, blocked_by.more or source.blocked_by.more, any draft's revisions_more or
  * decisions_more, any wait's holds_more, or any hold's tasks_more or conditions_more above 0. */
 truncated:boolean,
};
