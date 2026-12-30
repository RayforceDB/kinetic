import * as L from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { callWhenLive, call, signInUrl, useHub } from "../hub";
import { ago, cost, num } from "../format";
import { projectPath, taskPath } from "../route";
import type { Finding, Recommendation } from "../types";
import { Empty, Link, Section } from "../ui";

// Findings and recommendations (HUB.md, Findings; Retrospective): what agents noticed outside their task,
// and what retrospectives of ended drafts recommend. Nothing here becomes work by itself: a person files a
// finding as an issue or dismisses it, and marks a recommendation adopted or dismissed.

const SEVERITY: Record<Finding["severity"], string> = { high: "no", medium: "st-waiting", low: "" };

function useList<T>(method: string, params: Record<string, unknown>, key: string, enabled: boolean) {
  const [data, setData] = useState<{ items: T[]; extra?: Record<string, unknown> } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let off = false;
    callWhenLive<Record<string, unknown>>(method, params).then((r) => {
      if (off) return;
      const { findings, recommendations, ...extra } = r as { findings?: T[]; recommendations?: T[] };
      setData({ items: (findings ?? recommendations ?? []) as T[], extra });
      setError(null);
    }, (e) => !off && setError((e as Error).message));
    return () => { off = true; };
  }, [key, n, enabled]);
  return { data, error, reload: () => setN((x) => x + 1) };
}

async function act(method: string, params: Record<string, unknown>, done: () => void, fail: (m: string) => void) {
  try { await call(method, params); done(); } catch (e) { fail((e as Error).message); }
}

