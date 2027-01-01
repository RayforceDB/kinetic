import { memo, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AtSign, BookmarkCheck, Check, Clock, Clock3, Coins, CornerDownRight, EyeOff, HelpCircle, Image as ImageIcon, MessageSquareReply, NotebookPen, ShieldQuestion, ThumbsUp, Gavel, Reply, X, Undo2, type LucideIcon } from "lucide-react";
import { BRANDS } from "../../web/src/site/brands";
import { KindIcon, StateIcon } from "./icons";
import { call, dismiss, HubError, usePick } from "./hub";
import { ago, avatar, cost, githubItem, roomTitle, speakerOf, tokens, num } from "./format";
import { parse, plain, type Block, type Inline } from "./markdown";
import { go, personPath, roomPath, taskPath } from "./route";
import type { Card, From, Message, Waiting } from "./types";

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

/** Who said something: a person, an agent on a task, the lead (its token's name beside it, its GitHub
 *  avatar when its message recorded one), an operator's token, or the hub (speakerOf). */
export function Speaker({ from, compact = false, plain = false }: { from: From; compact?: boolean; plain?: boolean }) {
  const leadWho = usePick((s) => s.leadWho);
  const said = speakerOf(from);
  // The lead token's messages from before its GitHub login was set carry none: the same token's login now, so
  // one lead keeps one face. A login recorded when it posted stays as it was.
  const v = said.kind === "lead" && !said.github && said.name && leadWho.github && leadWho.name === said.name ? { ...said, github: leadWho.github } : said;
  // Inside a link of its own: no links in it.
  if (plain && (v.kind === "agent" || v.kind === "person")) return <span className="who">@{v.login ?? "agent"}</span>;
  if (v.kind === "agent")
    return (
      <span className="who who-agent">
        {v.login ? <Avatar login={v.login} size={compact ? 18 : 24} /> : <span className="av av-x">A</span>}
        <span>
          {v.login ? <Link to={personPath(v.login)}>@{v.login}</Link> : "An agent"}
          <span className="who-sub">'s agent{v.task ? <> on <Link to={taskPath(v.task)}>#{v.task}</Link></> : null}</span>
        </span>
      </span>
    );
  if (v.kind === "person")
    return (
      <span className="who who-person">
        <Avatar login={from.login ?? "?"} size={compact ? 18 : 24} />
        <Link to={personPath(from.login ?? "")}>@{from.login}</Link>
      </span>
    );
  if (v.kind === "advisor")
    return (
      <span className="who who-brain">
        <span className="av av-brain" aria-hidden="true">A</span>
        <span>advisor{v.name ? <span className="who-sub"> ({v.name})</span> : null}</span>
      </span>
    );
  if (v.kind === "operator")
    return (
      <span className="who who-brain who-operator">
        <span className="av av-brain" aria-hidden="true">K</span>
        <span>operator{v.name ? <span className="who-sub"> ({v.name})</span> : null}</span>
      </span>
    );
  return (
    <span className="who who-brain">
      {v.kind === "lead" && v.github ? <LeadAvatar key={v.github} login={v.github} size={compact ? 18 : 24} /> : <span className="av av-brain" aria-hidden="true">K</span>}
      {v.kind === "hub" ? <span>hub</span> : <span>lead{v.name ? <span className="who-sub"> ({v.name})</span> : null}</span>}
    </span>
  );
}

/** The lead's GitHub avatar, or the K mark when the image does not load. Not a link: the login is no address. */
function LeadAvatar({ login, size }: { login: string; size: number }) {
  const [broken, setBroken] = useState(false);
  if (broken) return <span className="av av-brain" aria-hidden="true">K</span>;
  return <img className="av av-lead" src={avatar(login)} alt="" width={size} height={size} loading="lazy" decoding="async" onError={() => setBroken(true)} />;
}

/** A picture the hub keeps (attachments.ts), as a message holds it: ![image WxH](ORIGIN/f/NAME). */
export const PICTURE = /!\[([^\]\n]{0,200})\]\(((?:https?:\/\/[A-Za-z0-9.:-]{1,253})?\/f\/[A-Za-z0-9_-]{22}\.(?:png|jpg|gif|webp))\)/g;

/** A message's text in one line of a preview or a quote: without its marks, its pictures as [picture]. */
export const plainText = plain;

/** A message's Markdown (markdown.ts), with its mentions, its pictures and links to what it names. me: whose name stands
 * out; room: whose #12 is meant. */
