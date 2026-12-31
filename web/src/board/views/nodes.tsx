import * as L from "lucide-react";
import { useEffect, useState } from "react";
import { call, callWhenLive, HubError, onEvent, signInUrl, useHub } from "../hub";
import { NavIcon } from "../icons";
import { ago, cost, span, tokens, num } from "../format";
import { nodePath, personPath, projectPath, taskPath } from "../route";
import { AgentMark, Avatar, Empty, Link, Section, useTick, RoleTag } from "../ui";
import { groupNodes, nodesByNeed, nodesLine, nodeState } from "../node-groups";
import { HubUpdate } from "./hub-update";

// The computers that run agents for this hub. Operators see every node and may hold one (it takes
// no new work) or hand back what it runs; a signed-in contributor sees their own; signed out, only
// the totals in the header.

// model: the one its owner chose ('default': the CLI decides); last_model: what its latest attempt here actually ran on.
type AgentDetail = { name: string; state: "ready" | "quota" | "disabled" | "missing" | "signed-out"; until?: number; running?: number; model?: string; last_model?: string | null };
type Usage = { input_tokens: number; output_tokens: number; cost_usd: number; attempts: number };
type Running = { task: number; attempt: number; agent: string | null; model?: string | null; since: number; repo: string; number: number; kind: string; title: string; role: string; state: string };
export type NodeCard = {
  pin: string; login: string | null; device: string | null; name: string | null; version: string | null; protocol: string;
  online: boolean; seen_at: number; connected_at: number | null; hold: boolean;
  agents: number; limit: number | null; paused: boolean; reason: string | null; projects: "all" | string[];
  agents_detail: AgentDetail[]; running: Running[]; today: Usage; total: Usage;
  week: { done: number; handed_back: number; failed: number; cancelled: number };
  // The toolchains it reported, by command with their versions (pkg:NAME: a Debian package its agents
  // added), and the requirements they meet; null when its kinetic is too old to say.
  tools?: Record<string, string> | null; provides?: string[];
  // Updates: the newest release the hub knows; whether this node is older; what it says of its own
  // updates (null: its kinetic is too old to say); its last update in the past week.
  latest?: string | null; update_available?: boolean;
  update?: { mode: "auto" | "off"; updater: boolean; state: "current" | "available" | "draining" | "updating"; to?: string } | null;
  updated?: { from: string; at: number } | null;
  // Replaced by a reinstall on the same machine (the pin that took its place), or forgotten by its
  // owner or an operator: listed only when asked for (nodes.list {replaced: true}).
  replaced_by?: string | null; replaced_at?: number | null; forgotten_at?: number | null;
};
type Attempt = { task: number; attempt: number; agent: string | null; model?: string | null; assigned_at: number; ended_at: number | null; outcome: string | null; reason: string | null; repo: string; number: number; title: string; role: string } & Omit<Usage, "attempts">;
type Detail = { node: NodeCard; attempts: Attempt[]; history: { seq: number; ts: number; type: string; data: any }[]; operator: boolean; mine?: boolean };

/** Calls again whenever a node.* event arrives (a node connected, changed, was lost or held). */
export function useLive<T>(method: string, params: unknown, enabled: boolean): { data: T | null; error: string | null; reload: () => void } {
  const { status } = useHub();
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [n, setN] = useState(0);
  const key = JSON.stringify(params);
  useEffect(() => {
    if (!enabled) return;
    let off = false;
    callWhenLive<T>(method, params).then((d) => !off && (setData(d), setError(null))).catch((e: HubError) => !off && setError(e.message));
    return () => { off = true; };
  }, [method, key, enabled, n, status === "live"]);
  useEffect(() => {
    if (!enabled) return;
    // At once after a quiet while, then every few seconds at most, and not while nobody looks: a busy hub has news every second.
    let t: ReturnType<typeof setTimeout> | undefined, last = 0, owed = false;
    const soon = () => {
      if (document.hidden) { owed = true; return; }
      t ??= setTimeout(() => { t = undefined; last = Date.now(); setN((x) => x + 1); }, Math.max(300, last + 4000 - Date.now()));
    };
    const seen = () => { if (!document.hidden && owed) { owed = false; soon(); } };
    const stop = onEvent((e) => {
      if (e.type.startsWith("node.") || e.type === "task.started" || e.type === "task.released" || e.type === "task.done") soon();
    });
    document.addEventListener("visibilitychange", seen);
    return () => { stop(); clearTimeout(t); document.removeEventListener("visibilitychange", seen); };
  }, [enabled]);
  return { data, error, reload: () => setN((x) => x + 1) };
}

