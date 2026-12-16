import { useEffect, useState, type ReactNode } from "react";
import { Check, Clock3, Coins, CornerDownRight, Crown, HelpCircle, MessageSquareReply, NotebookPen, ShieldQuestion, Gavel, Reply, X, type LucideIcon } from "lucide-react";
import { BRANDS } from "../site/brands";
import { KindIcon, StateIcon } from "./icons";
import { call, HubError, useHub } from "./hub";
import { ago, avatar, cost, githubItem, roomTitle, tokens } from "./format";
import { go, personPath, roomPath, taskPath } from "./route";
import type { Card, From, Lead, Message, Waiting } from "./types";

/** A link inside the board: no page load. */
export function Link({ to, children, className, label }: { to: string; children: ReactNode; className?: string; label?: string }) {
  return (
    <a
      href={to}
      className={className}
      aria-label={label}
      onClick={(e) => {
        if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        go(to);
      }}
    >
      {children}
    </a>
  );
}

export function Avatar({ login, size = 24 }: { login: string; size?: number }) {
  const [broken, setBroken] = useState(false);
  if (broken) return <span className="av av-x" data-size={size} aria-hidden="true">{login.slice(0, 1).toUpperCase()}</span>;
  return <img className="av" src={avatar(login)} alt="" width={size} height={size} loading="lazy" decoding="async" onError={() => setBroken(true)} />;
}

/** The lead's picture, with a small crown: the hub owner's image, or its initials when there is none or it does not load. */
export function LeadAvatar({ lead, size = 24 }: { lead: Lead; size?: number }) {
  const [broken, setBroken] = useState<string | null>(null);
  const initials = (lead.name || "L").replace(/[^A-Za-z0-9]/g, "").slice(0, 2).toUpperCase() || "L";
  // A new picture (its URL changes with the image) is tried again.
  const src = lead.avatar && broken !== lead.avatar ? lead.avatar : null;
  return (
    <span className="lead-av" data-size={size} aria-hidden="true">
      {src ? <img className="av" src={src} alt="" width={size} height={size} decoding="async" onError={() => setBroken(src)} />
        : <span className="av av-brain" data-size={size}>{initials}</span>}
      <Crown className="lead-crown" />
    </span>
  );
}

/** The coding agent a task ran with: its mark and name. */
/** A coding agent's mark; withName adds its name, model the model it ran on. */
export function AgentMark({ agent, withName = false, model }: { agent: string | null | undefined; withName?: boolean; model?: string | null }) {
  // Before a node says which agent runs a task: a neutral mark, so lists keep their shape.
  if (!agent)
    return (
      <span className="agent agent-pending" title="the agent is starting">
        <span className="agent-mark agent-x" aria-hidden="true">·</span>
        <span className="sr-only">agent starting</span>
      </span>
    );
  const b = BRANDS[agent];
  return (
    <span className="agent" title={`${b?.title ?? agent}${model ? ` · ${model}` : ""}`}>
      {b ? (
        <svg viewBox="0 0 24 24" aria-hidden="true" className="agent-mark">
          <path d={b.path} fill={`#${b.hex === "FFFFFF" ? "e6e6e6" : b.hex}`} />
        </svg>
      ) : (
        <span className="agent-mark agent-x" aria-hidden="true">{agent.slice(0, 1).toUpperCase()}</span>
      )}
      {withName ? <span>{b?.title ?? agent}</span> : <span className="sr-only">{b?.title ?? agent}</span>}
      {withName && model ? <span className="agent-model">{model}</span> : null}
    </span>
  );
}

const STATE: Record<string, string> = {
  open: "To do", assigned: "In progress", waiting: "Waiting on a person", done: "Done",
  abandoned: "Abandoned", cancelled: "Cancelled", superseded: "Superseded",
};
export const stateName = (s: string) => STATE[s] ?? s;
export function StateBadge({ state }: { state: string }) {
  const I = StateIcon[state];
  return <span className={`badge st-${state}`}>{I && <I aria-hidden="true" />}{stateName(state)}</span>;
}

