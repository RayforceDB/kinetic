import * as L from "lucide-react";
import { useEffect, useState } from "react";
import { Bot, ExternalLink, MessageSquare, RefreshCw, Search, Undo2 } from "lucide-react";
import { call, callWhenLive, HubError, onEvent, signInUrl, useHub } from "../hub";
import { ago } from "../format";
import { KindIcon } from "../icons";
import { taskPath } from "../route";
import type { Activity, ProjectItem, ProjectItems, RolesList } from "../types";
import { Link, Section, StateBadge, RoleTag } from "../ui";

// A project's open issues and pull requests, read from GitHub by the hub
// (HUB.md, Giving work to agents from the board). Maintainers and operators
// give one to agents: the hub opens the task itself, and GitHub sees nothing
// until the work is ready. Withdraw cancels its live tasks. Labels ask for
// nothing since 1.5.0.

const errorText = (e: unknown) => (e instanceof HubError ? e.message : "Could not reach the hub");
const LIVE = ["open", "assigned", "waiting"];
type Filter = "all" | "issue" | "pr" | "kinetic" | "free";
const given = (i: ProjectItem) => i.tasks.some((t) => LIVE.includes(t.state));

function useItems(repo: string) {
  const [data, setData] = useState<ProjectItems | null>(null);
  const [error, setError] = useState("");
  const { status } = useHub();
  const load = () => callWhenLive<ProjectItems>("project.items", { repo }).then((d) => { setData(d); setError(""); }, (e) => setError(errorText(e)));
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    void load();
    const stop = onEvent((e) => {
      // GitHub said an item changed, or a task of this project moved: read again, once.
      const mine = e.type === "project.items" ? e.subject.toLowerCase() === repo.toLowerCase() : e.type.startsWith("task.") && typeof e.data?.repo === "string" && e.data.repo.toLowerCase() === repo.toLowerCase();
      const ended = ["task.done", "task.cancelled", "task.abandoned", "task.superseded", "task.started"].includes(e.type);
      if (mine || ended) { clearTimeout(timer); timer = setTimeout(load, mine && e.type === "project.items" ? 300 : 1200); }
    });
    return () => { stop(); clearTimeout(timer); };
  }, [repo, status === "live"]);
  return { data, error, load };
}

function useRoleNames() {
  const [roles, setRoles] = useState<RolesList | null>(null);
  useEffect(() => { callWhenLive<RolesList>("roles.list").then(setRoles, () => {}); }, []);
  return roles;
}