const STATE_LABEL: Record<AgentDetail["state"], string> = { ready: "ready", quota: "out of quota", disabled: "off", missing: "not installed", "signed-out": "signed out" };
function AgentChip({ a }: { a: AgentDetail }) {
  const chosen = a.model && a.model !== "default" ? a.model : "default model";
  const until = a.state === "quota" ? (a.until ? ` until ${new Date(a.until).toLocaleString([], { dateStyle: "short", timeStyle: "short" })}` : " until resumed") : "";
  return (
    <span className={`chip agent-chip as-${a.state}`} title={`${a.name}: ${STATE_LABEL[a.state]}${until} · model chosen: ${chosen}${a.last_model ? ` · last ran on ${a.last_model}` : ""}`}>
      <AgentMark agent={a.name} />
      <span>{a.name}</span>
      <span className="chip-model">{chosen}{a.last_model && a.last_model !== a.model ? <span className="muted"> · last task: {a.last_model}</span> : null}</span>
      <span className="chip-state">{STATE_LABEL[a.state]}{until}{a.running ? ` · ${a.running} running` : ""}</span>
    </span>
  );
}

function Status({ n }: { n: NodeCard }) {
  const st = nodeState(n);
  const since = n.connected_at ? ` · online ${span(n.connected_at, Date.now())}` : "";
  const text =
    st === "offline" && n.replaced_by ? `replaced · seen ${ago(n.seen_at)}`
    : st === "offline" && n.forgotten_at ? `forgotten · seen ${ago(n.seen_at)}`
    : st === "offline" ? `offline · seen ${ago(n.seen_at)}`
    : st === "held" ? "held by an operator"
    : st === "working" ? `working · ${n.running.length} of ${n.limit ?? n.agents}${since}`
    : st === "quota" ? `out of quota${since}`
    : st === "paused" ? `takes no work${n.reason ? `: ${n.reason}` : ""}`
    : `free · ${n.limit ?? n.agents} may run${since}`;
  return <span className={`node-st st-${st}`}><span className="st-dot" aria-hidden="true" /> {text}</span>;
}

/** What a node's update looks like: updating, an update available, or just updated. Null when there is nothing to say. */
export function updateState(n: NodeCard): { kind: "updating" | "available" | "updated"; text: string; title: string } | null {
  const u = n.update;
  if (n.online && u && (u.state === "draining" || u.state === "updating"))
    return { kind: "updating", text: u.state === "draining" ? `updating to ${u.to ?? n.latest ?? "the latest"} · finishing tasks` : `updating to ${u.to ?? n.latest ?? "the latest"}…`,
      title: u.state === "draining" ? "It takes no new work; once its running tasks finish, its computer installs the new release and starts it again." : "Its computer is installing the new release and starting it again." };
  if (n.update_available && n.latest)
    return { kind: "available", text: `update available → ${n.latest}`,
      title: !u ? `Kinetic ${n.latest} is out; this node runs ${n.version}, too old to update itself: its owner runs kinetic update.`
        : u.mode === "off" ? `Kinetic ${n.latest} is out. Its owner turned automatic updates off: they run kinetic update.`
        : !u.updater ? `Kinetic ${n.latest} is out. No updater runs on its computer: kinetic up starts it, or kinetic update installs the release.`
        : `Kinetic ${n.latest} is out. It updates itself as soon as it is idle.` };
  if (n.updated && Date.now() - n.updated.at < 24 * 3600_000)
    return { kind: "updated", text: `updated to ${n.version}`, title: `From ${n.updated.from}, ${ago(n.updated.at)}` };
  return null;
}
function UpdateBadge({ n }: { n: NodeCard }) {
  const u = updateState(n);
  if (!u) return null;
  return <span className={`node-upd upd-${u.kind}`} title={u.title}>{u.kind === "updated" ? <L.CircleCheck aria-hidden="true" /> : <L.ArrowUpCircle aria-hidden="true" />} {u.text}</span>;
}

