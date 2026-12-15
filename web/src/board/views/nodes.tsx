import * as L from "lucide-react";
import { useEffect, useState } from "react";
import { call, callWhenLive, HubError, onEvent, signInUrl, useHub } from "../hub";
import { NavIcon } from "../icons";
import { ago, cost, span, tokens } from "../format";
import { nodePath, personPath, projectPath, taskPath } from "../route";
import { AgentMark, Avatar, Empty, Link, Section, useTick, RoleTag } from "../ui";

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
};
type Attempt = { task: number; attempt: number; agent: string | null; model?: string | null; assigned_at: number; ended_at: number | null; outcome: string | null; reason: string | null; repo: string; number: number; title: string; role: string } & Omit<Usage, "attempts">;
type Detail = { node: NodeCard; attempts: Attempt[]; history: { seq: number; ts: number; type: string; data: any }[]; operator: boolean };

/** Calls again whenever a node.* event arrives (a node connected, changed, was lost or held). */
function useLive<T>(method: string, params: unknown, enabled: boolean): { data: T | null; error: string | null; reload: () => void } {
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
    let t: ReturnType<typeof setTimeout> | undefined;
    const stop = onEvent((e) => {
      if (!e.type.startsWith("node.") && e.type !== "task.started" && e.type !== "task.released" && e.type !== "task.done") return;
      clearTimeout(t);
      t = setTimeout(() => setN((x) => x + 1), 300);
    });
    return () => { stop(); clearTimeout(t); };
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
      <span className="chip-model">{chosen}{a.last_model && a.last_model !== a.model ? <span className="muted"> → {a.last_model}</span> : null}</span>
      <span className="chip-state">{STATE_LABEL[a.state]}{until}{a.running ? ` · ${a.running} running` : ""}</span>
    </span>
  );
}

/** One status per node, each with its own colour: working, free, not taking work, out of quota, held, offline. */
export function nodeState(n: NodeCard): "working" | "free" | "paused" | "quota" | "held" | "offline" {
  if (!n.online) return "offline";
  if (n.hold) return "held";
  if (n.running.length > 0) return "working";
  const enabled = n.agents_detail.filter((a) => a.state !== "disabled" && a.state !== "missing");
  if (enabled.length > 0 && enabled.every((a) => a.state === "quota")) return "quota";
  if (n.agents === 0 || n.paused) return "paused";
  return "free";
}

function Status({ n }: { n: NodeCard }) {
  const st = nodeState(n);
  const since = n.connected_at ? ` · online ${span(n.connected_at, Date.now())}` : "";
  const text =
    st === "offline" ? `offline · seen ${ago(n.seen_at)}`
    : st === "held" ? "held by an operator"
    : st === "working" ? `working · ${n.running.length} of ${n.limit ?? n.agents}${since}`
    : st === "quota" ? `out of quota${since}`
    : st === "paused" ? `takes no work${n.reason ? `: ${n.reason}` : ""}`
    : `free · ${n.limit ?? n.agents} may run${since}`;
  return <span className={`node-st st-${st}`}><span className="st-dot" aria-hidden="true" /> {text}</span>;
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
      </header>
      <dl className="node-facts">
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
              <Link to={taskPath(r.task)}>{r.repo.split("/")[1]}#{r.number}</Link>
              {r.model ? <span className="muted small mono">{r.model}</span> : null}
              <span className="ellipsis">{r.title}</span>
              <RoleTag role={r.role} />
              <span className="muted small">{span(r.since, Date.now())}</span>
            </li>
          ))}
        </ul>
      )}
      <footer className="node-foot muted small">
        {n.version ? <span><L.Tag aria-hidden="true" /> kinetic {n.version}</span> : null}
        <span><L.Cable aria-hidden="true" /> {n.protocol}</span>
      </footer>
    </article>
  );
}

export function Nodes() {
  useTick();
  const s = useHub();
  const signedIn = s.viewer.kind === "person";
  const { data, error } = useLive<{ nodes: NodeCard[]; operator: boolean }>("nodes.list", {}, signedIn);
  const list = data?.nodes ?? [];
  const online = list.filter((n) => n.online);
  return (
    <div className="page wide">
      <div className="page-head">
        <div>
          <p className="label accent">Nodes</p>
          <h1>The computers running agents</h1>
          <p className="lede">Each node is a contributor's computer that runs coding agents for this hub. {data?.operator ? "As an operator you see every node and may hold one or hand back what it runs." : signedIn ? "You see your own nodes here." : "Sign in to see your own."}</p>
        </div>
        <dl className="stats">
          <div><dt><L.Server aria-hidden="true" /> Online</dt><dd>{s.agents.nodes}<span className="sub">nodes</span></dd></div>
          <div><dt><L.Bot aria-hidden="true" /> Agents</dt><dd>{s.agents.agents}<span className="sub">may run now</span></dd></div>
        </dl>
      </div>
      {!signedIn ? (
        <Empty pic="hand" title={`${s.agents.nodes} node${s.agents.nodes === 1 ? "" : "s"} online, ${s.agents.agents} agent${s.agents.agents === 1 ? "" : "s"} ready.`}>
          <p>Who runs which node is shown only to its owner and the hub's operators. {s.session.signIn ? <><a href={signInUrl()}>Sign in with GitHub</a> to see yours.</> : null}</p>
        </Empty>
      ) : error ? <p className="error">{error}</p> : !data ? <p className="quiet" aria-busy="true">Loading the nodes...</p> : list.length === 0 ? (
        <Empty pic="hand" title={data.operator ? "No node has connected yet." : "You have no node on this hub."}>
          <p>Run a node with one command and it works here when you don't. See <a href="https://kinetic.rayforcedb.com/#/give" rel="noopener">how to give agent time</a>.</p>
        </Empty>
      ) : (
        <>
          <Section title={`Online · ${online.length}`} id="n-on" icon={L.Plug}>
            {online.length ? <div className="node-grid">{online.map((n) => <NodeRow key={n.pin} n={n} />)}</div> : <p className="quiet">None of {data.operator ? "the" : "your"} nodes is connected now.</p>}
          </Section>
          {list.length > online.length && (
            <Section title={`Offline · ${list.length - online.length}`} id="n-off" icon={L.PlugZap}>
              <div className="node-grid">{list.filter((n) => !n.online).map((n) => <NodeRow key={n.pin} n={n} />)}</div>
            </Section>
          )}
        </>
      )}
    </div>
  );
}

const HISTORY: Record<string, (d: any) => string> = {
  "node.ready": () => "Connected",
  "node.lost": () => "Disconnected; its running work went back to the queue",
  "node.held": (d) => `${d.hold ? "Held" : "Let go"} by ${d.by?.login ? "@" + d.by.login : d.by?.token ?? "an operator"}`,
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
  const act = async (what: "hold" | "release", hold?: boolean) => {
    if (what === "release" && !confirm("Hand back every task this node runs? Its agents stop after a last checkpoint and the tasks go to other agents.")) return;
    setBusy(what);
    try { await call(what === "hold" ? "node.hold" : "node.release", what === "hold" ? { pin, hold } : { pin }); reload(); } catch (e) { alert((e as Error).message); } finally { setBusy(""); }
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
            <button type="button" className="btn danger" disabled={!!busy || !n.running.length} onClick={() => void act("release")}>
              <L.Undo2 aria-hidden="true" /> Hand back {n.running.length || ""} running
            </button>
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
                    <td><Link to={taskPath(a.task)}>{a.repo.split("/")[1]}#{a.number}</Link> <span className="muted ellipsis">{a.title}</span></td>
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