export function Section({ title, action, children, id, icon: I }: { title: string; action?: ReactNode; children: ReactNode; id?: string; icon?: LucideIcon }) {
  return (
    <section className="section" aria-labelledby={id}>
      <div className="section-head">
        <h2 id={id} className="label">{I && <I aria-hidden="true" />}{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}

/** What fills a view before there is anything to show, and how to get work in. */
export function Empty({ pic = "chat", title, children }: { pic?: string; title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <img className="empty-pic" src={`/img/icon-${pic}-240.webp`} srcSet={`/img/icon-${pic}-240.webp 1x, /img/icon-${pic}-480.webp 2x`} width={96} height={96} alt="" loading="lazy" />
      <div>
        <p className="empty-title">{title}</p>
        {children && <div className="empty-text">{children}</div>}
      </div>
    </div>
  );
}

/** Who sent a message, from its authenticated kind and scope alone, never a name (src/shared/lead.ts, senderOrigin):
 * only scope "brain" is the lead; a message from before hubs set a scope is "unverified", never the lead. */
export type Origin = "lead" | "operator" | "hub" | "rule" | "unverified" | "person" | "agent" | "unknown";
export function origin(from: From): Origin {
  if (from.kind === "agent") return "agent";
  if (from.kind === "person") return "person";
  if (from.kind !== "brain") return "unknown";
  const s = from.scope;
  return s === "brain" ? "lead" : s === "operator" ? "operator" : s === "hub" ? "hub" : s === "rule" ? "rule" : "unverified";
}
/** A sender in a few words, for "answered by" and "approved by". */
export function senderName(from: From, lead: Lead): string {
  switch (origin(from)) {
    case "agent": return `@agent:${from.task}`;
    case "person": return `@${from.login}`;
    case "lead": return lead.name || "the lead";
    case "operator": return "an operator";
    case "hub": return "the hub";
    case "rule": return `the hub (${from.name ?? "a rule"})`;
    case "unverified": return `the hub${from.name ? ` (${from.name})` : ""}`;
    default: return "someone";
  }
}

/** Who said something: a person, an agent on a task, the hub's lead (a token of scope brain: never a person,
 * a token that only has its name, or text), or the hub's side otherwise: an operator, its notes, a rule, or,
 * for a message from before hubs said, the hub without naming the lead. */
export function Speaker({ from, compact = false }: { from: From; compact?: boolean }) {
  const { lead } = useHub();
  if (from.kind === "agent")
    return (
      <span className="who who-agent">
        {from.login ? <Avatar login={from.login} size={compact ? 18 : 24} /> : <span className="av av-x">A</span>}
        <span>
          {from.login ? <Link to={personPath(from.login)}>@{from.login}</Link> : "An agent"}
          <span className="who-sub">'s agent{from.task ? <> on <Link to={taskPath(from.task)}>#{from.task}</Link></> : null}</span>
        </span>
      </span>
    );
  if (from.kind === "person")
    return (
      <span className="who who-person">
        <Avatar login={from.login ?? "?"} size={compact ? 18 : 24} />
        <Link to={personPath(from.login ?? "")}>@{from.login}</Link>
      </span>
    );
  const o = origin(from);
  const hub = o === "lead" ? null : o === "operator" ? `operator${from.name && from.name !== "operator" ? ` (${from.name})` : ""}`
    : o === "hub" ? "hub" : o === "rule" ? `hub (${from.name ?? "rule"})` : `hub${from.name ? ` (${from.name})` : ""}`;
  if (hub !== null)
    return (
      <span className="who who-brain">
        <span className="av av-brain" aria-hidden="true">K</span>
        <span>{hub}</span>
      </span>
    );
  return (
    <span className="who who-brain who-lead" title={`${lead.name || "The lead"}, the ${lead.title}`}>
      <LeadAvatar lead={lead} size={compact ? 18 : 24} />
      <span className="who-name">{lead.name || "lead"}</span>
      <span className="lead-badge">Agent lead</span>
    </span>
  );
}

/** Text with @mentions picked out; @agent:12 links to the task, the lead's name to nobody (it is the lead), and any
 * other @login, brain included (it addresses no lead), to the person of that login, as the hub routes it. */
export function Rich({ text, me }: { text: string; me?: string }) {
  const { lead } = useHub();
  const parts: ReactNode[] = [];
  const re = /(?<![\w@/])@(agent:\d{1,15}|[A-Za-z0-9-]{1,39})(?![\w-])/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index! > last) parts.push(text.slice(last, m.index));
    const who = m[1]!;
    const mine = !!me && who.toLowerCase() === me.toLowerCase();
    parts.push(
      who.startsWith("agent:") ? (
        <Link key={m.index} className="mention" to={taskPath(Number(who.slice(6)))}>@{who}</Link>
      ) : lead.name && who.toLowerCase() === lead.name.toLowerCase() ? (
        <span key={m.index} className="mention mention-lead" title={`${lead.name}, the ${lead.title}`}>@{who}</span>
      ) : (
        <Link key={m.index} className={`mention ${mine ? "me" : ""}`} to={personPath(who)}>@{who}</Link>
      ),
    );
    last = m.index! + m[0].length;
  }
  parts.push(text.slice(last));
  return <>{parts}</>;
}

