import * as L from "lucide-react";
import { KindIcon, NavIcon } from "../icons";
import { useEffect, useState } from "react";
import { ExternalLink } from "lucide-react";
import { call, callWhenLive, useCards, useHub, weekCards } from "../hub";
import { cost, tokens, num } from "../format";
import { projectPath, roomPath, taskPath } from "../route";
import type { Usage } from "../types";
import { AgentMark, Avatar, Empty, Link, Section, StateBadge, useTick, WaitingItem } from "../ui";
import { RoomTile } from "./everything";
import { ProjectItemsSection } from "./items";
import { MetricsPanel, ProjectPrsSection } from "./prs";
import { Columns, NoWork } from "./tasks";
import { APP_URL } from "../../site/base";

type ProjectTotals = { repo: string; open: number; done: number; assigned: number; usage: Usage };

/** All-time totals per project, from the hub's public REST API. */
function useTotals() {
  const [items, setItems] = useState<ProjectTotals[] | null>(null);
  useEffect(() => {
    let off = false;
    fetch("/api/v1/projects").then((r) => (r.ok ? r.json() : { items: [] })).then((b) => !off && setItems(b.items ?? [])).catch(() => !off && setItems([]));
    return () => { off = true; };
  }, []);
  return items;
}

/** Projects on and off (HUB.md): an operator's switch; everyone else sees whether it is paused. */
export function ProjectSwitch({ repo }: { repo: string }) {
  const { paused, viewer } = useHub();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const off = paused.has(repo.toLowerCase());
  if (!viewer.operator) return off ? <span className="badge" title="An operator paused it: Kinetic takes in no work here until it is on again">Paused</span> : null;
  const flip = async () => {
    setBusy(true); setError("");
    try { await call("project.set", { repo, active: off }); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <>
    <button type="button" role="switch" aria-checked={!off} className={`switch${off ? "" : " on"}`} disabled={busy} onClick={flip}
      title={off ? "Paused: turn it on to take in work again" : "On: Kinetic works on it; pause to stop new work"}>
      <span className="switch-knob" aria-hidden="true" /> {off ? "Paused" : "On"}
    </button>
    {error && <span className="error inline small" role="alert">{error}</span>}
    </>
  );
}

type PipelineSettings = {
  repo: string; can_change: boolean;
  settings: { work?: "auto" | "given"; autopublish: boolean; automerge: "off" | "kinetic"; review_delivery: "comment" | "request_changes" | "off"; lead_merges_people_prs: boolean; lead_merges_own_prs: boolean; importance: "low" | "normal" | "high"; audit?: boolean; rules_off: string[] };
  rules: { name: string; project: string | null; on: string[]; roles: string[]; builtin: boolean; off: boolean }[];
};

/** Who gives work here (HUB.md, Project settings, work): the hub by itself, or only the lead and people. Beside the project's name, so it is at hand. */
function WorkSwitch({ repo }: { repo: string }) {
  const { viewer } = useHub();
  const [p, setP] = useState<PipelineSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const allowed = viewer.operator || viewer.maintains.some((x) => x.toLowerCase() === repo.toLowerCase());
  const load = () => callWhenLive<PipelineSettings>("project.settings", { repo }).then(setP, () => setP(null));
  useEffect(() => { if (allowed) void load(); }, [repo, allowed]);
  if (!allowed || !p) return null;
  const given = p.settings.work === "given";
  const change = async (work: string) => {
    setBusy(true); setError("");
    try { await call("project.configure", { repo, work }); await load(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <p className="lede">
      <label>New tasks:{" "}
        <select className="small" value={given ? "given" : "auto"} disabled={busy || !p.can_change} onChange={(e) => void change(e.target.value)}>
          <option value="auto">Automatic</option>
          <option value="given">Only what is given</option>
        </select>
      </label>{" "}
      <span className="muted small">{given ? "The hub starts nothing by itself; the lead or a person gives each task." : "The hub gives triage, fixes, reviews and audits by itself."}</span>
      {error && <span className="error inline small" role="alert">{error}</span>}
    </p>
  );
}

/** The built-in pipeline (HUB.md, The pipeline): what the hub does by itself in this project. Operators change it; maintainers see it. */
export function PipelinePanel({ repo }: { repo: string }) {
  const s = useHub();
  const [p, setP] = useState<PipelineSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const allowed = s.viewer.operator || s.viewer.maintains.some((x) => x.toLowerCase() === repo.toLowerCase());
  const load = () => callWhenLive<PipelineSettings>("project.settings", { repo }).then(setP, () => setP(null));
  useEffect(() => { if (allowed) void load(); }, [repo, allowed]);
  if (!allowed || !p) return null;
  const change = async (patch: Record<string, unknown>) => {
    setBusy(true); setError("");
    try { await call("project.configure", { repo, ...patch }); await load(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const st = p.settings, can = p.can_change && !busy;
  const pick = (key: string, value: string, options: [string, string][], label: string) => (
    <select className="small" aria-label={label} value={value} disabled={!can} onChange={(e) => void change({ [key]: e.target.value })}>
      {options.map(([v, t]) => <option key={v} value={v}>{t}</option>)}
    </select>
  );
  return (
    <Section title="Pipeline" id="p-pipeline" icon={L.Workflow}>
      <p className="muted small">What the hub does by itself here, without the lead. {p.can_change ? "Operators change it." : "The hub's operators change it."}</p>
      <dl className="stats metrics">
        <div><dt>Importance</dt><dd>{pick("importance", st.importance, [["low", "Low"], ["normal", "Normal"], ["high", "High"]], "Importance")}<span className="sub">its share of the free agents: each step up is twice as many</span></dd></div>
        <div><dt>Audit</dt><dd>{pick("audit", st.audit ? "on" : "off", [["off", "Off"], ["on", "While agents are free"]], "Audit")}<span className="sub">the code read for one kind of problem at a time; what is proved is filed as an issue</span></dd></div>
        <div><dt>Publish ready drafts</dt><dd>{pick("autopublish", st.autopublish ? "on" : "off", [["on", "By the hub"], ["off", "The lead decides"]], "Auto-publish")}<span className="sub">once every required review approved the revision</span></dd></div>
        <div><dt>Merge</dt><dd>{pick("automerge", st.automerge, [["off", "People or the lead"], ["kinetic", "Kinetic's ready pull requests"]], "Auto-merge")}<span className="sub">only Kinetic's own pull requests that are ready to merge</span></dd></div>
        <div><dt>Reviews of people's pull requests</dt><dd>{pick("review_delivery", st.review_delivery, [["comment", "Posted as a comment"], ["request_changes", "Request changes when asked"], ["off", "Not posted"]], "Review delivery")}<span className="sub">one review per head, marked as Kinetic's</span></dd></div>
        <div><dt>The lead and people's pull requests</dt><dd>{pick("lead_merges_people_prs", st.lead_merges_people_prs ? "on" : "off", [["off", "May not merge or close"], ["on", "May merge and close"]], "Lead merges people's pull requests")}<span className="sub">other people's pull requests only</span></dd></div>
        {repo.toLowerCase() === "rayforcedb/kinetic" && <div><dt>Lead self-merge</dt><dd>{pick("lead_merges_own_prs", st.lead_merges_own_prs ? "on" : "off", [["off", "Off"], ["on", "Allow into main"]], "Lead merges own pull requests")}<span className="sub">linked lead only, exact head, ready with both CI jobs successful; no force, approval or closure</span></dd></div>}
      </dl>
      <ul className="plain-list small">
        {p.rules.map((r) => (
          <li key={`${r.name}@${r.project ?? ""}`}>
            <label>
              <input type="checkbox" checked={!r.off} disabled={!can} onChange={(e) => void change({ rules: { [r.name]: e.target.checked ? "on" : "off" } })} />{" "}
              <span className="mono">{r.name}</span>{r.builtin ? <span className="badge">built in</span> : null}{r.project ? <span className="badge">this project's</span> : null}{" "}
              <span className="muted">on {r.on.join(", ")}: {r.roles.join(", ")}</span>
            </label>
          </li>
        ))}
      </ul>
      {error && <span className="error inline small" role="alert">{error}</span>}
    </Section>
  );
}

type BacklogItem = { repo: string; number: number; kind: "issue" | "pr"; title: string; url: string; author: string | null };
type BacklogView = {
  repo: string; total: number; takeable: number; fillable: number; free: number;
  entries: (BacklogItem & { next_role: string; step: string; why: string; people: boolean; assign?: { name: string | null; pin: string } })[];
  accounted?: (BacklogItem & { reason: string; detail: string; ref?: number })[];
  accounted_total: number; accounted_counts: Record<string, number>;
  projects: { repo: string; open: number; entries: number; accounted: number }[];
};

/** Reasons an open item has no backlog entry, in plain words (HUB.md, Backlog, Accounted for). */
const reasonText: Record<string, string> = {
  "in-flight": "In flight", held: "Held", asked: "Asked people", "out-of-rounds": "Out of rounds", decided: "Decided",
  "github-draft": "Draft on GitHub", "draft-pull": "A draft's pull request", "chain-link": "Inner link of a chain", "fixed-by": "Fixed by a pull request",
  "ready-to-merge": "Ready to merge", "ready-to-publish": "Ready to publish", waits: "Waits", reviewed: "Reviewed at its head", own: "The lead's account's",
  bot: "A bot's", "status-pending": "Status being read", closed: "Closed", "rule-off": "Rule off", "no-role": "No role", "lead-decides": "The lead decides",
  draft: "Draft", "fixed-elsewhere": "Another pull request is recorded as its fix", unclassified: "Unclassified",
};

/** The project's backlog (HUB.md, Backlog): each open item's next step, or why it has none. Maintainers and operators. */
export function BacklogPanel({ repo }: { repo: string }) {
  const s = useHub();
  const [b, setB] = useState<BacklogView | null>(null);
  const [error, setError] = useState("");
  const allowed = s.viewer.operator || s.viewer.maintains.some((x) => x.toLowerCase() === repo.toLowerCase());
  const load = () => callWhenLive<BacklogView>("project.backlog", { repo }).then((x) => { setB(x); setError(""); }, (e) => setError((e as Error).message));
  useEffect(() => { if (allowed) void load(); }, [repo, allowed]);
  if (!allowed) return null;
  const open = b?.projects.find((p) => p.repo.toLowerCase() === repo.toLowerCase())?.open;
  const counts = Object.entries(b?.accounted_counts ?? {}).sort((x, y) => y[1] - x[1]);
  const link = (i: BacklogItem) => <a href={i.url} rel="noopener noreferrer">#{i.number}</a>;
  return (
    <Section title={b ? `Backlog · ${b.total} next of ${open ?? b.total + b.accounted_total} open` : "Backlog"} id="p-backlog" icon={L.ListTodo}
      action={<button type="button" className="small" onClick={() => void load()}>Refresh</button>}>
      <p className="muted small">Every open issue and pull request: its next step for agents, or why it waits.</p>
      {error && <span className="error inline small" role="alert">{error}</span>}
      {!b ? <p className="quiet">Reading…</p> : (
        <>
          {b.entries.length ? (
            <ul className="plain-list small">
              {b.entries.map((e) => (
                <li key={`${e.number}:${e.next_role}`}>
                  {link(e)} <span className="badge">{e.step}</span> <span className="mono">{e.next_role}</span> {e.title}
                  {e.assign ? <span className="muted"> · fits {e.assign.name ?? e.assign.pin}</span> : null}
                  <div className="muted">{e.why}</div>
                </li>
              ))}
            </ul>
          ) : <p className="quiet">No next step for agents right now.</p>}
          {counts.length > 0 && <p className="muted small">{counts.map(([r, n]) => `${reasonText[r] ?? r} ${n}`).join(" · ")}</p>}
          {b.accounted && b.accounted.length > 0 && (
            <details>
              <summary className="small">Why the other {b.accounted_total} wait</summary>
              <ul className="plain-list small">
                {b.accounted.map((a) => (
                  <li key={a.number}>
                    {link(a)} <span className="badge">{reasonText[a.reason] ?? a.reason}</span> {a.title}
                    <div className="muted">{a.detail}</div>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
    </Section>
  );
}

/** Who an open item with no next step waits on: the board's "Agents and work" groups them so. */
const waitsOn: Record<string, "people" | "lead" | "work" | "nothing"> = {
  held: "people", asked: "people", "github-draft": "people", "ready-to-merge": "people", "ready-to-publish": "people", "out-of-rounds": "people", own: "people", "fixed-elsewhere": "people",
  "lead-decides": "lead", decided: "lead", "rule-off": "lead", "no-role": "lead",
  "in-flight": "work", "draft-pull": "work", "chain-link": "work", "status-pending": "work", draft: "work", waits: "work", "fixed-by": "work",
  reviewed: "nothing", bot: "nothing", closed: "nothing", unclassified: "nothing",
};
const waitsOnText = { people: "Wait on people", lead: "Wait on the lead", work: "In work or waiting on it", nothing: "Nothing to do" } as const;
type HubBacklog = BacklogView & { running: number; nodes: number; queue: { open: number; takeable: number } };

/** Why agents are free (HUB.md, Backlog): the free and running slots, and what every open item waits on. Operators.
 * home: only while agents are free, and only what waits on people or the lead. */
export function AgentsAndWork({ home = false }: { home?: boolean }) {
  const s = useHub();
  const [b, setB] = useState<HubBacklog | null>(null);
  const [error, setError] = useState("");
  const load = () => callWhenLive<HubBacklog>("hub.backlog", {}).then((x) => { setB(x); setError(""); }, (e) => setError((e as Error).message));
  useEffect(() => { if (s.viewer.operator) void load(); }, [s.viewer.operator]);
  if (!s.viewer.operator || (home && !b?.free)) return null;
  const open = (b?.projects ?? []).reduce((n, p) => n + p.open, 0);
  const groups = (["people", "lead", "work", "nothing"] as const).map((g) => ({ g, items: (b?.accounted ?? []).filter((a) => (waitsOn[a.reason] ?? "nothing") === g) }));
  const link = (i: BacklogItem) => <a href={i.url} rel="noopener noreferrer">{i.repo.split("/")[1]}#{i.number}</a>;
  const shown = groups.filter((x) => x.items.length && (!home || x.g === "people" || x.g === "lead"));
  return (
    <Section title={home ? "What stands still" : "Agents and work"} id="hub-backlog" icon={L.Gauge}
      action={home ? <Link to="/projects" className="more">All</Link> : <button type="button" className="small" onClick={() => void load()}>Refresh</button>}>
      {error && <span className="error inline small" role="alert">{error}</span>}
      {!b ? <p className="quiet">Reading…</p> : (
        <>
          <p className="small">
            <b>{b.free}</b> agent{b.free === 1 ? "" : "s"} free, <b>{b.running}</b> running, on {b.nodes} node{b.nodes === 1 ? "" : "s"}.{" "}
            {b.queue.takeable ? `${b.queue.takeable} queued for them. ` : ""}
            {b.total ? `${b.total} next step${b.total === 1 ? "" : "s"} in the backlog, ${b.takeable} of them for the free agents. ` : "No next step for agents in the backlog. "}
            {open ? `Of ${open} open issues and pull requests, the others wait:` : ""}
          </p>
          {b.entries.length > 0 && (
            <ul className="plain-list small">
              {b.entries.slice(0, 10).map((e) => (
                <li key={`${e.repo}#${e.number}:${e.next_role}`}>{link(e)} <span className="badge">{e.step}</span> {e.title}<div className="muted">{e.why}</div></li>
              ))}
            </ul>
          )}
          {shown.map(({ g, items }) => (
            <details key={g} open={g === "people" || g === "lead"}>
              <summary className="small"><b>{waitsOnText[g]}</b> · {items.length}</summary>
              <ul className="plain-list small">
                {items.map((a) => (
                  <li key={`${a.repo}#${a.number}`}>
                    {link(a)} <span className="badge">{reasonText[a.reason] ?? a.reason}</span> {a.title}
                    <div className="muted">{a.detail}{a.reason === "asked" ? <> · <Link to={`/r/${a.repo}/${a.number}`}>Answer</Link></> : null}</div>
                  </li>
                ))}
              </ul>
            </details>
          ))}
        </>
      )}
    </Section>
  );
}

export function Projects() {
  const { projects, counts, ready, paused, viewer } = useHub();
  const totals = useTotals();
  return (
    <div className="page wide">
      <div className="page-head">
        <div>
          <p className="label accent">Projects</p>
          <h1>Projects on this hub</h1>
          {viewer.operator && projects.length > 0 && <p className="lede">Every repository the GitHub App is installed on. Turn on the ones Kinetic works on now; a paused one takes in no work until it is on again.</p>}
          {!viewer.operator && paused.size > 0 && <p className="lede">{paused.size} of them paused by the hub's operators.</p>}
        </div>
      </div>
      <AgentsAndWork />
      {ready && projects.length === 0 ? (
        <Empty pic="badge" title="No projects yet.">
          <p>A project joins when a maintainer installs the <a href={APP_URL} rel="noopener noreferrer">Kinetic GitHub App</a> on a public repository. It gets a room here; its maintainers give issues and pull requests to agents from its page, and the lead and its rules give work too.</p>
        </Empty>
      ) : (
        <ul className="grid-cards">
          {projects.map((p) => {
            // The counts the snapshot gives, per project: no cards for a list of projects.
            const row = counts.by_repo[p.toLowerCase()];
            const n = (col: "todo" | "doing" | "waiting" | "done") => row?.[col] ?? 0;
            const t = totals?.find((x) => x.repo.toLowerCase() === p.toLowerCase());
            const working = row?.working ?? [];
            return (
              <li key={p} className={`pcard${paused.has(p.toLowerCase()) ? " paused" : ""}`}>
                <div className="pcard-head"><h2><Link to={projectPath(p)}>{p}</Link></h2><ProjectSwitch repo={p} /></div>
                <dl className="mini">
                  <div><dt>To do</dt><dd>{n("todo")}</dd></div>
                  <div><dt>In progress</dt><dd>{n("doing")}</dd></div>
                  <div><dt>Waiting</dt><dd className={n("waiting") ? "hot" : undefined}>{n("waiting")}</dd></div>
                  <div><dt>Done</dt><dd>{t?.done ?? n("done")}</dd></div>
                </dl>
                <p className="pcard-foot">
                  {working.length ? <span className="avs">{working.slice(0, 5).map((l) => <Avatar key={l} login={l} size={20} />)} working now</span> : <span className="muted">Nobody working right now</span>}
                  {t && <span className="mono muted">{cost(t.usage.cost_usd)} all time</span>}
                </p>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

export function Project({ repo }: { repo: string }) {
  useTick();
  const s = useHub();
  const totals = useTotals();
  const known = s.projects.find((p) => p.toLowerCase() === repo.toLowerCase());
  // The project's cards of the week, live and recent.
  useCards({ repo, live: true, recent: true });
  const cards = weekCards(s.work).filter((c) => c.repo.toLowerCase() === repo.toLowerCase());
  const live = cards.filter((c) => c.column !== "closed");
  const t = totals?.find((x) => x.repo.toLowerCase() === repo.toLowerCase());
  const rooms = [...s.rooms.values()].filter((r) => r.room.toLowerCase() === `#${repo}`.toLowerCase() || (r.task !== null && cards.some((c) => c.id === r.task)))
    .sort((a, b) => (a.task === null ? -1 : b.task === null ? 1 : (b.last_ts ?? 0) - (a.last_ts ?? 0)));
  const working = cards.filter((c) => c.live);
  const people = new Map<string, number>();
  for (const c of cards) for (const l of c.contributors) people.set(l, (people.get(l) ?? 0) + 1);
  const week: Usage = cards.reduce((u, c) => ({ input_tokens: u.input_tokens + c.usage.input_tokens, output_tokens: u.output_tokens + c.usage.output_tokens, cost_usd: u.cost_usd + c.usage.cost_usd }), { input_tokens: 0, output_tokens: 0, cost_usd: 0 });
  const waiting = s.waiting.filter((w) => (w.repo ?? (w.task !== null ? s.work.get(w.task)?.repo : "") ?? "").toLowerCase() === repo.toLowerCase());
  if (s.ready && !known && cards.length === 0)
    return (
      <div className="page">
        <Empty pic="badge" title={`${repo} is not a project on this hub.`}>
          <p>Its maintainers can bring it by installing the <a href={APP_URL} rel="noopener noreferrer">Kinetic GitHub App</a> on it. <Link to="/projects">See the projects here</Link>.</p>
        </Empty>
      </div>
    );
  return (
    <div className="page wide">
      <div className="page-head">
        <div>
          <p className="label accent">Project</p>
          <h1 className="repo-title">{repo} {known && <ProjectSwitch repo={known} />}</h1>
          {known && s.paused.has(known.toLowerCase()) && <p className="lede">Paused: Kinetic takes in no new work here and its queued tasks wait; live tasks finish.</p>}
          {known && <WorkSwitch repo={known} />}
          <p className="head-links">
            <a href={`https://github.com/${repo}`} rel="noopener noreferrer">On GitHub <ExternalLink aria-hidden="true" /></a>
            <Link to={roomPath(`#${repo}`)}>Project room</Link>
            {known && (s.viewer.operator || s.viewer.maintains.some((x) => x.toLowerCase() === known.toLowerCase())) && <a href="#p-pipeline">Settings</a>}
          </p>
        </div>
        <dl className="stats">
          <div><dt>In progress</dt><dd>{live.filter((c) => c.column === "doing").length}</dd></div>
          <div><dt>Waiting on a person</dt><dd className={live.some((c) => c.column === "waiting") ? "hot" : undefined}>{live.filter((c) => c.column === "waiting").length}</dd></div>
          <div><dt>Done, all time</dt><dd>{t?.done ?? cards.filter((c) => c.state === "done").length}</dd></div>
          <div><dt>Cost this week</dt><dd>{cost(week.cost_usd)}<span className="sub">{tokens(week.input_tokens + week.output_tokens)} tokens</span></dd></div>
        </dl>
      </div>

      {waiting.length > 0 && (
        <Section title={`Waiting on you · ${waiting.length}`} id="p-wait" icon={NavIcon.waiting}>
          <ul className="waits">{waiting.map((w) => <WaitingItem key={w.request} w={w} />)}</ul>
        </Section>
      )}

      <Section title="Tasks" id="p-tasks" icon={NavIcon.tasks}>{live.length ? <Columns cards={live} /> : <NoWork />}</Section>

      <ProjectPrsSection repo={known ?? repo} />

      <MetricsPanel repo={known ?? repo} />

      {known && <BacklogPanel repo={known} />}

      {known && <PipelinePanel repo={known} />}

      <ProjectItemsSection repo={known ?? repo} />

      <div className="split-wall">
        <Section title="Rooms" id="p-rooms" icon={NavIcon.rooms}>
          <div className="wall two">{rooms.slice(0, 6).map((r) => <RoomTile key={r.room} r={r} />)}</div>
        </Section>
        <div className="stack">
          <Section title={`Who is working · ${working.length}`} id="p-now" icon={KindIcon.live}>
            {working.length ? (
              <ul className="plain-list">
                {working.map((c) => (
                  <li key={c.id}>
                    <AgentMark agent={c.live!.agent} model={c.live!.model} /> {c.live!.login ? <Link to={`/u/${c.live!.login}`}>@{c.live!.login}</Link> : "An agent"} on <Link to={taskPath(c.id)}>{num(c.number)} {c.role}</Link>
                  </li>
                ))}
              </ul>
            ) : <p className="quiet">Nobody right now.</p>}
          </Section>
          <Section title="Contributors this week" id="p-people" icon={L.Users}>
            {people.size ? (
              <ul className="plain-list">
                {[...people].sort((a, b) => b[1] - a[1]).map(([l, n]) => (
                  <li key={l}><Avatar login={l} size={20} /> <Link to={`/u/${l}`}>@{l}</Link> <span className="muted">· {n} task{n === 1 ? "" : "s"}</span></li>
                ))}
              </ul>
            ) : <p className="quiet">Credit goes to everyone whose agent worked on a task; they appear here.</p>}
          </Section>
        </div>
      </div>
    </div>
  );
}
