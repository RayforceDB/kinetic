import { useEffect, useRef, useState } from "react";
import { signInUrl, usePick } from "../hub";
import { ago } from "../format";
import { taskPath } from "../route";
import type { GoalView } from "../goals";
import {
  ATTACHMENT_NOTE, DELIVERY_LIMITS, attemptLine, criteriaBinding, costLine, decisionLine, deliveryLine, draftLine, evidenceEdgeLabel, flowAnswered,
  flowEmpty, flowFor, flowLoading, holdCutLine, holdLine, isLive, showHoldLine, limitNotes, linkSummary, loadFlow, mergeLine, phaseLabel, readinessLine, refLabel, shownFlow,
  stageLabel, staleNotes, taskGates, taskStateLabel, taskSteps, totalsLines, waitCutLine, type FlowState, type FlowTask, type GoalFlow,
} from "../goal-flow";
import { holdLines, WAIT_LIMITS, waitLine } from "../goal-flow-waits";
import { Link } from "../ui";

// One goal's flow, on its card (goal-flow.ts for the rules): asked of the hub only once somebody opens it, with the
// session's token, and kept nowhere but here. Mounted under the page's identity and the goal (flowFor), so a change of
// session, scope or project starts it over: nothing read for one is drawn for another. Read again when the goal's
// revision on the card changes, when the board reconnects to the hub, or on asking; until then what was read stays,
// said to be old.

export function GoalFlowPanel({ id, csrf, goal, domId }: { id: string; csrf: string; goal: GoalView; domId: string }) {
  const key = flowFor(id, goal.repo, goal.key);
  const [state, setState] = useState<FlowState | null>(null);
  const [round, setRound] = useState(0);
  const live = usePick((s) => s.status === "live");
  const wasLive = useRef(live);
  // Back from a lost connection: what was read may have moved meanwhile.
  useEffect(() => {
    if (live && !wasLive.current) setRound((n) => n + 1);
    wasLive.current = live;
  }, [live]);
  useEffect(() => {
    const ask = new AbortController();
    const revision = goal.revision;
    setState((s) => flowLoading(s, key));
    void loadFlow(csrf, goal.repo, goal.key, fetch, ask.signal).then((a) => {
      if (!ask.signal.aborted) setState((s) => flowAnswered(s, key, a, revision));
    });
    return () => ask.abort();
  }, [key, goal.revision, round]);

  const shown = shownFlow(state, key);
  const again = <button type="button" className="linkish" onClick={() => setRound((n) => n + 1)}>Read it again</button>;
  let body;
  if (shown.kind === "signed-out") body = <p className="quiet" role="alert">Your session on the board ended. <a href={signInUrl()}>Sign in</a> to see this goal's flow.</p>;
  else if (shown.kind === "refused" || shown.kind === "missing") body = <p className="quiet" role="alert">{shown.why} {again}</p>;
  else if (!shown.last) {
    body = shown.kind === "failed"
      ? <p className="quiet" role="alert">Could not read this goal's flow: {shown.why}. {again}</p>
      : <p className="quiet" aria-busy="true">Reading this goal's flow…</p>;
  } else {
    const notes = staleNotes(shown, goal.revision, live);
    body = (
      <>
        {notes.map((n) => <p key={n} className="goal-flow-stale small" role="status">{n}</p>)}
        <FlowBody f={shown.last.flow} goal={goal} />
        <p className="muted small goal-flow-foot">
          Read {ago(shown.last.at) || "just now"}{shown.kind === "loading" ? " · reading again…" : <> · {again}</>}
        </p>
      </>
    );
  }
  return (
    <section className={`goal-flow${shown.kind === "ready" || shown.kind === "loading" && shown.last ? "" : " goal-flow-bare"}`} id={domId} aria-label={`Flow of goal ${goal.key}`} aria-busy={shown.kind === "loading"}>
      {body}
    </section>
  );
}

export function FlowBody({ f, goal }: { f: GoalFlow; goal: GoalView }) {
  const now = Date.now();
  const limits = limitNotes(f);
  return (
    <>
      <div className="goal-flow-totals small">{totalsLines(f).map((l) => <p key={l}>{l}</p>)}</div>
      {flowEmpty(f) ? (
        <p className="quiet">No linked task on {f.goal.repo} has been traced yet. Tasks linked on another project, retired, or not on this hub are not shown.</p>
      ) : (
        <ol className="goal-flow-tasks">{f.tasks.map((t) => <FlowTaskItem now={now} key={t.id} t={t} f={f} />)}</ol>
      )}
      {(f.drafts.length > 0 || f.drafts_more > 0) && <Drafts f={f} />}
      <Evidence f={f} goal={goal} />
      <Links f={f} />
      <p className="goal-flow-limit small">{DELIVERY_LIMITS}</p>
      {limits.map((n) => <p key={n} className="goal-flow-limit small" role="note">{n}</p>)}
    </>
  );
}

