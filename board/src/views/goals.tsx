import * as L from "../icon-set";
import { useEffect, useState } from "react";
import { signInUrl, useHub } from "../hub";
import { ago } from "../format";
import { projectPath, taskPath } from "../route";
import { acceptedLine, answerNotes, budgetLine, byProject, criterionMark, doneStaleLine, evidenceAt, gapsLine, goalsMount, markLabel, nextActor, initialGoals, loadGoals, moreLine, nowLine, projectLine, shownFor, statusLabel, type GoalView, type GoalsState } from "../goals";
import { Empty, Link, Section, useTick } from "../ui";
import { GoalFlowPanel } from "./goal-flow";

// Goals (src/hub/goal-board.ts): each project's goals side by side, read only. What each does next or why it is blocked,
// when it last moved and how many of the tasks its budget allows are linked to it. For operators and a project's maintainers.
// Per criterion: its verdict and a one-line finding; never a link to the report, which stays private to the hub.
// The page is mounted anew for each identity (goalsIdentity: the session, the viewer's scope and the repository), so
// nothing loaded for one is ever drawn for another; it is asked of the hub with the session's token and kept nowhere else.

const REFRESH_MS = 60_000;

/** The goal a card's flow is open for: one at a time, on selection only. */
const flowSelection = (g: Pick<GoalView, "repo" | "key">) => `${g.repo.toLowerCase()}\n${g.key}`;
const flowDomId = (g: Pick<GoalView, "repo" | "key">) => `goal-flow-${g.repo}-${g.key}`.replace(/[^A-Za-z0-9_-]/g, "-");

type FlowOpen = { id: string; csrf: string; open: boolean; toggle: () => void };