const KIND_ICON: Record<string, LucideIcon> = { question: HelpCircle, answer: MessageSquareReply, note: NotebookPen, "approval.request": ShieldQuestion, "approval.reply": Gavel };
/** A role, in a quiet hue of its own (the same name, the same hue, everywhere). */
export function RoleTag({ role }: { role: string }) {
  let h = 0;
  for (const ch of role) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return <span className="tag role-tag" style={{ ["--h" as string]: String(h) }}>{role}</span>;
}
const KIND_LABEL: Record<string, string> = { question: "Question", answer: "Answer", note: "Note", "approval.request": "Asks for approval", "approval.reply": "Decision" };

/** Approve or deny an agent's request, in place. */
export function Decide({ request, room, onDone }: { request: number; room: string; onDone?: () => void }) {
  const [busy, setBusy] = useState<"" | "approve" | "deny">("");
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const decide = async (decision: "approve" | "deny") => {
    setBusy(decision);
    setError("");
    try {
      await call("room.post", { room, kind: "approval.reply", reply_to: request, decision, text: note.trim() || (decision === "approve" ? "Approved." : "Denied.") });
      onDone?.();
    } catch (e) {
      setError(e instanceof HubError ? e.message : "Could not reach the hub");
    } finally {
      setBusy("");
    }
  };
  return (
    <div className="decide">
      <label className="sr-only" htmlFor={`note-${request}`}>A note for the agent (optional)</label>
      <input id={`note-${request}`} className="decide-note" placeholder="A note for the agent (optional)" value={note} onChange={(e) => setNote(e.target.value)} maxLength={2000} />
      <button type="button" className="btn primary" disabled={!!busy} onClick={() => decide("approve")}><Check aria-hidden="true" />{busy === "approve" ? "Approving..." : "Approve"}</button>
      <button type="button" className="btn" disabled={!!busy} onClick={() => decide("deny")}><X aria-hidden="true" />{busy === "deny" ? "Denying..." : "Deny"}</button>
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}

/** One message in a room, styled by its kind. */
export function MessageItem({ m, decided, canDecide, replyTo, onAnswer, status }: { m: Message; decided?: Message; canDecide?: boolean; replyTo?: Message; onAnswer?: (m: Message) => void; status?: ReactNode }) {
  const hub = useHub(), me = hub.session.user?.login, lead = hub.lead;
  const kind = m.kind;
  return (
    <li className={`msg k-${kind.replace(".", "-")} ${m.from.kind === "agent" ? "from-agent" : ""} ${m.reply_to !== undefined ? "is-reply" : ""}`} id={`m${m.seq}`}>
      <div className="msg-head">
        <Speaker from={m.from} />
        {kind !== "message" && (() => { const I = KIND_ICON[kind]; return <span className={`kind kind-${kind.replace(".", "-")}`}>{I && <I aria-hidden="true" />}{KIND_LABEL[kind]}</span>; })()}
        {kind === "approval.reply" && m.decision && <span className={`badge ${m.decision === "approve" ? "ok" : "no"}`}>{m.decision === "approve" ? "Approved" : "Denied"}</span>}
        <time className="msg-time" dateTime={new Date(m.ts).toISOString()} title={new Date(m.ts).toLocaleString()}><Clock3 aria-hidden="true" />{ago(m.ts)}</time>
      </div>
      {replyTo && (
        <a className="msg-reply" href={`#m${replyTo.seq}`}>
          <CornerDownRight aria-hidden="true" />{replyTo.text.slice(0, 90)}{replyTo.text.length > 90 ? "…" : ""}
        </a>
      )}
      <div className="msg-text"><Rich text={m.text} me={me} /></div>
      {kind === "question" && onAnswer && me && (
        <button type="button" className="btn small msg-answer" onClick={() => onAnswer(m)}><Reply aria-hidden="true" />Answer</button>
      )}
      {kind === "approval.request" && (
        decided ? (
          <p className="msg-foot">{decided.decision === "approve" ? "Approved" : "Denied"} by {senderName(decided.from, lead)} {ago(decided.ts)}.</p>
        ) : canDecide ? (
          <Decide request={m.seq} room={m.room} />
        ) : (
          <p className="msg-foot waiting-note">Waiting for a maintainer of the project or an operator to approve or deny.</p>
        )
      )}
      {status}
    </li>
  );
}

/** A task as a card on the board. */
export function TaskCard({ c, children, compact = false }: { c: Card; children?: ReactNode; compact?: boolean }) {
  const pulse = c.state === "assigned";
  return (
    <article className={`tcard col-${c.column}`}>
      <div className="tcard-top">
        <span className="tcard-ref"><span className={`st-dot st-${c.state}`} title={stateName(c.state)} />{(() => { const I = c.kind === "pr" ? KindIcon.pr : KindIcon.issue; return <I aria-hidden="true" className={`kind-ic k-${c.kind}`} />; })()}{c.repo.split("/")[1]}#{c.number}</span>
        <RoleTag role={c.role} />
        {c.handoffs > 0 && <span className="tag hand" title="Times an agent stopped and another continued">{c.handoffs} handoff{c.handoffs === 1 ? "" : "s"}</span>}
        {c.stale_at ? <span className="tag stale" title="The pull request moved to a newer head after this was done for it">stale</span> : null}
      </div>
      <h3 className="tcard-title"><Link to={taskPath(c.id)}>{c.title}</Link></h3>
      {!compact && (
        <div className="tcard-foot">
          {c.live ? (
            <span className={`working ${pulse ? "live" : ""}`}>
              {pulse && <span className="dot" aria-hidden="true" />}
              <AgentMark agent={c.live.agent} model={c.live.model} />
              {c.live.login ? <>@{c.live.login}</> : "an agent"}
              {c.state === "waiting" && <span className="muted"> · waiting on a person</span>}
            </span>
          ) : c.contributors.length ? (
            <span className="working">{c.agents.map((a) => <AgentMark key={a} agent={a} />)}{c.contributors.map((l) => "@" + l).join(", ")}</span>
          ) : (
            <span className="muted">{c.state === "open" ? "Waiting for a free agent" : stateName(c.state)}</span>
          )}
          {(c.usage.input_tokens + c.usage.output_tokens > 0) && <span className="muted mono meta"><Coins aria-hidden="true" />{tokens(c.usage.input_tokens + c.usage.output_tokens)} · {cost(c.usage.cost_usd)}</span>}
        </div>
      )}
      {children}
    </article>
  );
}

/** Things waiting on the viewer: approvals they decide and questions that mention them. */
export function WaitingItem({ w }: { w: Waiting }) {
  const { work } = useHub();
  const task = w.task !== null ? work.get(w.task) : undefined;
  return (
    <li className={`wait wait-${w.kind}`}>
      <div className="wait-head">
        <span className={`kind kind-${w.kind === "approval" ? "approval-request" : "question"}`}>{w.kind === "approval" ? "Approval" : "Question for you"}</span>
        <Link to={w.task !== null ? taskPath(w.task) : roomPath(w.room)} className="wait-where">
          {task ? `${task.repo}#${task.number} · ${task.title}` : roomTitle(w.room)}
        </Link>
        <span className="muted">{ago(w.ts)}</span>
      </div>
      <div className="wait-body">
        <Speaker from={w.from} compact />
        <p className="wait-text"><Rich text={w.text} /></p>
      </div>
      {w.kind === "approval" ? <Decide request={w.request} room={w.room} /> : <Link className="btn small" to={`${roomPath(w.room)}#m${w.request}`}>Answer in the room</Link>}
    </li>
  );
}

export const itemUrl = (c: Card) => githubItem(c.repo, c.kind, c.number);

/** Re-renders every so often, so "2 min ago" stays true. */
export function useTick(ms = 30000) {
  const [, set] = useState(0);
  useEffect(() => {
    const t = setInterval(() => set((n) => n + 1), ms);
    return () => clearInterval(t);
  }, [ms]);
}

/** GitHub's mark, for "Sign in with GitHub" and links to GitHub. */
export function GithubMark() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="gh">
      <path fill="currentColor" d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
    </svg>
  );
}