export const Rich = memo(function Rich({ text, me, room }: { text: string; me?: string; room?: string }) {
  const repo = room && /^#([^/]+\/[^/]+)\/\d+$/.exec(room)?.[1];
  return <div className="md"><Blocks b={parse(text, { origin: location.origin, ...repo ? { repo } : {} })} me={me} /></div>;
});

function Blocks({ b, me, tight }: { b: Block[]; me?: string; tight?: boolean }) {
  return <>{b.map((x, i) => {
    switch (x.t) {
      case "p": return tight && b.length === 1 ? <Inlines key={i} c={x.c} me={me} /> : <p key={i}><Inlines c={x.c} me={me} /></p>;
      // Below the page's own headings, whatever level the writer took.
      case "h": return <p key={i} role="heading" aria-level={Math.min(6, x.level! + 3)} className={`md-h md-h${Math.min(3, x.level!)}`}><Inlines c={x.c} me={me} /></p>;
      case "hr": return <hr key={i} />;
      case "quote": return <blockquote key={i}><Blocks b={x.b} me={me} /></blockquote>;
      case "code": return <Code key={i} lang={x.lang} s={x.s} />;
      case "list": {
        const items = x.items.map((it, k) => (
          <li key={k} className={it.done === null ? undefined : "md-task"}>
            {it.done !== null && <span className={`md-box${it.done ? " on" : ""}`} role="img" aria-label={it.done ? "Done" : "Not done"}>{it.done && <Check aria-hidden="true" />}</span>}
            {it.done !== null ? <div><Blocks b={it.b} me={me} tight /></div> : <Blocks b={it.b} me={me} tight />}
          </li>
        ));
        return x.start === null ? <ul key={i}>{items}</ul> : <ol key={i} start={x.start}>{items}</ol>;
      }
      case "table": return (
        <div key={i} className="md-table" tabIndex={0} role="region" aria-label="Table">
          <table>
            <thead><tr>{x.head.map((c, k) => <th key={k} className={x.align[k] ? `al-${x.align[k]}` : undefined}><Inlines c={c} me={me} /></th>)}</tr></thead>
            <tbody>{x.rows.map((r, n) => <tr key={n}>{r.map((c, k) => <td key={k} className={x.align[k] ? `al-${x.align[k]}` : undefined}><Inlines c={c} me={me} /></td>)}</tr>)}</tbody>
          </table>
        </div>
      );
    }
  })}</>;
}
function Inlines({ c, me }: { c: Inline[]; me?: string }) {
  return <>{c.map((x, i) => {
    switch (x.t) {
      case "text": return <Mentions key={i} text={x.s} me={me} />;
      case "code": return <code key={i}>{x.s}</code>;
      case "b": return <strong key={i}><Inlines c={x.c} me={me} /></strong>;
      case "i": return <em key={i}><Inlines c={x.c} me={me} /></em>;
      case "s": return <del key={i}><Inlines c={x.c} me={me} /></del>;
      case "a": return <a key={i} href={x.href} title={x.href} target="_blank" rel="noopener noreferrer"><Inlines c={x.c} me={me} /></a>;
      case "ref": return <Link key={i} className="md-ref" to={roomPath(x.room)}>{x.s}</Link>;
      case "pic": return x.own ? <Picture key={i} src={x.src} width={x.w} height={x.h} />
        : <a key={i} className="md-far" href={x.src} title={x.src} target="_blank" rel="noopener noreferrer"><ImageIcon aria-hidden="true" />{x.alt || "Picture"}</a>;
    }
  })}</>;
}
/** A block of code, with a button that copies it; a diff has its lines coloured. */
function Code({ s, lang }: { s: string; lang: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => void navigator.clipboard?.writeText(s).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }, () => {});
  return (
    <div className="md-code">
      <div className="md-code-top"><span>{lang}</span><button type="button" onClick={copy}>{copied ? "Copied" : "Copy"}</button></div>
      <pre tabIndex={0}><code>{lang === "diff" || lang === "patch"
        ? s.split("\n").map((l, i) => <span key={i} className={/^\+(?!\+\+)/.test(l) ? "ins" : /^-(?!--)/.test(l) ? "del" : /^@@/.test(l) ? "at" : undefined}>{l}{"\n"}</span>)
        : s}</code></pre>
    </div>
  );
}

