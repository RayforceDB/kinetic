import { TaskPrStatus } from "./prs";
import * as L from "../icon-set";
import { KindIcon, NavIcon } from "../icons";
import { useEffect, useRef } from "react";
import { ArrowDown, ExternalLink, Lock } from "../icon-set";
import { onEvent, signInUrl, useHub, toMessage } from "../hub";
import { useHubQuery } from "../query";
import { ago, cost, span, tokens, modelShares, num } from "../format";
import { roomPath, taskPath } from "../route";
import type { Attempt, Outcome, Readiness, TaskDetail } from "../types";
import { AgentMark, Avatar, Decide, Empty, itemUrl, Link, Rich, Section, Speaker, StateBadge, useTick, RoleTag, roleName } from "../ui";
import { Journal } from "../journal";
import { Composer, Thread } from "./rooms";
import { ActivityList } from "./items";
import { Brief, ContextList } from "../brief";

const OUTCOME: Record<string, string> = {
  done: "finished the task",
  lost: "stopped: its connection was lost",
  yield: "stopped and gave the work back",
  failed: "failed",
  handoff: "handed the task on",
  cancelled: "was stopped: the task was cancelled",
};
const YIELD: Record<string, string> = { paused: "its owner paused it", limit: "it reached its owner's limit", quota: "its agent ran out of quota", stopped: "its owner stopped it" };

function Handoffs({ d }: { d: TaskDetail }) {
  const notes = new Map<number, string>();
  for (const e of d.timeline) if (e.type === "task.handoff" && e.data?.note) notes.set(e.data.attempt, e.data.note);
  if (!d.attempts.length)
    return <p className="quiet">{d.readiness && d.readiness.state !== "current" ? `No agent has taken this task yet. ${d.readiness.why}` : "No agent has taken this task yet. It is in the queue; the first free agent that may work on it gets it."}</p>;
  return (
    <ol className="handoffs">
      {d.attempts.map((a: Attempt, i) => {
        const live = a.outcome === null;
        const why = a.outcome === "yield" && a.reason && YIELD[a.reason] ? `: ${YIELD[a.reason]}` : a.outcome === "failed" && a.reason ? `: ${a.reason.slice(0, 200)}` : "";
        return (
          <li key={a.n} className={`hop ${live ? "live" : ""} out-${a.outcome ?? "running"}`}>
            <div className="hop-who">
              {a.login ? <Avatar login={a.login} size={28} /> : <span className="av av-x">?</span>}
              <div>
                <p>
                  <strong>{a.login ? <Link to={`/u/${a.login}`}>@{a.login}</Link> : "An unpaired node"}</strong>'s <AgentMark agent={a.agent} withName model={a.model} />
                  {!a.agent && "agent"}
                  {i > 0 && <span className="muted"> continued from attempt {a.n - 1}</span>}
                </p>
                <p className="muted small">
                  Attempt {a.n} · {live ? `working for ${span(a.assigned_at, Date.now())}` : `${span(a.assigned_at, a.ended_at ?? a.assigned_at)}, ${ago(a.ended_at)}`}
                  {a.input_tokens + a.output_tokens > 0 && ` · ${tokens(a.input_tokens + a.output_tokens)} tokens · ${cost(a.cost_usd)}`}
                  {a.models && Object.keys(a.models).length > 1 && ` · ${modelShares(a.models)}`}
                </p>
              </div>
            </div>
            <p className={`hop-out ${live ? "live" : ""}`}>
              {live ? (d.task.state === "waiting" ? "Waiting on a person's decision" : <><span className="dot live" aria-hidden="true" /> Working now</>) : (OUTCOME[a.outcome!] ?? a.outcome) + why}
            </p>
            {notes.get(a.n) && <blockquote className="hop-note">{notes.get(a.n)}</blockquote>}
            {i < d.attempts.length - 1 && <ArrowDown aria-hidden="true" className="hop-arrow" />}
          </li>
        );
      })}
    </ol>
  );
}