/** Give to agents: the default role for the item's kind, or any role; the hub opens the task. */
function Give({ repo, item, roles, onDone }: { repo: string; item: ProjectItem; roles: RolesList | null; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const [role, setRole] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const def = roles?.defaults[item.kind] ?? (item.kind === "pr" ? "review" : "fix");
  const live = item.tasks.filter((t) => LIVE.includes(t.state));
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try { await fn(); setOpen(false); onDone(); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  if (live.length)
    return (
      <div className="give">
        <button type="button" className="btn small" disabled={busy} onClick={() => act(() => call("project.withdraw", { repo, number: item.number }))}
          title={`Cancels ${live.map((t) => `task ${t.id} (${t.role})`).join(", ")}`}>
          <Undo2 aria-hidden="true" /> {busy ? "Withdrawing..." : "Withdraw"}
        </button>
        {error && <p className="error" role="alert">{error}</p>}
      </div>
    );
  if (!open)
    return (
      <div className="give">
        <button type="button" className="btn small give-btn" onClick={() => setOpen(true)}
          title={item.tasks.some((t) => t.state === "done") ? "Agents already did this once; this asks them again" : undefined}>
          <Bot aria-hidden="true" /> {item.tasks.some((t) => t.state === "done") ? "Give again" : "Give to agents"}
        </button>
      </div>
    );
  return (
    <div className="give open">
      <label className="sr-only" htmlFor={`role-${item.number}`}>Role</label>
      <select id={`role-${item.number}`} value={role} onChange={(e) => setRole(e.target.value)} autoFocus>
        <option value="">{def} (default)</option>
        {[...new Set((roles?.roles ?? []).filter((r) => r.name !== def && (!r.project || r.project.toLowerCase() === repo.toLowerCase())).map((r) => r.name))].map((n) => <option key={n} value={n}>{n}</option>)}
      </select>
      <button type="button" className="btn small primary" disabled={busy} onClick={() => act(() => call("project.give", { repo, number: item.number, ...(role ? { role } : {}) }))}>
        {busy ? "Giving..." : "Give"}
      </button>
      <button type="button" className="btn small" onClick={() => setOpen(false)}>Cancel</button>
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}

const list = (xs?: string[]) => (xs ?? []).join(", ");
/** One line of what happened on the project's items, as the lead hears it (item.* and result.* events), and what tokens did (action.* events). */
export function activityText(a: Activity): { icon: L.LucideIcon; text: string } {
  const what = a.kind === "pr" ? "pull request" : "issue";
  switch (a.type) {
    case "action.item_merge": return { icon: L.GitMerge, text: `merged #${a.number}${a.method ? ` (${a.method})` : ""}${a.forced ? ", forced past its checks" : ""}` };
    case "action.item_queue": return { icon: L.GitMerge, text: `put #${a.number} in GitHub's merge queue` };
    case "action.item_close": return { icon: a.kind === "pr" ? L.GitPullRequestClosed : L.CircleX, text: `closed the ${what}` };
    case "action.item_reopen": return { icon: L.RotateCcw, text: `reopened the ${what}` };
    case "action.item_review": return { icon: a.event === "APPROVE" ? L.CircleCheck : a.event === "REQUEST_CHANGES" ? L.CircleAlert : L.Eye, text: a.event === "APPROVE" ? "approved the pull request" : a.event === "REQUEST_CHANGES" ? "requested changes" : "reviewed with a comment" };
    case "action.item_labels": return { icon: L.Tag, text: [a.added?.length ? `added ${list(a.added)}` : "", a.removed?.length ? `removed ${list(a.removed)}` : ""].filter(Boolean).join(", ") || "left the labels as they were" };
    case "action.item_update_branch": return { icon: L.GitBranch, text: "brought the branch up to date with its base" };
    case "action.item_give": return { icon: L.Bot, text: `gave it to agents${a.role ? ` as ${a.role}` : ""}${a.given ? ` (task ${a.given}, on the hub)` : ""}${a.github ? ", with a public comment" : ""}` };
    case "action.autofill": return { icon: L.Bot, text: `done by the hub: gave it to agents as ${a.role ?? "triage"} from the backlog${a.given ? ` (task ${a.given})` : ""}` };
    case "action.item_withdraw": return { icon: Undo2, text: `withdrew it from agents${a.cancelled?.length ? ` (cancelled task ${a.cancelled.join(", ")})` : a.removed?.length ? ` (${list(a.removed)})` : ""}` };
    case "action.labels_cleanup": return { icon: L.Tag, text: "removed Kinetic's old labels" };
    case "action.item_comment": return { icon: L.MessageSquare, text: "commented as Kinetic's coordinator" };
    case "item.opened": return { icon: a.kind === "pr" ? L.GitPullRequest : L.CircleDot, text: `${a.action === "reopened" ? "reopened" : "opened"} the ${what}` };
    case "item.closed": return { icon: a.merged ? L.GitMerge : L.CircleX, text: a.merged ? "merged the pull request" : `closed the ${what}` };
    case "item.commented": return { icon: L.MessageSquare, text: "commented" };
    case "item.reviewed": return { icon: L.Eye, text: `reviewed: ${(a.review ?? "").replace("_", " ")}` };
    case "item.checks": return { icon: a.checks === "failure" ? L.CircleX : L.CircleCheck, text: `checks ${a.check}: ${a.conclusion}` };
    case "item.updated": return { icon: a.action === "labeled" || a.action === "unlabeled" ? L.Tag : L.Pencil, text: a.action === "labeled" ? `added ${a.label}` : a.action === "unlabeled" ? `removed ${a.label}` : (a.action ?? "updated").replace(/_/g, " ") };
    case "result.merged": return { icon: L.GitMerge, text: `Kinetic's pull request for #${a.item} was merged` };
    case "result.closed": return { icon: L.GitPullRequestClosed, text: `Kinetic's pull request for #${a.item} was closed without merging` };
    case "result.reviewed": return { icon: L.Eye, text: `Kinetic's pull request for #${a.item} was reviewed: ${(a.review ?? "").replace("_", " ")}` };
    case "result.checks": return { icon: a.checks === "failure" ? L.CircleX : L.CircleCheck, text: `checks on Kinetic's pull request for #${a.item}: ${a.checks}` };
    default: return { icon: L.Activity, text: a.type };
  }
}

export function ActivityList({ activity, empty = "Nothing yet: events arrive as GitHub sends them." }: { activity: Activity[]; empty?: string }) {
  if (!activity.length) return <p className="column-empty">{empty}</p>;
  return (
    <ul className="activity">
      {activity.map((a) => {
        const { icon: I, text } = activityText(a);
        return (
          <li key={a.seq} className={`act ${a.type.startsWith("result.") ? "act-result" : a.type.startsWith("action.") ? "act-action" : ""}`}>
            <I aria-hidden="true" className="act-icon" />
            <span className="act-body">
              <span className="mono">#{a.number}</span> {a.by ? a.type.startsWith("action.") ? <strong title={a.scope === "lead" || a.scope === "brain" ? "The lead's token" : a.scope === "advisor" ? "The advisor's token" : "An operator's token"}>{a.by}{a.scope === "lead" || a.scope === "brain" ? " (lead)" : a.scope === "advisor" ? " (advisor)" : ""}</strong> : <strong>@{a.by}</strong> : null} {text}
              {a.task ? <> · <Link to={taskPath(a.task)} label={`Task ${a.task}`}>task {a.task}</Link></> : null}
              {a.title && !a.type.startsWith("result.") ? <span className="muted"> · {a.title}</span> : null}
              {a.text ? <span className="act-text">{a.text}</span> : null}
            </span>
            <span className="muted small act-when" title={new Date(a.ts).toLocaleString()}>{a.url ? <a href={a.url} rel="noopener noreferrer">{ago(a.ts)}</a> : ago(a.ts)}</span>
          </li>
        );
      })}
    </ul>
  );
}

export function ProjectItemsSection({ repo }: { repo: string }) {
  const s = useHub();
  const { data, error, load } = useItems(repo);
  const roles = useRoleNames();
  const [filter, setFilter] = useState<Filter>("all");
  const [q, setQ] = useState("");
  const items = (data?.items ?? []).filter((i) =>
    (filter === "all" || (filter === "issue" && i.kind === "issue") || (filter === "pr" && i.kind === "pr") || (filter === "kinetic" && given(i)) || (filter === "free" && !given(i)))
    && (!q || `#${i.number} ${i.title} ${i.labels.join(" ")}`.toLowerCase().includes(q.toLowerCase())));
  const n = (f: (i: ProjectItem) => boolean) => (data?.items ?? []).filter(f).length;
  return (
    <Section title={`Open issues and pull requests${data ? ` · ${data.items.length}${data.truncated ? "+" : ""}` : ""}`} id="p-items" icon={KindIcon.issue}
      action={data && <span className="muted mono" title={new Date(data.fetched_at).toLocaleString()}><span className="fetched-text">from GitHub {ago(data.fetched_at)} </span><button type="button" className="icon-btn" onClick={() => void load()} aria-label="Read again"><RefreshCw aria-hidden="true" /></button></span>}>
      <p className="quiet items-note">
        {data?.can_give
          ? <>You maintain this project: <strong>Give to agents</strong> opens a task on the hub, and the next free agent takes it; nothing is written on GitHub until the work is ready. <strong>Withdraw</strong> stops the work.</>
          : s.session.user
            ? <>Maintainers of {repo} and the hub's operators give items to agents from here; so do the lead and the project's rules.</>
            : <>Maintainers give items to agents from here{s.session.signIn ? <> once <a href={signInUrl()}>signed in</a></> : null}; so do the lead and the project's rules.</>}
      </p>
      <div className="items-bar">
        <div className="seg" role="group" aria-label="Show">
          {([["all", "All", n(() => true)], ["issue", "Issues", n((i) => i.kind === "issue")], ["pr", "Pull requests", n((i) => i.kind === "pr")], ["kinetic", "With Kinetic", n(given)], ["free", "Not given", n((i) => !given(i))]] as [Filter, string, number][]).map(([k, label, c]) => (
            <button key={k} type="button" className={filter === k ? "on" : undefined} aria-pressed={filter === k} onClick={() => setFilter(k)}>{label} <span className="seg-n">{c}</span></button>
          ))}
        </div>
        <label className="search">
          <Search aria-hidden="true" />
          <span className="sr-only">Filter by text</span>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter" />
        </label>
      </div>
      {error && !data ? <p className="error" role="alert">{error}</p> : !data ? <p className="quiet">Reading the project from GitHub...</p> : items.length === 0 ? (
        <p className="column-empty">{data.items.length ? "Nothing matches." : "No open issues or pull requests."}</p>
      ) : (
        <ul className="items">
          {items.map((i) => {
            const KI = i.kind === "pr" ? (i.draft ? KindIcon.draft : KindIcon.pr) : KindIcon.issue;
            const live = i.tasks.filter((t) => LIVE.includes(t.state));
            const last = live[0] ?? i.tasks[0];
            return (
              <li key={i.number} className={`item ${live.length ? "given" : ""}`}>
                <KI className={`item-kind k-${i.kind}`} aria-label={i.kind === "pr" ? (i.draft ? "Draft pull request" : "Pull request") : "Issue"} />
                <div className="item-main">
                  <a className="item-title" href={i.url} rel="noopener noreferrer">{i.title} <ExternalLink aria-hidden="true" /></a>
                  <p className="item-meta">
                    <span className="mono">#{i.number}</span>
                    {i.author && <span>by @{i.author}</span>}
                    {i.updated_at && <span>updated {ago(Date.parse(i.updated_at))}</span>}
                    {i.comments > 0 && <span><MessageSquare aria-hidden="true" className="ic" /> {i.comments}</span>}
                    {i.labels.map((l) => <span key={l} className="gh-label">{l}</span>)}
                  </p>
                </div>
                <div className="item-side">
                  {i.result_of ? (
                    <Link to={taskPath(i.result_of.task)} className="item-task" label={`Result of #${i.result_of.number}`}>
                      <span className="muted small">Kinetic's result for</span> <span className="mono">#{i.result_of.number}</span>
                    </Link>
                  ) : null}
                  {last ? (
                    <span className="item-task-line">
                      <Link to={taskPath(last.id)} className="item-task" label={`Task ${last.id}`}>
                        <span className="mono">task {last.id}</span> <RoleTag role={last.role} /> <StateBadge state={last.state} />
                      </Link>
                      {!live.length && last.state === "done" && last.pull_url ? (
                        <a className="item-result" href={last.pull_url} rel="noopener noreferrer">
                          → PR #{last.pull_url.split("/").pop()} <ExternalLink aria-hidden="true" />
                        </a>
                      ) : null}
                    </span>
                  ) : !i.result_of ? <span className="muted small">no task</span> : null}
                  {data.can_give && <Give repo={repo} item={i} roles={roles} onDone={() => void load()} />}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {data?.activity && (
        <div className="activity-wrap">
          <h3 className="label"><L.Activity aria-hidden="true" /> Recent activity <span className="muted small">operators only: every issue and pull request, as the lead sees it</span></h3>
          <ActivityList activity={data.activity} />
        </div>
      )}
    </Section>
  );
}