function TaskRef({ at: r }: { at: string }) {
  const l = refLabel(r);
  return l.task !== null && r.startsWith("task:") ? <Link to={taskPath(l.task)}>{l.text}</Link> : <>{l.text}</>;
}

function FlowTaskItem({ t, f, now }: { now: number; t: FlowTask; f: GoalFlow }) {
  const steps = taskSteps(t, f);
  const hold = holdLine(t.blocked_by);
  const srcHold = holdLine(t.source.blocked_by);
  // Waits and holds that do not list this task but do hold it (a cut list) are shown too; what cannot be told is said.
  const { waits, holds, unsure } = taskGates(f, t);
  const live = isLive(t.state);
  const ready = readinessLine(t);
  return (
    <li className={`goal-flow-task state-${t.state}`}>
      <p className="goal-flow-task-head">
        <Link to={taskPath(t.id)}>#{t.id}</Link> <span>{t.role}</span>{" "}
        <span className="badge">{stageLabel[t.stage] ?? t.stage}</span>{" "}
        <span className={`badge${t.state === "done" ? " ok" : t.state === "waiting" || hold.held && live ? " hot" : t.state === "assigned" ? " st-assigned" : ""}`}>{taskStateLabel[t.state] ?? t.state}</span>
        {t.parent !== null && <span className="muted small"> · subtask of <Link to={taskPath(t.parent)}>#{t.parent}</Link></span>}
        {t.ended_at !== null && !live && <span className="muted small"> · ended {ago(t.ended_at)}</span>}
      </p>
      {showHoldLine(t, { waits, holds }) && (
        <p className={`small goal-flow-hold${hold.held ? " held" : ""}`}>
          {hold.held ? <>Held by {t.blocked_by.refs.map((r, i) => <span key={r}>{i ? ", " : ""}<TaskRef at={r} /></span>)}{t.blocked_by.more > 0 && <> and {t.blocked_by.more} more</>}</> : hold.text}
        </p>
      )}
      {srcHold.held && <p className="small goal-flow-hold held">Its source {srcHold.text.replace(/^Held/, "is held")}</p>}
      {ready && <p className={`small goal-flow-readiness${ready.needed ? " needed" : ""}`} role={ready.needed ? "status" : undefined}>{ready.text}</p>}
      {waits.length > 0 && (
        <ul className="small plain goal-flow-waits" aria-label="What it waits on">
          {waits.map((w) => {
            const cut = waitCutLine(w);
            return <li key={w.ref}>{waitLine(w, now)}{cut && <span className="muted goal-flow-cut"> · {cut}</span>}</li>;
          })}
          <li className="muted">{WAIT_LIMITS}</li>
        </ul>
      )}
      {holds.map((h) => (
        <div key={h.ref} role="group" className="small goal-flow-source-hold" aria-label="A hold on its item">
          {holdLines(h, now).map((l, i) => <p key={i} className={i ? "muted" : undefined}>{l}</p>)}
          {holdCutLine(h) && <p className="muted goal-flow-cut">{holdCutLine(h)}</p>}
        </div>
      ))}
      {unsure.map((u) => <p key={u} className="small goal-flow-unsure goal-flow-stale" role="note">{u}</p>)}
      <ol className="goal-flow-steps">
        {steps.map((s) => (
          <li key={s.key} className={`goal-step step-${s.phase}${s.hot ? " step-hot" : ""}`} aria-current={s.phase === "current" ? "step" : undefined}>
            <span className="goal-step-label">{s.label} <span className="goal-step-phase">{phaseLabel[s.phase]}</span></span>
            <span className="goal-step-text">{s.text}</span>
          </li>
        ))}
      </ol>
      {t.attempts.list.length > 0 && (
        <details className="small goal-flow-attempts" open={t.attempts.list.some((a) => a.outcome === "running")}>
          <summary>Attempts ({t.attempts.total}) · {costLine(t.attempts.cost, t.attempts.time)}</summary>
          <ol className="plain">
            {t.attempts.more > 0 && <li className="muted">{t.attempts.more} older {t.attempts.more === 1 ? "attempt" : "attempts"} not shown</li>}
            {t.attempts.list.map((a) => (
              <li key={a.n} className={`attempt-${a.outcome}`}>{attemptLine(a)} <span className="muted">· started {ago(a.started_at)}</span></li>
            ))}
          </ol>
        </details>
      )}
    </li>
  );
}

function Drafts({ f }: { f: GoalFlow }) {
  return (
    <div className="goal-flow-drafts">
      <h4>Drafts and their pull requests</h4>
      <ul className="plain">
        {f.drafts.map((d) => (
          <li key={d.id} className="small">
            <p>{draftLine(d)}</p>
            <p><span className="muted">Pull request:</span> {mergeLine(d.merge)} · <span className="muted">Delivery:</span> {deliveryLine(d.delivery)}</p>
            {(d.revisions.length > 0 || d.decisions.length > 0) && (
              <details>
                <summary>Revisions and decisions</summary>
                <ol className="plain">
                  {d.revisions_more > 0 && <li className="muted">{d.revisions_more} older revisions not shown</li>}
                  {d.revisions.map((r) => (
                    <li key={r.ref}>
                      Revision {r.n}{r.refresh ? ", brought up to its base (no writer round)" : r.task !== null ? <>, by <Link to={taskPath(r.task)}>#{r.task}</Link> attempt {r.attempt}</> : ", writer not in this goal"}
                      {d.published_revision === r.n && <span className="badge ok">published</span>}
                      {r.created_at > 0 && <span className="muted"> · {ago(r.created_at)}</span>}
                    </li>
                  ))}
                </ol>
                {d.decisions.length > 0 && (
                  <ul className="plain">
                    {d.decisions.map((x, i) => <li key={i}>{decisionLine(x)} <span className="muted">· {ago(x.at)}</span></li>)}
                    {d.decisions_more > 0 && <li className="muted">{d.decisions_more} older decisions not shown</li>}
                  </ul>
                )}
              </details>
            )}
          </li>
        ))}
      </ul>
      {f.drafts_more > 0 && <p className="muted small">{f.drafts_more} more drafts not shown</p>}
    </div>
  );
}

function Evidence({ f, goal }: { f: GoalFlow; goal: GoalView }) {
  const b = criteriaBinding(f, goal);
  if (b.rows.length === 0 && b.earlier.length === 0) return null;
  return (
    <details className="goal-flow-evidence small" open={!b.bound}>
      <summary>Evidence in the graph, per criterion (criteria revision {b.revision})</summary>
      {b.warning && <p className="goal-flow-stale small" role="status">{b.warning}</p>}
      <p className="muted">{ATTACHMENT_NOTE}</p>
      <ul className="plain">
        {b.rows.map((r) => (
          <li key={r.index}>
            <strong>Criterion {r.index + 1}</strong>{!b.bound && <span className="muted"> (criteria revision {r.revision})</span>}
            {r.label !== null ? <> {r.label}</> : r.note ? <span className="muted"> · {r.note}</span> : null}
            {r.edges.length === 0 ? <span className="muted"> · no evidence edge</span> : (
              <ul className="plain">{r.edges.map((e) => (
                <li key={e.attempt + e.state} className={`evidence-edge edge-${e.state}`}>
                  <span className={`badge${e.state === "stale" ? " no" : ""}`}>{e.state === "past" ? "past" : "current"}</span> {refLabel(e.attempt).text}: {evidenceEdgeLabel[e.state]}
                </li>
              ))}</ul>
            )}
          </li>
        ))}
      </ul>
      {b.earlier.length > 0 && (
        <>
          <p className="muted">Earlier criteria revisions (historical):</p>
          <ul className="plain">{b.earlier.map((c) => (
            <li key={`${c.revision}/${c.index}`} className="edge-past">
              Criterion {c.index + 1} of criteria revision {c.revision}: {c.edges.map((e) => `${refLabel(e.attempt).text} (historical)`).join(", ") || "no evidence edge"}
            </li>
          ))}</ul>
        </>
      )}
    </details>
  );
}

function Links({ f }: { f: GoalFlow }) {
  const s = linkSummary(f);
  if (s.length === 0 && f.links_more === 0) return null;
  const cur = s.filter((x) => !x.past).reduce((n, x) => n + x.n, 0);
  const past = s.filter((x) => x.past).reduce((n, x) => n + x.n, 0);
  return (
    <details className="goal-flow-links small">
      <summary>Graph links: {cur} current, {past} historical{f.links_more > 0 ? `, ${f.links_more} not sent` : ""}</summary>
      <ul className="plain">
        {s.map((x) => (
          <li key={`${x.past}-${x.kind}`} className={x.past ? "edge-past" : ""}>
            <span className="badge">{x.past ? "historical" : "current"}</span> {x.kind}: {x.n}{x.drawn ? ` (${x.drawn} drawn by the lead or an operator)` : ""}
          </li>
        ))}
      </ul>
    </details>
  );
}