const label = (n: NodeCard) => n.name ?? n.device ?? `node ${n.pin.slice(0, 8)}`;
const usageLine = (u: Usage) => `${tokens(u.input_tokens + u.output_tokens)} · ${cost(u.cost_usd)}`;

function NodeRow({ n }: { n: NodeCard }) {
  return (
    <article className={`node-card ${n.online ? "is-on" : "is-off"} ${n.hold ? "is-held" : ""} st-${nodeState(n)}`}>
      <header className="node-head">
        <L.Server aria-hidden="true" className="node-icon" />
        <div className="node-title">
          <Link to={nodePath(n.pin)}>{label(n)}</Link>
          <span className="muted small mono">{n.pin.slice(0, 12)}</span>
        </div>
        <Status n={n} />
        <UpdateBadge n={n} />
      </header>
      <dl className="node-facts">
        {n.replaced_by ? <div><dt><L.Replace aria-hidden="true" /> Replaced by</dt><dd><Link to={nodePath(n.replaced_by)} className="mono">{n.replaced_by.slice(0, 12)}</Link><span className="muted"> · reinstalled on the same machine{n.replaced_at ? ` ${ago(n.replaced_at)}` : ""}</span></dd></div> : null}
        <div><dt><L.User aria-hidden="true" /> Owner</dt><dd>{n.login ? <Link to={personPath(n.login)} className="who"><Avatar login={n.login} size={18} />@{n.login}</Link> : <span className="muted">unknown</span>}</dd></div>
        <div><dt><L.Gauge aria-hidden="true" /> Agents</dt><dd className="num">{n.running.length}<span className="muted"> running of {n.limit ?? n.agents}</span>{n.online && n.agents < (n.limit ?? n.agents) && n.reason ? <span className="muted"> · {n.reason}</span> : null}</dd></div>
        <div><dt><L.FolderGit2 aria-hidden="true" /> Projects</dt><dd>{n.projects === "all" ? "all" : n.projects.length ? n.projects.slice(0, 3).map((p) => <Link key={p} to={projectPath(p)} className="chip">{p}</Link>) : <span className="muted">none</span>}{n.projects !== "all" && n.projects.length > 3 ? <span className="muted"> +{n.projects.length - 3}</span> : null}</dd></div>
        <div><dt><L.Wrench aria-hidden="true" /> Builds</dt><dd>{n.tools ? (n.provides?.length ? n.provides.map((p) => <span key={p} className="chip" title={toolTitle(n, p)}>{p}</span>) : <span className="muted">no toolchain found</span>) : <span className="muted">not reported (kinetic before 1.1)</span>}</dd></div>
        <div><dt><L.Coins aria-hidden="true" /> Today</dt><dd className="num">{usageLine(n.today)}</dd></div>
        <div><dt><L.Sigma aria-hidden="true" /> All time</dt><dd className="num">{usageLine(n.total)}<span className="muted"> · {n.total.attempts} attempts</span></dd></div>
        <div><dt><L.History aria-hidden="true" /> This week</dt><dd className="num">{n.week.done} done · {n.week.handed_back} handed back · {n.week.failed} failed</dd></div>
      </dl>
      {n.agents_detail.length > 0 && <p className="chips">{n.agents_detail.map((a) => <AgentChip key={a.name} a={a} />)}</p>}
      {n.running.length > 0 && (
        <ul className="node-running">
          {n.running.map((r) => (
            <li key={`${r.task}-${r.attempt}`}>
              <span className="dot live" aria-hidden="true" />
              <AgentMark agent={r.agent} model={r.model} />
              <Link to={taskPath(r.task)}>{r.repo.split("/")[1]}{num(r.number)}</Link>
              {r.model ? <span className="muted small mono">{r.model}</span> : null}
              <span className="ellipsis">{r.title}</span>
              <RoleTag role={r.role} />
              <span className="muted small">{span(r.since, Date.now())}</span>
            </li>
          ))}
        </ul>
      )}
      <footer className="node-foot muted small">
        {n.version ? <span><L.Tag aria-hidden="true" /> kinetic {n.version}{n.latest && n.latest !== n.version && n.update_available ? <span className="upd-text"> · {n.latest} out</span> : null}</span> : null}
        {n.update ? <span title={n.update.mode === "auto" ? "It updates itself when idle" : "Its owner runs kinetic update"}><L.RefreshCw aria-hidden="true" /> updates {n.update.mode === "auto" ? (n.update.updater ? "automatic" : "automatic, no updater running") : "off"}</span> : null}
        <span><L.Cable aria-hidden="true" /> {n.protocol}</span>
      </footer>
    </article>
  );
}