/** A picture in a message: as large as it is up to the column's width, never stretched; opened whole on a click. */
function Picture({ src, width, height }: { src: string; width?: number; height?: number }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    addEventListener("keydown", esc);
    return () => removeEventListener("keydown", esc);
  }, [open]);
  return (
    <>
      <button type="button" className="msg-pic" onClick={() => setOpen(true)} aria-label="Open the picture whole">
        <img src={src} alt="" loading="lazy" decoding="async" {...width && height ? { width, height } : {}} />
      </button>
      {/* On the page itself: a message's animation makes it the box a fixed element is placed in. */}
      {open && createPortal(
        <div className="pic-view" role="dialog" aria-label="Picture" onClick={() => setOpen(false)}>
          <img src={src} alt="" />
          <a className="pic-full" href={src} target="_blank" rel="noopener" onClick={(e) => e.stopPropagation()}>Open in a new tab</a>
        </div>, document.body)}
    </>
  );
}

/** Text with @mentions picked out; @agent:12 links to the task, @login to the person. */
export function Mentions({ text, me }: { text: string; me?: string }) {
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
      ) : ["lead", "brain", "advisor", "operators", "maintainers"].includes(who.toLowerCase()) ? (
        <span key={m.index} className={`mention ${mine ? "me" : ""}`}>@{who}</span>
      ) : (
        <Link key={m.index} className={`mention ${mine ? "me" : ""}`} to={personPath(who)}>@{who}</Link>
      ),
    );
    last = m.index! + m[0].length;
  }
  parts.push(text.slice(last));
  return <>{parts}</>;
}

const KIND_ICON: Record<string, LucideIcon> = { question: HelpCircle, answer: MessageSquareReply, note: NotebookPen, "approval.request": ShieldQuestion, "approval.reply": Gavel, decision: BookmarkCheck };
/** A role, in a quiet hue of its own (the same name, the same hue, everywhere). */
export function RoleTag({ role }: { role: string }) {
  let h = 0;
  for (const ch of role) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return <span className="tag role-tag" style={{ ["--h" as string]: String(h) }}>{role}</span>;
}
const KIND_LABEL: Record<string, string> = { question: "Question", answer: "Answer", note: "Note", "approval.request": "Asks for approval", "approval.reply": "Approval answer", decision: "Decision" };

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

/** A question's choices: one click answers with one (the recommended one marked); "Other answer..." writes
 * one of your own in place, when other is set. picked: the question is answered (with that choice, if any):
 * the options are shown, not offered. */
export function Choices({ m, other = false, picked, onDone, after }: { m: Pick<Message, "seq" | "room" | "options" | "derived">; other?: boolean; picked?: string | null; onDone?: () => void; after?: ReactNode }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [writing, setWriting] = useState(false);
  const [text, setText] = useState("");
  if (!m.options?.length) return null;
  const answered = picked !== undefined;
  const send = async (key: string, params: { choice?: string; text?: string }) => {
    setBusy(key);
    setError("");
    try {
      await call("room.post", { room: m.room, kind: "answer", reply_to: m.seq, ...params });
      setWriting(false);
      setText("");
      onDone?.();
    } catch (e) {
      setError(e instanceof HubError ? e.message : "Could not reach the hub");
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className={`choices ${answered ? "answered" : ""}`}>
      <div className="choice-list" role="group" aria-label={answered ? "The options" : "Answer with one click"}>
        {m.options.map((o) => {
          const chosen = answered && !!picked && picked.toLowerCase() === o.label.toLowerCase();
          const body = (
            <>
              <span className="choice-label">
                {chosen && <Check aria-hidden="true" />}
                {o.recommended && !chosen && <ThumbsUp aria-hidden="true" className="rec-icon" />}
                {busy === o.label ? "Answering..." : o.label}
                {o.recommended && <span className="tag rec">Recommended</span>}
              </span>
              {o.detail && <span className="choice-detail">{o.detail}</span>}
            </>
          );
          const cls = `choice ${o.recommended ? "is-rec" : ""} ${chosen ? "is-chosen" : ""}`;
          return answered
            ? <div key={o.label} className={cls}>{body}</div>
            : <button key={o.label} type="button" className={cls} disabled={busy !== null} onClick={() => void send(o.label, { choice: o.label })}>{body}</button>;
        })}
      </div>
      {(m.derived || (!answered && !m.options.some((o) => o.recommended))) && <p className="choice-hint">
        {m.derived ? "Options read from the message." : ""}{m.derived && !m.options.some((o) => o.recommended) ? " " : ""}
        {!m.options.some((o) => o.recommended) ? "The asker did not mark one as recommended." : ""}</p>}
      {!answered && other && (writing ? (
        <form className="choice-other" onSubmit={(e) => { e.preventDefault(); if (text.trim()) void send("other", { text: text.trim() }); }}>
          <label className="sr-only" htmlFor={`other-${m.seq}`}>Your answer</label>
          <textarea id={`other-${m.seq}`} rows={2} maxLength={16000} value={text} autoFocus placeholder="Your answer, in your own words"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && text.trim()) { e.preventDefault(); void send("other", { text: text.trim() }); } if (e.key === "Escape") setWriting(false); }} />
          <div className="choice-other-actions">
            <button type="submit" className="btn small primary" disabled={busy !== null || !text.trim()}>{busy === "other" ? "Answering..." : "Answer"}</button>
            <button type="button" className="btn small" onClick={() => setWriting(false)}>Cancel</button>
          </div>
        </form>
      ) : (
        <button type="button" className="btn small choice-more" disabled={busy !== null} onClick={() => setWriting(true)}>Other answer…</button>
      ))}
      {after}
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}