/** What was agreed before the writer starts (HUB.md, Readiness), or why it waits and who acts next. Confirmed by the lead or an operator, not here. */
function ReadinessSection({ r }: { r: Readiness }) {
  const a = r.record;
  return (
    <Section title={r.state === "current" ? "Agreed before it starts" : "Waiting for an agreement"} id="t-ready" icon={r.state === "current" ? L.CircleCheck : L.Hand}>
      <p>{r.why}</p>
      {a && (
        <dl className="facts">
          <div><dt>Outcome</dt><dd>{a.outcome}</dd></div>
          {a.constraints && <div><dt>Constraints</dt><dd>{a.constraints}</dd></div>}
          <div><dt>Verification</dt><dd>{a.verification}<span className="sub">Recorded on task {a.task} {ago(a.at)}</span></dd></div>
        </dl>
      )}
    </Section>
  );
}

export function TaskView({ id }: { id: number }) {
  useTick();
  const s = useHub();
  const { data: d, failure: error, change } = useHubQuery<TaskDetail>("task.get", { task: String(id) });
  // The room it talks in, for the event handler below (its item's room, or its own thread).
  const d0 = useRef<string | undefined>(undefined);
  d0.current = d?.room;
  useEffect(() => onEvent((e) => {
    // Its journal and its messages come whole: they are added as they come. The rest of the task is read again when the hub says it changed.
    if (e.subject === String(id) && e.type === "task.journal")
      change((x) => x.journal && !x.journal.some((y) => y.seq === e.seq) ? { ...x, journal: [...x.journal, { seq: e.seq, ts: e.ts, attempt: e.data.attempt, n: e.data.n, entries: e.data.entries }] } : x);
    // Its own thread, or in its item's room those about it.
    const room = d0.current ?? `#task/${id}`;
    if (e.type !== "room.message" || e.subject !== room || !(room.startsWith("#task/") || e.data.task === id || e.data.task === undefined)) return;
    const m = toMessage(e);
    change((x) => x.thread && !x.thread.some((y) => y.seq === m.seq) ? { ...x, thread: [...x.thread, m], waiting: m.reply_to !== undefined ? x.waiting.filter((w) => w.request !== m.reply_to) : x.waiting } : x);
  }), [id]);

  if (error) return <div className="page"><Empty pic="container" title={error.code === -32601 || /No such task/.test(error.message) ? `There is no task ${id} on this hub.` : "The hub did not answer."}><p><Link to="/tasks">See the tasks</Link>.</p></Empty></div>;
  if (!d) return <div className="page"><p className="quiet" aria-busy="true">Loading task {id}...</p></div>;
  const t = d.task;
  const card = s.work.get(id) ?? t;
  const total = t.usage.input_tokens + t.usage.output_tokens;
  return (
    <div className="page task-page">
      <div className="task-main">
        <div className="page-head">
          <div>
            <h1 className="task-title">{t.title}</h1>
            <p className="lede">{roleName(t.role)}, task {t.id} on {t.number > 0 ? <Link to={roomPath(`#${t.repo.toLowerCase()}/${t.number}`)}>{t.repo.split("/")[1]}{num(t.number)}</Link> : t.repo}</p>
            <p className="head-links">
              <StateBadge state={card.state} />
              {t.number > 0 && <a href={itemUrl(t)} rel="noopener noreferrer">{t.kind === "pr" ? "Pull request" : "Issue"} on GitHub <ExternalLink aria-hidden="true" /></a>}
              {t.pull_url && <a href={t.pull_url} rel="noopener noreferrer">Result: pull request <ExternalLink aria-hidden="true" /></a>}
              {t.comment_url && <a href={t.comment_url} rel="noopener noreferrer">Result: comment <ExternalLink aria-hidden="true" /></a>}
              <Link to={`/p/${t.repo}`}>Project</Link>
            </p>
          </div>
        </div>

        {d.waiting.length > 0 && (
          <Section title="Waiting on a person" id="t-wait" icon={L.Hand}>
            <ul className="waits">
              {d.waiting.map((w) => (
                <li key={w.request} className="wait wait-approval">
                  <div className="wait-body"><Speaker from={w.from} compact /><div className="wait-text"><Rich text={w.text} room={w.room} /></div></div>
                  {d.access.approve && s.session.user ? <Decide request={w.request} room={w.room} /> : <p className="muted small">A maintainer of {t.repo} or an operator decides.</p>}
                </li>
              ))}
            </ul>
          </Section>
        )}

        {d.readiness && <ReadinessSection r={d.readiness} />}

        {d.instructions || d.brief?.why || d.brief?.context.length || d.brief?.scope ? <Instructions d={d} text={d.instructions ?? ""} /> : null}

        <Section title="Who worked on it" id="t-hops" icon={KindIcon.handoff}><Handoffs d={d} /></Section>

        <Section title="Journal" id="t-journal" icon={KindIcon.journal}>
          {d.journal ? (
            <Journal batches={d.journal} />
          ) : (
            <div className="locked">
              <Lock aria-hidden="true" />
              <p>
                The journal (what the agent said and did) and the task's thread are open to the maintainers of {t.repo}, to the people whose agents worked on it and
                to the hub's operators.{" "}
                {!s.session.user && s.session.signIn && <><a href={signInUrl()}>Sign in with GitHub</a> if you are one of them.</>}
              </p>
            </div>
          )}
        </Section>

        {t.output && (
          <Section title="Result" id="t-out" icon={L.CircleCheck}>
            <div className="output">{t.output}</div>
          </Section>
        )}

        {d.actions && d.actions.length > 0 && (
          <Section title={`Done by the lead and operators · ${d.actions.length}`} id="t-actions" icon={L.Bot}>
            <p className="quiet small">What the lead, operators and maintainers did to this task's item and its pull request: work given or withdrawn on the hub, and what went to GitHub through the App (merges, reviews, comments, labels). Only operators see this.</p>
            <ActivityList activity={d.actions} />
          </Section>
        )}

        {d.thread && (
          <Section title={`Thread · ${d.thread.length}`} id="t-thread" icon={NavIcon.rooms} action={<Link to={roomPath(d.room ?? `#task/${id}`)} className="more">{d.room && !d.room.startsWith("#task/") ? "Open the room" : "Open the thread"}</Link>}>
            {/* Requests still open are decided above. */}
            <Thread room={d.room ?? `#task/${id}`} messages={d.thread.slice(-30)} canDecide={d.access.approve && !!s.session.user && d.waiting.length === 0} />
            <Composer room={`#task/${id}`} />
          </Section>
        )}
      </div>

      <aside className="task-side" aria-label="About this task">
        <dl className="facts">
          <div><dt>State</dt><dd><StateBadge state={card.state} />{card.stale_at ? <span className="sub">Stale: the pull request moved past this head {ago(card.stale_at)}</span> : null}</dd></div>
          <div><dt>Opened</dt><dd>{ago(t.created_at)}</dd></div>
          {t.ended_at && <div><dt>Ended</dt><dd>{ago(t.ended_at)}</dd></div>}
          <div><dt>Tokens</dt><dd>{tokens(total)}<span className="sub">{tokens(t.usage.input_tokens)} in, {tokens(t.usage.output_tokens)} out</span></dd></div>
          <div><dt>Cost</dt><dd>{cost(t.usage.cost_usd)}{t.budget_tokens ? <span className="sub">budget {tokens(t.budget_tokens)} tokens</span> : null}</dd></div>
          <div><dt>Agents</dt><dd>{t.attempts} attempt{t.attempts === 1 ? "" : "s"}, {t.handoffs} handoff{t.handoffs === 1 ? "" : "s"}</dd></div>
          {t.outcome && <div><dt>Pull request</dt><dd><OutcomeLine o={t.outcome} /></dd></div>}
          {d.checkpoints && <div><dt>Checkpoints</dt><dd>{d.checkpoints.length}{d.checkpoints.length > 0 && <span className="sub mono">{d.checkpoints.at(-1)!.patch_sha.slice(0, 12)}, {ago(d.checkpoints.at(-1)!.ts)}</span>}</dd></div>}
        </dl>
        <TaskPrStatus task={t} />
        {t.contributors.length > 0 && (
          <Section title="Credited" id="t-credit" icon={L.Award}>
            <ul className="plain-list">{t.contributors.map((l) => <li key={l}><Avatar login={l} size={20} /> <Link to={`/u/${l}`}>@{l}</Link></li>)}</ul>
          </Section>
        )}
        {d.parent && (
          <Section title="Part of" id="t-parent" icon={NavIcon.tasks}>
            <p><Link to={taskPath(d.parent.id)}>{d.parent.title}</Link> <StateBadge state={d.parent.state} /></p>
          </Section>
        )}
        {d.subtasks.length > 0 && (
          <Section title={`Subtasks · ${d.subtasks.length}`} id="t-subs" icon={L.ListTree}>
            <ul className="plain-list">{d.subtasks.map((c) => <li key={c.id}><StateBadge state={c.state} /> <Link to={taskPath(c.id)}>{c.title}</Link> <RoleTag role={c.role} /></li>)}</ul>
          </Section>
        )}
        {!d.thread && <p className="small side-note"><Lock aria-hidden="true" className="ic" /> The thread is private.</p>}
        {t.body && (
          <Section title={t.kind === "pr" ? "Pull request" : "Issue"} id="t-body" icon={(t.kind === "pr" ? KindIcon.pr : KindIcon.issue)}>
            <div className="body-text">{t.body.slice(0, 1200)}{t.body.length > 1200 ? "…" : ""}</div>
          </Section>
        )}
      </aside>
    </div>
  );
}