function Goal({ g, flow }: { g: GoalView; flow: FlowOpen }) {
  const now = nowLine(g);
  const stale = doneStaleLine(g);
  const actor = nextActor(g);
  const total = g.criteria.length + g.criteria_more;
  return (
    <li className={`finding note goal goal-card goal-${g.status}${stale ? " goal-done-stale" : ""}`}>
      <p>
        <strong>{g.title}</strong> <span className={`badge${g.status === "blocked" || stale ? " hot" : ""}`}>{statusLabel[g.status]}</span>{" "}
        {stale && <><span className="badge hot">Evidence stale</span>{" "}</>}
        <span className="muted small">{g.key} · priority {g.priority}</span>
      </p>
      {stale && <p className="notice" role="alert">{stale}</p>}
      {now.text && <p><span className="muted">{now.label}:</span> {now.text}</p>}
      {g.status !== "done" && (
        <p className="goal-actor"><span className="muted">Who acts next:</span> <span className={actor.actor ? "" : "muted"}>{actor.who}</span></p>
      )}
      {total > 0 && <p className="goal-gaps small"><strong>{acceptedLine(g)}</strong> · {gapsLine(g)}</p>}
      {g.criteria.length > 0 && (
        <details className="small" open={!!stale}>
          <summary>Done when ({total})</summary>
          <ul className="goal-criteria">{g.criteria.map((c, i) => {
            const e = evidenceAt(g, i);
            const { mark, finding } = criterionMark(e);
            return (
              <li key={i} className={`evidence-${e.state} goal-mark-${mark}`}>
                <span className={`badge goal-mark${mark === "accepted" ? " ok" : mark === "stale" || mark === "rejected" ? " hot" : ""}`}>{markLabel[mark]}</span>{" "}
                {c}
                {e.task !== null && <span className="muted"> · <Link to={taskPath(e.task)}>#{e.task}</Link>, attempt {e.attempt}</span>}
                {finding && <span className="goal-finding">{finding}</span>}
              </li>
            );
          })}</ul>
          {g.criteria_more > 0 && <p className="muted">{moreLine(g.criteria_more, "criterion", "criteria")}</p>}
        </details>
      )}
      <p className="muted small">
        {g.progress_at ? `Last progress ${ago(g.progress_at)}` : "No progress yet"} · {budgetLine(g)}
        {g.tasks.length > 0 && <> · {g.tasks.map((t, i) => <span key={t}>{i ? ", " : ""}<Link to={taskPath(t)}>#{t}</Link></span>)}</>}
        {g.tasks_more > 0 && <> {moreLine(g.tasks_more, "linked task")}</>}
        {" "}· updated {ago(g.updated_at)} (revision {g.revision})
      </p>
      <p className="small goal-flow-toggle">
        <button type="button" className="linkish" aria-expanded={flow.open} aria-controls={flow.open ? flowDomId(g) : undefined} onClick={flow.toggle}>
          {flow.open ? "Hide the flow" : "Show the flow"}
        </button>
        <span className="muted"> · its tasks from source to pull request: attempts, holds, reviews, evidence</span>
      </p>
      {flow.open && <GoalFlowPanel id={flow.id} csrf={flow.csrf} goal={g} domId={flowDomId(g)} />}
    </li>
  );
}

export function GoalsView({ repo }: { repo?: string }) {
  const s = useHub();
  const m = goalsMount({ user: s.session.user, viewer: s.viewer, repo: repo ?? null });
  // Another session, scope or repository is another page: its state starts over, never from the last one's.
  return <GoalsPage key={m.key} id={m.id} csrf={m.csrf} repo={m.repo} />;
}

function GoalsPage({ id, csrf, repo }: { id: string | null; csrf: string; repo: string | null }) {
  const [state, setState] = useState<GoalsState>(() => initialGoals(id));
  const [round, setRound] = useState(0);
  // The goal whose flow is open; this page is mounted per identity, so a new session, scope or project starts with none.
  const [selected, setSelected] = useState<string | null>(null);
  useTick(REFRESH_MS);
  useEffect(() => {
    if (!id) return;
    let off = false;
    void loadGoals(id, csrf, repo).then((next) => { if (!off) setState(next); });
    const t = setTimeout(() => setRound((n) => n + 1), REFRESH_MS);
    return () => { off = true; clearTimeout(t); };
  }, [round]);
  const shown = shownFor(state, id);
  // A goal no longer in the answer (gone, or moved out of view) closes its flow rather than keep what was read of it.
  const present = shown.kind === "ready" && selected !== null && shown.answer.goals.some((g) => flowSelection(g) === selected);
  useEffect(() => { if (shown.kind === "ready" && selected !== null && !present) setSelected(null); }, [shown.kind, present, selected]);
  const flowOf = (g: GoalView): FlowOpen => {
    const k = flowSelection(g);
    return { id: id ?? "", csrf, open: !!id && selected === k, toggle: () => setSelected((s) => (s === k ? null : k)) };
  };
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Goals{repo ? <> in <Link to={projectPath(repo)}>{repo}</Link></> : null}</h1>
          <p className="lede">The goals each project works toward at once: what each does next or why it is blocked, when it last moved, and how many tasks are linked to it of the most its budget allows; which criteria are accepted and who acts next. Private to operators and maintainers, read only.</p>
        </div>
      </div>
      {shown.kind === "signed-out" ? (
        <Empty pic="journal" title="For the hub's operators and the projects' maintainers."><p><a href={signInUrl()}>Sign in</a> to see the goals of the projects you maintain.</p></Empty>
      ) : shown.kind === "refused" ? (
        <Empty pic="journal" title="Not for this account."><p>{shown.why}</p></Empty>
      ) : shown.kind === "loading" ? (
        <p className="quiet" aria-busy="true">Loading the goals…</p>
      ) : shown.kind === "failed" ? (
        <p className="quiet" role="alert">Could not load the goals: {shown.why}. <button type="button" className="linkish" onClick={() => setRound((n) => n + 1)}>Try again</button></p>
      ) : shown.answer.goals.length === 0 && !shown.answer.partial ? (
        <Empty pic="journal" title="No goals here.">
          <p>{shown.answer.scope === "operator" ? "No project has a goal yet." : "None of the projects you maintain has a goal yet."}</p>
        </Empty>
      ) : (
        <>
          {byProject(shown.answer.goals).map((p) => (
            <Section key={p.repo} title={p.repo} id={`g-${p.repo.replace(/[^A-Za-z0-9-]/g, "-")}`} icon={L.ListChecks}
              action={<span className="muted small">{projectLine(p.goals)}</span>}>
              <ul className="plain-list findings">{p.goals.map((g) => <Goal key={g.key} g={g} flow={flowOf(g)} />)}</ul>
            </Section>
          ))}
          {answerNotes(shown.answer).map((n) => <p className="notice small" role="status" key={n}>{n}</p>)}
        </>
      )}
    </div>
  );
}
