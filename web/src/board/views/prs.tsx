import * as L from "lucide-react";
import { useEffect, useState } from "react";
import { ExternalLink } from "lucide-react";
import { callWhenLive, HubError, onEvent, useHub } from "../hub";
import { ago, cost, tokens } from "../format";
import { KindIcon } from "../icons";
import { taskPath } from "../route";
import type { Metrics, PrStatus, Spread } from "../types";
import { Link, RoleTag, Section } from "../ui";

// Pull requests' way to a merge (HUB.md, Pull request status): what Kinetic's roles concluded at the
// current head, what runs, what is stale, GitHub's checks and reviews, and what still blocks a merge.
// And metrics: merged fixes and the time between stages, the measure of Kinetic's work.

const errorText = (e: unknown) => (e instanceof HubError ? e.message : "Could not reach the hub");
const BLOCKER: Record<string, string> = {
  closed: "Closed", draft: "Draft", conflicts: "Conflicts", "checks-failing": "Checks failing", "checks-pending": "Checks pending",
  "changes-requested": "Changes requested", "review-required": "Review required", "behind-base": "Behind its base", "blocked-by-protection": "Blocked by protection",
  "mergeability-unknown": "Mergeability unknown", "verdict-changes": "Agents asked for changes", "verdict-unclear": "Agents could not tell", "verdict-missing": "No verdict from agents", running: "Agents at work", "missing-role": "Roles not run", dependency: "Waits on another PR",
};
const VERDICT: Record<string, string> = { approve: "approves", changes: "asks for changes", comment: "comments" };
const pullOf = (url: string | null | undefined) => { const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)$/.exec(url ?? ""); return m ? { repo: m[1]!, number: Number(m[2]) } : null; };

/** Read again, once, when something about these pull requests may have changed. */
function useReload(load: () => void, repo: string | null, deps: unknown[]) {
  const { status } = useHub();
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    load();
    const stop = onEvent((e) => {
      const r = typeof e.data?.repo === "string" ? e.data.repo.toLowerCase() : e.type === "project.items" ? e.subject.toLowerCase() : null;
      const moved = e.type === "pr.status" || e.type === "project.items" || ["task.done", "task.stale", "task.superseded", "task.started", "task.opened", "task.published"].includes(e.type);
      if (moved && (!repo || !r || r === repo.toLowerCase())) { clearTimeout(timer); timer = setTimeout(load, 1500); }
    });
    return () => { stop(); clearTimeout(timer); };
  }, [...deps, status === "live"]);
}