const SHORT: Record<ReturnType<typeof nodeState>, string> = { working: "working", free: "free", paused: "takes no work", quota: "out of quota", held: "held", offline: "offline" };
/** A node in a line or two: how it is, whose it is, and what it does now. All else is on its own page. */
export function NodeLine({ n }: { n: NodeCard }) {
  const st = nodeState(n);
  return (
    <li className={`nline st-${st}`}>
      <span className="st-dot" aria-hidden="true" />
      <Link to={nodePath(n.pin)} className="nline-name">{label(n)}</Link>
      {n.login ? <span className="muted small ellipsis">@{n.login}</span> : null}
      <span className="nline-st">{SHORT[st]}{st === "working" ? ` ${n.running.length}/${n.limit ?? n.agents}` : st === "paused" && n.reason ? `: ${n.reason}` : st === "offline" ? ` · ${ago(n.seen_at)}` : ""}</span>
      {n.running.length > 0 && (
        <span className="nline-work">
          {n.running.map((r) => <Link key={`${r.task}-${r.attempt}`} to={taskPath(r.task)} label={`${r.role} on ${r.repo}${num(r.number)}: ${r.title}`}>{r.role} {r.repo.split("/")[1]}{num(r.number)} <span className="muted">{span(r.since, Date.now())}</span></Link>)}
        </span>
      )}
      <UpdateBadge n={n} />
    </li>
  );
}
/** The nodes online, those with something to see to first. */
export const NodeLines = ({ list }: { list: NodeCard[] }) => <ul className="nlines">{nodesByNeed(list).map((n) => <NodeLine key={n.pin} n={n} />)}</ul>;