/** One message in a room, styled by its kind. In an item's room, about: the task it belongs to (role and number). */
export function MessageItem({ m, anchor = true, decided, canDecide, replyTo, answer, onAnswer, status, about }: { m: Message; anchor?: boolean; decided?: Message; canDecide?: boolean; replyTo?: Message; answer?: Message; onAnswer?: (m: Message) => void; status?: ReactNode; about?: ReactNode }) {
  const me = usePick((s) => s.session.user?.login);
  const kind = m.kind;
  return (
    <li className={`msg k-${kind.replace(".", "-")} ${m.from.kind === "agent" ? "from-agent" : ""} ${m.reply_to !== undefined ? "is-reply" : ""}`} id={anchor ? `m${m.seq}` : undefined}>
      <div className="msg-head">
        <Speaker from={m.from} />
        {m.copy_of !== undefined && <a className="tag" href={`#m${m.copy_of}`}>Automatic copy of answer</a>}
        {kind !== "message" && (() => { const I = KIND_ICON[kind]; return <span className={`kind kind-${kind.replace(".", "-")}`}>{I && <I aria-hidden="true" />}{KIND_LABEL[kind]}</span>; })()}
        {kind === "approval.reply" && m.decision && <span className={`badge ${m.decision === "approve" ? "ok" : "no"}`}>{m.decision === "approve" ? "Approved" : "Denied"}</span>}
        {kind === "answer" && m.choice && <span className="badge ok choice-badge" title="The option picked">Chose {m.choice}</span>}
        {about}
        <time className="msg-time" dateTime={new Date(m.ts).toISOString()} title={new Date(m.ts).toLocaleString()}><Clock3 aria-hidden="true" /><Ago ts={m.ts} /></time>
      </div>
      {replyTo && (
        <a className="msg-reply" href={`#m${replyTo.seq}`}>
          <CornerDownRight aria-hidden="true" />{plainText(replyTo.text).slice(0, 90)}{plainText(replyTo.text).length > 90 ? "…" : ""}
        </a>
      )}
      <div className="msg-text"><Rich text={m.text} me={me} room={m.room} /></div>
      {m.options?.length && (answer || !anchor) ? <Choices m={m} picked={answer?.choice ?? null} />
        : m.options?.length && onAnswer && me ? <Choices m={m} /> : null}
      {kind === "question" && onAnswer && me && (
        <button type="button" className="btn small msg-answer" onClick={() => onAnswer(m)}><Reply aria-hidden="true" />{m.options?.length ? "Answer in your words" : "Answer"}</button>
      )}
      {kind === "approval.request" && (
        decided ? (
          <p className="msg-foot">{decided.decision === "approve" ? "Approved" : "Denied"} by {decided.from.login ? `@${decided.from.login}` : decided.from.kind === "brain" || decided.from.kind === "lead" ? "the operator" : "someone"} <Ago ts={decided.ts} />.</p>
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
        <span className="tcard-ref"><span className={`st-dot st-${c.state}`} title={stateName(c.state)} />{(() => { const I = c.kind === "pr" ? KindIcon.pr : KindIcon.issue; return <I aria-hidden="true" className={`kind-ic k-${c.kind}`} />; })()}{c.repo.split("/")[1]}{num(c.number)}</span>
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

/** A long text folded to its first lines, whole on a click. */
function Long({ text, room }: { text: string; room?: string }) {
  const long = text.length > 420 || text.split("\n").length > 7;
  const [open, setOpen] = useState(false);
  return (
    <>
      <div className={`wait-text${long && !open ? " is-cut" : ""}`}><Rich text={text} room={room} /></div>
      {long && <button type="button" className="link-btn wait-more" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Show less" : "Show all of it"}</button>}
    </>
  );
}

/** Things waiting on the viewer: approvals they decide and questions that mention them. */
const TO: Record<NonNullable<Waiting["to"]>, string> = { you: "for you", operators: "for the operators", maintainers: "for the maintainers" };
/** One entry of "Needs you": decide an approval, answer a question (or pick a choice), or read a mention; dismiss takes it off the list. */
export function WaitingItem({ w }: { w: Waiting }) {
  const task = usePick((s) => (w.task !== null ? s.work.get(w.task) : undefined));
  const [error, setError] = useState("");
  const where = task ? `${task.repo}${num(task.number)} · ${task.title}` : w.repo && w.number ? `${w.repo}#${w.number}` : roomTitle(w.room);
  const label = w.kind === "approval" ? "Approval" : w.kind === "question" ? "Question" : "Mention";
  const I = w.kind === "approval" ? ShieldQuestion : w.kind === "question" ? HelpCircle : AtSign;
  const drop = (later = false) => dismiss(w.request, later).catch((e) => setError(e instanceof HubError ? e.message : "Could not reach the hub"));
  // A question can be put aside for a day (it comes back while nobody answers it) or sent back to whoever asked
  // it, to decide; anything else is dismissed for good.
  const aside = w.kind === "question" ? "Send back to the asker: not yours to decide, or not needed; they decide what follows" : "Dismiss: take it off your list";
  return (
    <li className={`wait wait-${w.kind}`}>
      <div className="wait-head">
        <span className={`kind kind-${w.kind === "approval" ? "approval-request" : "question"}`}><I aria-hidden="true" />{label}{w.to ? ` ${TO[w.to]}` : ""}</span>
        <Link to={`${roomPath(w.room)}#m${w.request}`} className="wait-where">{where}</Link>
        <span className="muted">{ago(w.ts)}</span>
        {w.kind === "question" && <button type="button" className="icon-btn wait-later" onClick={() => void drop(true)} aria-label="Later: put it aside for a day; it comes back while nobody answers it" title="Later: put it aside for a day; it comes back while nobody answers it"><Clock aria-hidden="true" /></button>}
        <button type="button" className="icon-btn wait-dismiss" onClick={() => void drop()} aria-label={aside} title={aside}>{w.kind === "question" ? <Undo2 aria-hidden="true" /> : <EyeOff aria-hidden="true" />}</button>
      </div>
      {w.back !== undefined && <p className="small muted wait-back">Back on your list: you put it aside for later {ago(w.back)}, and nobody has answered it since.</p>}
      <div className="wait-body">
        <Speaker from={w.from} compact />
        <Long text={w.text} room={w.room} />
      </div>
      {w.kind === "approval" ? <Decide request={w.request} room={w.room} />
        : (
          <div className="wait-actions">
            {w.options?.length
              ? <Choices m={{ seq: w.request, room: w.room, options: w.options, derived: w.derived }} other after={<Link className="btn small" to={`${roomPath(w.room)}#m${w.request}`}>Open the room</Link>} />
              : <Link className="btn small" to={`${roomPath(w.room)}#m${w.request}`}>{w.kind === "question" ? "Answer in the room" : "Open the room"}</Link>}
          </div>
        )}
      {error && <p className="error" role="alert">{error}</p>}
    </li>
  );
}

export const itemUrl = (c: Card) => githubItem(c.repo, c.kind, c.number);

// One clock for all times on the page; each is drawn again only when its words change.
const clocks = new Set<() => void>();
let clock: ReturnType<typeof setInterval> | null = null;
function onClock(fn: () => void) {
  clocks.add(fn);
  clock ??= setInterval(() => { for (const c of [...clocks]) c(); }, 20_000);
  return () => {
    clocks.delete(fn);
    if (!clocks.size && clock) { clearInterval(clock); clock = null; }
  };
}
/** "2 min ago", kept true by itself. */
export function Ago({ ts }: { ts: number | null | undefined }) {
  return <>{useSyncExternalStore(onClock, () => ago(ts))}</>;
}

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