export function PrStatusCard({ s, compact = false }: { s: PrStatus; compact?: boolean }) {
  const now = s.roles.filter((r) => r.current && !r.stale);
  return (
    <article className={`prcard ${s.ready_to_merge ? "ready" : s.state !== "open" ? "closed" : "blocked"}`}>
      <header className="prcard-head">
        <a href={s.url} rel="noopener noreferrer" className="prcard-title"><KindIcon.pr aria-hidden="true" className="ic" />#{s.number} {s.title} <ExternalLink aria-hidden="true" className="ic" /></a>
        <span className={`tag ${s.ready_to_merge ? "ok" : s.state === "merged" ? "" : "warn"}`}>{s.ready_to_merge ? "Ready to merge" : s.state === "merged" ? "Merged" : s.state === "closed" ? "Closed" : `${s.blockers.length} blocker${s.blockers.length === 1 ? "" : "s"}`}</span>
      </header>
      <p className="muted small">
        {s.head.sha && <span className="mono">{s.head.sha.slice(0, 10)}</span>}
        {s.base.ref && <> into <span className="mono">{s.base.ref}</span></>}
        {s.result_of && <> · result of <Link to={taskPath(Number(s.result_of.task))}>task {s.result_of.task}</Link> ({s.result_of.role} of #{s.result_of.number})</>}
        {s.linked_issues.length > 0 && <> · closes {s.linked_issues.map((n) => `#${n}`).join(", ")}</>}
        {" "}· checks {s.checks.state} · reviews {s.reviews.state.replace("_", " ")}
      </p>
      {s.blockers.length > 0 && (
        <ul className="blockers">
          {s.blockers.map((b) => <li key={b.kind}><strong>{BLOCKER[b.kind] ?? b.kind}</strong> <span className="muted">{b.detail}</span></li>)}
        </ul>
      )}
      {!compact && (now.length > 0 || s.running.length > 0 || s.stale.length > 0) && (
        <ul className="prroles">
          {now.map((r) => (
            <li key={r.role}><RoleTag role={r.role} /> <Link to={taskPath(Number(r.task))}>{r.state === "done" ? (r.verdict ? VERDICT[r.verdict] : "done, no verdict") : r.state}</Link>{r.by && <span className="muted"> · @{r.by}</span>}</li>
          ))}
          {s.running.filter((r) => !now.some((x) => x.task === r.task)).map((r) => (
            <li key={r.task}><RoleTag role={r.role} /> <Link to={taskPath(Number(r.task))}>{r.state}</Link>{r.by && <span className="muted"> · @{r.by}</span>}</li>
          ))}
          {s.stale.map((r) => <li key={`s${r.task}`} className="muted"><RoleTag role={r.role} /> <Link to={taskPath(Number(r.task))}>stale</Link> <span className="mono">{r.ref.slice(0, 10)}</span></li>)}
        </ul>
      )}
      {s.depends_on.length > 0 && <p className="small muted">Depends on {s.depends_on.map((d) => <a key={d.number} href={d.url} rel="noopener noreferrer">#{d.number} ({d.state}) </a>)}</p>}
    </article>
  );
}

/** The pull requests Kinetic has a part in, in one project, ready ones first. */
export function ProjectPrsSection({ repo }: { repo: string }) {
  const [prs, setPrs] = useState<PrStatus[] | null>(null);
  const [error, setError] = useState("");
  const load = () => { callWhenLive<{ prs: PrStatus[] }>("project.prs", { repo }).then((d) => { setPrs(d.prs); setError(""); }, (e) => setError(errorText(e))); };
  useReload(load, repo, [repo]);
  const ready = prs?.filter((p) => p.ready_to_merge).length ?? 0;
  return (
    <Section title={`Pull requests${prs ? ` · ${prs.length}${ready ? `, ${ready} ready` : ""}` : ""}`} id="p-prs" icon={KindIcon.pr}>
      {error ? <p className="quiet">{error}</p> : !prs ? <p className="quiet">Reading GitHub...</p> : prs.length ? (
        <div className="prcards">{prs.map((p) => <PrStatusCard key={p.number} s={p} />)}</div>
      ) : <p className="quiet">No open pull request Kinetic opened or works on.</p>}
    </Section>
  );
}

/** On a task's page: where the pull request it worked on, or the one it opened, stands. */
export function TaskPrStatus({ task }: { task: { repo: string; kind: string; number: number; pull_url: string | null } }) {
  const refs = [...task.kind === "pr" ? [{ repo: task.repo, number: task.number }] : [], ...[pullOf(task.pull_url)].filter((x): x is { repo: string; number: number } => !!x)]
    .filter((x, i, a) => a.findIndex((y) => y.number === x.number) === i);
  const [out, setOut] = useState<PrStatus[]>([]);
  const load = () => { Promise.all(refs.map((r) => callWhenLive<PrStatus>("pr.status", r).catch(() => null))).then((l) => setOut(l.filter((x): x is PrStatus => !!x))); };
  useReload(load, task.repo, [task.repo, task.number, task.pull_url]);
  if (!out.length) return null;
  return (
    <Section title="Pull request status" id="t-prs" icon={KindIcon.pr}>
      {out.map((s) => <PrStatusCard key={s.number} s={s} compact />)}
    </Section>
  );
}

const dur = (ms: number | null) => {
  if (ms === null) return "-";
  const m = ms / 60000;
  return m < 60 ? `${Math.max(1, Math.round(m))} min` : m < 48 * 60 ? `${(m / 60).toFixed(1)} h` : `${(m / 1440).toFixed(1)} d`;
};
const STAGES: [keyof Metrics["lead_times"], string][] = [
  ["issue_to_assigned", "Issue to first agent"], ["assigned_to_pr", "Agent to pull request"], ["pr_to_reviewed", "Pull request to reviewed"],
  ["reviewed_to_merged", "Reviewed to merged"], ["issue_to_merged", "Issue to merged"],
];
const Stage = ({ label, s }: { label: string; s: Spread }) => (
  <div><dt>{label}</dt><dd>{dur(s.median_ms)}<span className="sub">{s.count ? `p90 ${dur(s.p90_ms)}, ${s.count}` : "none yet"}</span></dd></div>
);

/** Metrics for one project (its maintainers and the operators) or the whole hub (the operators). Nothing when not allowed. */
export function MetricsPanel({ repo }: { repo?: string }) {
  const s = useHub();
  const [m, setM] = useState<Metrics | null>(null);
  const [days, setDays] = useState(7);
  const allowed = s.viewer.operator || (!!repo && s.viewer.maintains.some((x) => x.toLowerCase() === repo.toLowerCase()));
  useEffect(() => {
    if (!allowed) return;
    callWhenLive<Metrics>("metrics", { ...repo ? { repo } : {}, since: Date.now() - days * 86400_000 }).then(setM, () => setM(null));
  }, [repo, days, allowed]);
  if (!allowed || !m) return null;
  const w = m.activity.wasted, o = m.outcomes, pct = (x: number | null) => x === null ? "-" : `${Math.round(x * 100)}%`;
  return (
    <Section title={`Metrics · last ${days} days`} id={repo ? "p-metrics" : "h-metrics"} icon={L.Gauge}
      action={<select className="small" aria-label="Window" value={days} onChange={(e) => setDays(Number(e.target.value))}>{[1, 7, 30, 90].map((d) => <option key={d} value={d}>{d} day{d === 1 ? "" : "s"}</option>)}</select>}>
      <dl className="stats metrics">
        <div><dt>Fixes merged</dt><dd>{m.merged_to_default.count}<span className="sub">into the default branch, {m.issues_closed_by_merge} issue{m.issues_closed_by_merge === 1 ? "" : "s"} closed</span></dd></div>
        <div><dt>Merged into other branches</dt><dd>{m.merged_intermediate.count}<span className="sub">steps of stacks, not counted as fixes</span></dd></div>
        <div><dt>Cost per merged</dt><dd>{m.cost_usd.per_merged === null ? "-" : cost(m.cost_usd.per_merged)}<span className="sub">{m.tokens.per_merged === null ? "" : `${tokens(m.tokens.per_merged)} tokens`}</span></dd></div>
        <div><dt>Drafts merged</dt><dd>{o.drafts_merged}<span className="sub">{pct(o.merged_as_published.share)} as published, {o.drafts_closed_unmerged} closed unmerged</span></dd></div>
        <div><dt>Per merged fix</dt><dd>{o.per_merged_fix.tasks ?? "-"}<span className="sub">{o.per_merged_fix.tasks === null ? "tasks" : `tasks, ${o.per_merged_fix.rounds} rounds, ${tokens(o.per_merged_fix.tokens ?? 0)} tokens`}</span></dd></div>
        <div><dt>Discarded</dt><dd>{pct(o.discarded.share)}<span className="sub">{o.discarded.superseded} superseded, {o.discarded.stale} stale, {o.discarded.kept_off_draft} kept off a draft, {o.discarded.closed_unmerged} closed unmerged; {o.discarded.duplicate_refusals} duplicates refused</span></dd></div>
        {o.retro && o.retro.tasks > 0 && <div><dt>Retrospectives</dt><dd>{o.retro.tasks}<span className="sub">{cost(o.retro.cost_usd)}, {tokens(o.retro.tokens)} tokens, apart from the work</span></dd></div>}
      </dl>
      <p className="muted small">Activity: what ran, not a measure of the work</p>
      <dl className="stats metrics">
        <div><dt>Queue wait</dt><dd>{dur(m.activity.queue_wait.median_ms)}<span className="sub">p90 {dur(m.activity.queue_wait.p90_ms)}</span></dd></div>
        <div><dt>Rework</dt><dd>{m.activity.rework.revise_tasks}<span className="sub">{m.activity.rework.per_merged === null ? "revisions" : `${m.activity.rework.per_merged} per merged`}</span></dd></div>
        <div><dt>Thrown away</dt><dd>{w.stale + w.superseded + w.cancelled + w.abandoned}<span className="sub">{w.stale} stale, {w.superseded} superseded, {w.cancelled} cancelled, {w.abandoned} abandoned</span></dd></div>
        <div><dt>Spent</dt><dd>{cost(m.cost_usd.total)}<span className="sub">{tokens(m.tokens.total)} tokens, {m.activity.tasks.done}/{m.activity.tasks.opened} tasks done</span></dd></div>
      </dl>
      <dl className="stats metrics">{STAGES.map(([k, label]) => <Stage key={k} label={label} s={m.lead_times[k]} />)}</dl>
      {m.merged_to_default.prs.length + m.merged_intermediate.prs.length > 0 && (
        <ul className="plain-list small">
          {[...m.merged_to_default.prs.slice(0, 8), ...m.merged_intermediate.prs.slice(0, 4)].map((p) => (
            <li key={p.url}><a href={p.url} rel="noopener noreferrer">{repo ? "" : `${p.repo}`}#{p.number}</a> <span className="muted">from #{p.item}, merged {p.base ? <>into <span className="mono">{p.base}</span> </> : ""}{ago(p.merged_at)}{p.lead_ms !== null ? `, ${dur(p.lead_ms)} end to end` : ""}</span> <Link to={taskPath(Number(p.task))} className="muted">task {p.task}</Link></li>
          ))}
        </ul>
      )}
      {!repo && m.projects && m.projects.length > 1 && (
        <ul className="plain-list small">
          {m.projects.map((p) => <li key={p.repo}><span className="mono">{p.repo}</span> <span className="muted">{p.merged_to_default.count} merged{p.merged_intermediate.count ? ` (+${p.merged_intermediate.count} into other branches)` : ""} · {p.issues_closed_by_merge} closed · issue to merged {dur(p.lead_times.issue_to_merged.median_ms)} · {cost(p.cost_usd.total)}</span></li>)}
        </ul>
      )}
    </Section>
  );
}