type CleanNode = { pin: string; name: string | null; owner: string | null; hold: boolean; state: string; ready: boolean; why?: string; entries?: number; failed?: number; bytes?: number; truncated?: boolean; before?: { entries: number; bytes: number; truncated: boolean } };
const CLEAN: Record<string, string> = { clean: "clean", leftovers: "leftovers", busy: "running tasks", unsent: "sending results", cleaning: "cleaning", shared: "not its own container", disabled: "turned off by its owner", disconnected: "offline", unsupported: "too old", unknown: "no answer" };
const size = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${Math.round(n / 1e6)} MB` : `${Math.ceil(n / 1e3)} KB`);

/** What earlier attempts left on the nodes online, and cleaning it: looked at only when an operator asks. */
function CleanNodes() {
  const [r, setR] = useState<{ ready: boolean; nodes: CleanNode[] } | null>(null);
  const [busy, setBusy] = useState<"look" | "clean" | null>(null);
  const [error, setError] = useState("");
  const ask = async (apply: boolean) => {
    setBusy(apply ? "clean" : "look"); setError("");
    try { setR(await call<NonNullable<typeof r>>("nodes.clean", apply ? { apply } : {})); } catch (e) { setError(e instanceof HubError ? e.message : "Could not reach the hub"); } finally { setBusy(null); }
  };
  const dirty = r?.nodes.some((n) => n.state === "leftovers");
  return (
    <div className="clean-nodes">
      <p className="quiet">Temporary files earlier tasks left behind. Only nodes that run nothing are cleaned; results, drafts and logins stay.</p>
      {r && (r.nodes.length ? (
        <ul className="nlines">
          {r.nodes.map((n) => (
            <li key={n.pin} className={`nline st-${n.ready ? "free" : n.state === "leftovers" || n.state === "busy" || n.state === "cleaning" ? "working" : "offline"}`}>
              <span className="st-dot" aria-hidden="true" />
              <Link to={nodePath(n.pin)} className="nline-name">{n.name ?? `node ${n.pin.slice(0, 8)}`}</Link>
              {n.owner ? <span className="muted small ellipsis">@{n.owner}</span> : null}
              <span className="nline-st" title={n.why}>{CLEAN[n.state] ?? n.state}{n.state === "leftovers" ? ` · ${n.entries} item${n.entries === 1 ? "" : "s"}, ${n.truncated ? "over " : ""}${size(n.bytes ?? 0)}` : ""}{n.before && n.ready ? ` · removed ${n.before.truncated ? "over " : ""}${size(n.before.bytes)}` : ""}</span>
              {n.why && (n.state !== "leftovers" || n.failed) ? <span className="muted small">{n.why}</span> : null}
            </li>
          ))}
        </ul>
      ) : <p className="quiet">No node is connected now.</p>)}
      {error && <p className="error" role="alert">{error}</p>}
      <p className="head-actions">
        <button type="button" className="btn" disabled={!!busy} onClick={() => void ask(false)}><L.Search aria-hidden="true" /> {busy === "look" ? "Looking…" : r ? "Look again" : "Look for leftovers"}</button>
        {dirty && <button type="button" className="btn primary" disabled={!!busy} onClick={() => void ask(true)}><L.Eraser aria-hidden="true" /> {busy === "clean" ? "Cleaning…" : "Clean the nodes"}</button>}
      </p>
    </div>
  );
}

export function Nodes() {
  useTick();
  const s = useHub();
  const signedIn = s.viewer.kind === "person";
  const [showReplaced, setShowReplaced] = useState(false);
  const { data, error } = useLive<{ nodes: NodeCard[]; operator: boolean }>("nodes.list", showReplaced ? { replaced: true } : {}, signedIn);
  const list = data?.nodes ?? [];
  const groups = groupNodes(list, Date.now());
  const online = groups.online;
  const [full, setFull] = useState(() => localStorage.getItem("kinetic.board.nodes.full") === "1");
  return (
    <div className="page wide">
      <div className="page-head">
        <div>
          <p className="label accent">Nodes</p>
          <h1>The computers running agents</h1>
        </div>
      </div>
      {!s.ready ? <p className="quiet" aria-busy="true">Loading the nodes...</p> : !signedIn ? (
        <Empty pic="hand" title={`${s.agents.nodes} node${s.agents.nodes === 1 ? "" : "s"} online, ${s.agents.agents} agent${s.agents.agents === 1 ? "" : "s"} ready.`}>
          <p>Who runs which node is shown only to its owner and the hub's operators. {s.session.signIn ? <><a href={signInUrl()}>Sign in with GitHub</a> to see yours.</> : null}</p>
        </Empty>
      ) : error ? <p className="error">{error}</p> : !data ? <p className="quiet" aria-busy="true">Loading the nodes...</p> : list.length === 0 ? (
        <Empty pic="hand" title={data.operator ? "No node has connected yet." : "You have no node on this hub."}>
          <p>Run a node with one command and it works here when you don't. See <a href="https://kinetic.rayforcedb.com/#/give" rel="noopener">how to give agent time</a>.</p>
        </Empty>
      ) : (
        <>
          <Section title={nodesLine(online)} id="n-on" icon={L.Plug} action={<button type="button" className="link-btn" aria-pressed={full} onClick={() => { setFull(!full); try { localStorage.setItem("kinetic.board.nodes.full", full ? "0" : "1"); } catch { /* private mode */ } }}>{full ? "In short" : "In full"}</button>}>
            {online.length ? (full ? <div className="node-grid">{online.map((n) => <NodeRow key={n.pin} n={n} />)}</div> : <NodeLines list={online} />) : <p className="quiet">None of {data.operator ? "the" : "your"} nodes is connected now.</p>}
          </Section>
          {groups.offline.length + groups.earlier.length > 0 && (
            <details className="fold">
              <summary>Offline · {groups.offline.length + groups.earlier.length}</summary>
              {groups.offline.length ? <NodeLines list={groups.offline} /> : null}
              <EarlierNodes list={groups.earlier} />
            </details>
          )}
          {groups.replaced.length > 0 && (
            <Section title={`Replaced and forgotten · ${groups.replaced.length}`} id="n-replaced" icon={L.Archive}>
              <div className="node-grid">{groups.replaced.map((n) => <NodeRow key={n.pin} n={n} />)}</div>
            </Section>
          )}
          <label className="quiet show-replaced">
            <input type="checkbox" checked={showReplaced} onChange={(e) => setShowReplaced(e.currentTarget.checked)} /> Show nodes replaced by a reinstall or forgotten
          </label>
        </>
      )}
      {signedIn && s.viewer.operator && (
        <details className="fold">
          <summary>Clean the nodes</summary>
          <CleanNodes />
        </details>
      )}
      {signedIn && s.viewer.operator && (
        <details className="fold">
          <summary>Update of the hub itself</summary>
          {s.status === "live" ? <HubUpdate /> : <p className="quiet">Hub update status will refresh when the board reconnects.</p>}
        </details>
      )}
    </div>
  );
}

/** Offline nodes of a person who has one online, not seen for over an hour: folded, one line each. */
function EarlierNodes({ list }: { list: NodeCard[] }) {
  if (!list.length) return null;
  return (
    <details className="earlier-nodes">
      <summary>{list.length} earlier node{list.length === 1 ? "" : "s"} <span className="muted">· offline, their owner has a node online now</span></summary>
      <ul className="plain-list person-nodes">
        {list.map((n) => (
          <li key={n.pin}>
            <Status n={n} /> <Link to={nodePath(n.pin)}>{label(n)}</Link>
            {n.login ? <span className="muted small">@{n.login}</span> : null}
            <span className="muted small mono">kinetic {n.version ?? "?"} · {n.total.attempts} attempts</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

const HISTORY: Record<string, (d: any) => string> = {
  "node.ready": () => "Connected",
  "node.lost": () => "Disconnected; its running work went back to the queue",
  "node.held": (d) => `${d.hold ? "Held" : "Let go"} by ${d.by?.login ? "@" + d.by.login : d.by?.token ?? "an operator"}`,
  "node.cleaned": (d) => `Cleaned by ${d.by?.login ? "@" + d.by.login : d.by?.token ?? "the lead"}: ${d.before?.entries ?? "?"} leftover${d.before?.entries === 1 ? "" : "s"}, ${size(d.before?.bytes ?? 0)}${d.state === "clean" ? "" : ` (${d.state})`}`,
  "node.update": (d) => `Asked to update to ${d.latest} by ${d.by?.login ? "@" + d.by.login : d.by?.token ?? "an operator"}`,
  "node.replaced": (d) => `Replaced by node ${String(d.by ?? "").slice(0, 12)}, reinstalled on the same machine${d.released?.length ? `; ${d.released.length} open task${d.released.length === 1 ? "" : "s"} went back to the queue` : ""}`,
  "node.forgotten": (d) => `Forgotten by ${d.by?.login ? "@" + d.by.login : d.by?.token ?? "an operator"}${d.released?.length ? `; ${d.released.length} open task${d.released.length === 1 ? "" : "s"} went back to the queue` : ""}`,
  "node.released": (d) => `${d.attempts?.length ?? 0} running task${d.attempts?.length === 1 ? "" : "s"} handed back by ${d.by?.login ? "@" + d.by.login : d.by?.token ?? "an operator"}`,
};
const OUTCOME: Record<string, string> = { done: "done", yield: "handed back", lost: "lost", failed: "failed", cancelled: "cancelled", handoff: "handed off" };

// The commands behind a requirement, with their versions, for its chip's tooltip.
const REQ: Record<string, string[]> = { python: ["python3"], cc: ["gcc", "clang"], cxx: ["g++", "clang++"], make: ["make"], cmake: ["cmake"], ninja: ["ninja"], meson: ["meson"],
  gdb: ["gdb"], valgrind: ["valgrind"], rust: ["cargo"], go: ["go"], node: ["node"], npm: ["npm"], bun: ["bun"], java: ["javac"], zig: ["zig"], uv: ["uv"], sqlite: ["sqlite3"], mise: ["mise"] };
function toolTitle(n: NodeCard, p: string): string {
  return (REQ[p] ?? [p]).filter((t) => n.tools?.[t]).map((t) => `${t} ${n.tools![t]}`).join(", ");
}

export function NodeView({ pin }: { pin: string }) {
  useTick();
  const s = useHub();
  const signedIn = s.viewer.kind === "person";
  const { data, error, reload } = useLive<Detail>("node.get", { pin }, signedIn);
  const [busy, setBusy] = useState("");
  const forget = async () => {
    setBusy("forget");
    try { await call("node.forget", { pin }); reload(); } catch (e) { alert((e as Error).message); } finally { setBusy(""); }
  };
  const act = async (what: "hold" | "release" | "update", hold?: boolean) => {
    if (what === "release" && !confirm("Hand back every task this node runs? Its agents stop after a last checkpoint and the tasks go to other agents.")) return;
    setBusy(what);
    try { await call(what === "hold" ? "node.hold" : what === "update" ? "node.update" : "node.release", what === "hold" ? { pin, hold } : { pin }); reload(); } catch (e) { alert((e as Error).message); } finally { setBusy(""); }
  };
  if (!signedIn) return <div className="page"><Empty pic="hand" title="Nodes are shown to their owners."><p>{s.session.signIn ? <><a href={signInUrl()}>Sign in with GitHub</a> to see yours.</> : null}</p></Empty></div>;
  if (error) return <div className="page"><Empty pic="hand" title="No such node, or not yours."><p><Link to="/nodes">See your nodes</Link>.</p></Empty></div>;
  if (!data) return <div className="page"><p className="quiet" aria-busy="true">Loading the node...</p></div>;
  const n = data.node;
  return (
    <div className="page wide">
      <div className="page-head">
        <div>
          <p className="label accent"><Link to="/nodes">Nodes</Link></p>
          <h1 className="repo-title"><NavIcon.nodes aria-hidden="true" className="title-icon" /> {label(n)}</h1>
          <p className="lede"><Status n={n} /></p>
        </div>
        {data.operator && (
          <div className="head-actions">
            <button type="button" className="btn" disabled={!!busy} onClick={() => void act("hold", !n.hold)}>
              {n.hold ? <><L.Play aria-hidden="true" /> Let it take work</> : <><L.Hand aria-hidden="true" /> Hold: no new work</>}
            </button>
            {n.update_available && (
              <button type="button" className="btn upd" disabled={!!busy || !n.online || n.update?.state === "draining" || n.update?.state === "updating" || n.update?.mode === "off" || !n.update?.updater}
                title={!n.online ? "It is offline" : !n.update ? "Too old to update itself: its owner runs kinetic update" : n.update.mode === "off" ? "Its owner turned automatic updates off" : !n.update.updater ? "No updater runs on its computer" : `Update to ${n.latest}: running tasks finish first`}
                onClick={() => void act("update")}>
                <L.ArrowUpCircle aria-hidden="true" /> {n.update?.state === "draining" || n.update?.state === "updating" ? "Updating…" : `Update this node to ${n.latest}`}
              </button>
            )}
            <button type="button" className="btn danger" disabled={!!busy || !n.running.length} onClick={() => void act("release")}>
              <L.Undo2 aria-hidden="true" /> Hand back {n.running.length || ""} running
            </button>
            {!n.online && !n.forgotten_at ? <button type="button" className="btn" disabled={!!busy} onClick={() => void forget()} title="Hide this offline node for good; its history and credit stay"><L.EyeOff aria-hidden="true" /> Forget this node</button> : null}
          </div>
        )}
        {!data.operator && data.mine && !n.online && !n.forgotten_at && (
          <div className="head-actions">
            <button type="button" className="btn" disabled={!!busy} onClick={() => void forget()} title="Hide this offline node for good; its history and credit stay"><L.EyeOff aria-hidden="true" /> Forget this node</button>
          </div>
        )}
      </div>
      <NodeRow n={n} />
      {n.tools && Object.keys(n.tools).length > 0 && (
        <Section title={`Toolchains · ${Object.keys(n.tools).length}`} id="n-tools" icon={L.Wrench}>
          <p className="quiet">What its agents build and test with, as the node found it. A task that requires one goes only to nodes that have it.</p>
          <p className="chips">{Object.entries(n.tools).map(([k, v]) => <span key={k} className="chip mono">{k} <span className="muted">{v}</span></span>)}</p>
        </Section>
      )}
      <Section title={`Attempts · ${data.attempts.length}`} id="n-attempts" icon={L.ListChecks}>
        {data.attempts.length ? (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Task</th><th>Agent</th><th>Started</th><th>Took</th><th>Outcome</th><th className="num">Tokens</th><th className="num">Cost</th></tr></thead>
              <tbody>
                {data.attempts.map((a) => (
                  <tr key={`${a.task}-${a.attempt}`}>
                    <td><Link to={taskPath(a.task)}>{a.repo.split("/")[1]}{num(a.number)}</Link> <span className="muted ellipsis">{a.title}</span></td>
                    <td><AgentMark agent={a.agent} withName model={a.model} /></td>
                    <td className="muted">{ago(a.assigned_at)}</td>
                    <td className="muted">{a.ended_at ? span(a.assigned_at, a.ended_at) : "running"}</td>
                    <td><span className={`out out-${a.outcome ?? "live"}`} title={a.reason ?? undefined}>{a.outcome ? OUTCOME[a.outcome] ?? a.outcome : "running"}</span></td>
                    <td className="num">{tokens(a.input_tokens + a.output_tokens)}</td>
                    <td className="num">{cost(a.cost_usd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <p className="quiet">This node has not run anything yet.</p>}
      </Section>
      <Section title="History" id="n-history" icon={L.History}>
        {data.history.length ? (
          <ol className="timeline">
            {data.history.map((e) => <li key={e.seq}><time className="muted small">{ago(e.ts)}</time> {HISTORY[e.type]?.(e.data) ?? e.type}</li>)}
          </ol>
        ) : <p className="quiet">Nothing yet.</p>}
      </Section>
    </div>
  );
}

/** A person's own nodes, on their page: what they run and whether an update is waiting. Only for them and the operators. */
export function PersonNodes({ login }: { login: string }) {
  const s = useHub();
  const mine = s.viewer.kind === "person" && (s.viewer.operator || s.viewer.login?.toLowerCase() === login.toLowerCase());
  const { data } = useLive<{ nodes: NodeCard[]; operator: boolean }>("nodes.list", {}, mine);
  if (!mine || !data) return null;
  const all = data.nodes.filter((n) => n.login?.toLowerCase() === login.toLowerCase());
  if (!all.length) return null;
  const g = groupNodes(all, Date.now()), list = [...g.online, ...g.offline];
  const waiting = list.filter((n) => n.update_available).length;
  return (
    <Section title={`Nodes · ${list.length}${waiting ? ` · ${waiting} can update` : ""}`} id="u-nodes" icon={L.Server}>
      <ul className="plain-list person-nodes">
        {list.map((n) => (
          <li key={n.pin}>
            <Status n={n} /> <Link to={nodePath(n.pin)}>{label(n)}</Link>
            <span className="muted small mono">kinetic {n.version ?? "?"}</span>
            <UpdateBadge n={n} />
            {n.update_available && n.update?.mode === "off" && s.viewer.login?.toLowerCase() === login.toLowerCase() ? <span className="muted small">run <code>kinetic update</code> on it</span> : null}
          </li>
        ))}
      </ul>
      <EarlierNodes list={g.earlier} />
    </Section>
  );
}