// A button that opens a short text field in place: what the action needs (a reason, a number), then Done.
// No browser dialogs. required: Done waits for text; otherwise an empty answer is fine.
function Ask({ label, icon, placeholder, required, busy, numeric, onDone }: {
  label: string; icon: ReactNode; placeholder: string; required?: boolean; busy: boolean; numeric?: boolean;
  onDone: (text: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  if (!open) return <button type="button" className="btn small" disabled={busy} onClick={() => setOpen(true)}>{icon} {label}</button>;
  const ok = !required || text.trim().length > 0;
  const done = () => { if (!ok) return; onDone(text.trim()); setOpen(false); setText(""); };
  return (
    <span className="inline-ask">
      <input className="small" autoFocus aria-label={label} placeholder={placeholder} value={text} inputMode={numeric ? "numeric" : undefined}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter") done(); if (e.key === "Escape") { setOpen(false); setText(""); } }} />
      <button type="button" className="btn small" disabled={busy || !ok} onClick={done}>{label}</button>
      <button type="button" className="btn small quiet" onClick={() => { setOpen(false); setText(""); }}>Cancel</button>
    </span>
  );
}

function Filter<T extends string>({ value, options, onChange, label }: { value: T; options: readonly T[]; onChange: (v: T) => void; label: string }) {
  return <select className="small" aria-label={label} value={value} onChange={(e) => onChange(e.target.value as T)}>{options.map((o) => <option key={o} value={o}>{o}</option>)}</select>;
}

function FindingItem({ f, reload }: { f: Finding; reload: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = (method: string, params: Record<string, unknown>) => { setBusy(true); setError(""); void act(method, { id: f.id, ...params }, reload, setError).finally(() => setBusy(false)); };
  return (
    <li className="finding">
      <p>
        <span className={`badge ${SEVERITY[f.severity]}`}>{f.severity}</span>{" "}
        <strong>{f.title}</strong>{" "}
        <span className="muted small">#{f.id}</span>
      </p>
      <p className="muted small">
        <Link to={projectPath(f.repo)}>{f.repo}</Link>
        {f.path && <> · <span className="mono">{f.path}{f.line ? `:${f.line}` : ""}</span></>}
        {` · reported ${f.reports} time${f.reports === 1 ? "" : "s"}, last ${ago(f.updated_at)}`}
        {f.reported_by.length > 0 && <> · from {f.reported_by.slice(0, 4).map((r, i) => <span key={r.task}>{i ? ", " : ""}<Link to={taskPath(r.task)}>{num(r.number)} {r.role}</Link></span>)}</>}
      </p>
      {f.evidence && <pre className="evidence">{f.evidence}</pre>}
      {f.state === "filed" && f.issue_url && <p className="small">Filed as <a href={f.issue_url} rel="noopener noreferrer">{f.issue_url.replace(/^https:\/\/github.com\//, "")}</a>{f.why ? <span className="muted"> · {f.why}</span> : null}</p>}
      {f.state === "dismissed" && <p className="small muted">Dismissed{f.decided_by?.login ? ` by @${f.decided_by.login}` : f.decided_by?.token ? ` by ${f.decided_by.token}` : ""}: {f.why}</p>}
      {f.state === "merged" && <p className="small muted">Merged into #{f.merged_into}</p>}
      <p className="actions">
        {f.state === "open" && <>
          <Ask label="File issue" icon={<L.FilePlus2 aria-hidden="true" />} busy={busy} placeholder="Why (optional): it opens an unlabelled issue, no work starts" onDone={(why) => run("finding.file", why ? { why } : {})} />
          <Ask label="Dismiss" icon={<L.X aria-hidden="true" />} busy={busy} required placeholder="Why dismiss it?" onDone={(why) => run("finding.dismiss", { why })} />
          <Ask label="Merge" icon={<L.Merge aria-hidden="true" />} busy={busy} required numeric placeholder="Into finding number…" onDone={(n) => { const into = Number(n.replace(/^#/, "")); if (Number.isSafeInteger(into) && into > 0) run("finding.merge", { into }); else setError("A finding's number, such as 12."); }} />
        </>}
        {f.state === "dismissed" && <button type="button" className="btn small" disabled={busy} onClick={() => run("finding.reopen", {})}><L.RotateCcw aria-hidden="true" /> Reopen</button>}
      </p>
      {error && <p className="error small">{error}</p>}
    </li>
  );
}

export function FindingsView() {
  const s = useHub();
  const [state, setState] = useState<"open" | "filed" | "dismissed" | "merged" | "all">("open");
  const [repo, setRepo] = useState("");
  const may = !!s.session.user && (s.viewer.operator || s.viewer.maintains.length > 0);
  const { data, error, reload } = useList<Finding>("findings.list", { state, ...repo ? { repo } : {} }, `${state} ${repo}`, may);
  const repos = s.viewer.operator ? s.projects : s.viewer.maintains;
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <p className="label accent">Findings</p>
          <h1>What agents noticed on the side</h1>
          <p className="lede">Problems agents saw outside their task and reported instead of fixing (<code>FINDING:</code> lines), one per place and title. None is work by itself: file the ones worth an issue, dismiss the rest. The lead may propose filing one; an operator decides in Needs you.</p>
        </div>
      </div>
      {!s.session.user ? (
        <Empty pic="journal" title="Sign in to see findings."><p>{s.session.signIn ? <a href={signInUrl()}>Sign in with GitHub</a> : "This hub has no web sign-in."} Maintainers see their projects' findings; operators see all.</p></Empty>
      ) : !may ? (
        <Empty pic="journal" title="Nothing for you here."><p>Findings are for the maintainers of a project and the hub's operators.</p></Empty>
      ) : (
        <Section title={data ? `Findings · ${data.items.length}` : "Findings"} id="f-list" icon={L.Bug}
          action={<span className="filters">
            {repos.length > 1 && <select className="small" aria-label="Project" value={repo} onChange={(e) => setRepo(e.target.value)}><option value="">every project</option>{repos.map((r) => <option key={r} value={r}>{r}</option>)}</select>}
            <Filter label="State" value={state} options={["open", "filed", "dismissed", "merged", "all"] as const} onChange={setState} />
          </span>}>
          {error ? <p className="quiet">{error}</p> : !data ? <p className="quiet">Loading…</p> : data.items.length ? (
            <ul className="plain-list findings">{data.items.map((f) => <FindingItem key={f.id} f={f} reload={reload} />)}</ul>
          ) : <p className="quiet">{state === "open" ? "No open findings." : `No ${state === "all" ? "" : state + " "}findings.`}</p>}
        </Section>
      )}
    </div>
  );
}

function RecommendationItem({ r, reload }: { r: Recommendation; reload: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const decide = (state: string, note?: string) => { setBusy(true); setError(""); void act("recommendation.decide", { id: r.id, state, ...note ? { note } : {} }, reload, setError).finally(() => setBusy(false)); };
  const spent = r.said_on.reduce((n, x) => n + x.retro_cost.cost_usd, 0);
  return (
    <li className="finding">
      <p>
        <span className="badge" title="Items whose retrospective said it">{r.items} item{r.items === 1 ? "" : "s"}</span>{" "}
        <span className="tag">{r.about}</span>{" "}
        <strong>{r.text}</strong> <span className="muted small">#{r.id}</span>
      </p>
      <p className="muted small">
        <Link to={projectPath(r.repo)}>{r.repo}</Link>
        {r.said_on.length > 0 && <> · on {r.said_on.slice(0, 6).map((x, i) => <span key={x.task}>{i ? ", " : ""}<Link to={taskPath(x.task)}>{num(x.number) || "the project"}</Link></span>)}</>}
        {` · retrospectives cost ${cost(spent)}`}{r.last_at ? `, last ${ago(r.last_at)}` : ""}
      </p>
      {r.note && <p className="small muted">{r.state === "adopted" ? "Adopted" : r.state === "dismissed" ? "Dismissed" : "Note"}: {r.note}</p>}
      {r.state === "merged" && <p className="small muted">Merged into #{r.merged_into}</p>}
      <p className="actions">
        {r.state === "open" && <>
          <Ask label="Adopted" icon={<L.Check aria-hidden="true" />} busy={busy} placeholder="What was done (optional): a role proposal, instructions, docs" onDone={(note) => decide("adopted", note || undefined)} />
          <Ask label="Dismiss" icon={<L.X aria-hidden="true" />} busy={busy} required placeholder="Why dismiss it?" onDone={(note) => decide("dismissed", note)} />
        </>}
        {(r.state === "adopted" || r.state === "dismissed") && <button type="button" className="btn small" disabled={busy} onClick={() => decide("open")}><L.RotateCcw aria-hidden="true" /> Reopen</button>}
      </p>
      {error && <p className="error small">{error}</p>}
    </li>
  );
}

export function RecommendationsView() {
  const s = useHub();
  const [state, setState] = useState<"open" | "adopted" | "dismissed" | "merged" | "all">("open");
  const may = !!s.viewer.operator;
  const { data, error, reload } = useList<Recommendation>("recommendations.list", { state }, state, may);
  const enabled = data?.extra?.enabled !== false;
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <p className="label accent">Recommendations</p>
          <h1>What retrospectives recommend</h1>
          <p className="lede">When a draft ends, a retrospective reads its record and recommends changes to roles, instructions, the lead's decisions or the docs (<code>RECOMMEND:</code> lines). They are ranked by how many items said them: one item is an anecdote, several are a pattern worth a role proposal or instructions.</p>
          {data && !enabled && <p className="lede">Retrospectives are off on this hub: set <code>KINETIC_HUB_RETRO=on</code> to run one for every draft that ends.</p>}
        </div>
      </div>
      {!may ? (
        <Empty pic="journal" title="For the hub's operators."><p>{s.session.user ? "Recommendations are shown to the hub's operators." : <><a href={signInUrl()}>Sign in</a> as an operator to see them.</>}</p></Empty>
      ) : (
        <Section title={data ? `Recommendations · ${data.items.length}` : "Recommendations"} id="r-list" icon={L.Lightbulb}
          action={<Filter label="State" value={state} options={["open", "adopted", "dismissed", "merged", "all"] as const} onChange={setState} />}>
          {error ? <p className="quiet">{error}</p> : !data ? <p className="quiet">Loading…</p> : data.items.length ? (
            <ul className="plain-list findings">{data.items.map((r) => <RecommendationItem key={r.id} r={r} reload={reload} />)}</ul>
          ) : <p className="quiet">None {state === "all" ? "yet" : state}.</p>}
        </Section>
      )}
    </div>
  );
}