/** What the coordinator asked of this one task past its role: private, like the thread. */
function Instructions({ d, text }: { d: TaskDetail; text: string }) {
  const last = d.timeline.filter((e) => e.type === "task.instructed").at(-1);
  const who = last?.data?.by?.token ?? last?.data?.by?.login ?? null;
  return (
    <Section title="Instructions for this task" id="t-instr" icon={L.ClipboardList}
      action={last ? <span className="muted small">{who ? `${who}, ` : ""}{ago(last.ts)}</span> : undefined}>
      <p className="quiet small">From the coordinator, for this task only: the agent gets them right after its role's prompt, and a change reaches a working agent at once. Private, like the thread.</p>
      <Brief brief={d.brief ?? null} />
      {text ? <pre className="prompt-view instr-view">{text}</pre> : null}
      {d.brief?.context.length ? <ContextList context={d.brief.context} /> : null}
    </Section>
  );
}

/** How Kinetic's pull request for the task ended on GitHub, its latest review and its checks. */
function OutcomeLine({ o }: { o: Outcome }) {
  const when = o.merged_at ?? o.closed_at;
  return (
    <>
      <span className={`outcome o-${o.state}`}>
        {o.state === "merged" ? <L.GitMerge aria-hidden="true" /> : o.state === "closed" ? <L.GitPullRequestClosed aria-hidden="true" /> : <L.GitPullRequest aria-hidden="true" />}
        {o.state === "merged" ? "merged" : o.state === "closed" ? "closed without merging" : "open"}
      </span>
      {when ? <span className="sub">{ago(when)}</span> : null}
      {o.review && <span className="sub">review: {o.review.replace("_", " ")}</span>}
      {o.checks && <span className={`sub ${o.checks === "failure" ? "accent" : ""}`}>checks: {o.checks === "failure" ? `failing (${o.failing.join(", ")})` : "passing"}</span>}
    </>
  );
}
