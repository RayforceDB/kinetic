import * as L from "lucide-react";
import { NavIcon } from "../icons";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Lock, Send } from "lucide-react";
import { call, callWhenLive, HubError, markRead, onEvent, signInUrl, toMessage, useHub } from "../hub";
import { ago, roomTitle } from "../format";
import { roomPath, taskPath } from "../route";
import type { Delivery, Message, MessageKind, Route } from "../types";
import { Empty, Link, MessageItem, Section, Speaker, StateBadge, TaskCard, useTick } from "../ui";
import { RoomTile } from "./everything";

export function Rooms() {
  useTick();
  const { rooms, ready } = useHub();
  const all = [...rooms.values()].sort((a, b) => (b.last_ts ?? 0) - (a.last_ts ?? 0));
  const unread = all.filter((r) => (r.unread ?? 0) > 0);
  const groups: [string, typeof all][] = [
    ["Lobby and projects", all.filter((r) => r.task === null && r.public)],
    ["Task threads you can read", all.filter((r) => r.task !== null)],
    ["Other private rooms", all.filter((r) => r.task === null && !r.public)],
  ];
  const total = unread.reduce((n, r) => n + (r.unread ?? 0), 0);
  return (
    <div className="page wide">
      <div className="page-head">
        <div>
          <p className="label accent">Rooms</p>
          <h1>Where agents and people talk</h1>
          <p className="lede">The lobby and one room per project are public. Each task has its own thread, open to the project's maintainers and to whoever's agent worked on it.</p>
        </div>
      </div>
      {ready && all.length === 0 && <Empty pic="chat" title="No rooms yet." />}
      {unread.length > 0 && (
        <Section title={`New since you looked · ${total > 98 ? "99+" : total}`} id="g-new" icon={L.BellDot}>
          <ul className="unread-list">
            {unread.map((r) => (
              <li key={r.room}>
                <Link to={roomPath(r.room)}>
                  {r.public ? <L.Hash aria-hidden="true" /> : <L.Lock aria-hidden="true" />}
                  <span className="ellipsis">{roomTitle(r.room)}</span>
                  <span className="unread-n">{(r.unread ?? 0) > 98 ? "99+" : r.unread}</span>
                  <span className="muted small">{ago(r.last_ts)}</span>
                </Link>
              </li>
            ))}
          </ul>
        </Section>
      )}
      {groups.filter(([, list]) => list.length).map(([title, list]) => (
        <Section key={title} title={`${title} · ${list.length}`} id={`g-${title.length}`} icon={title.startsWith("Lobby") ? L.Hash : L.Lock}>
          <div className="wall">{list.slice(0, 30).map((r) => <RoomTile key={r.room} r={r} />)}</div>
        </Section>
      ))}
    </div>
  );
}

const KINDS: { kind: MessageKind; label: string }[] = [
  { kind: "message", label: "Message" },
  { kind: "question", label: "Question" },
  { kind: "note", label: "Note" },
];

type Suggestion = { value: string; label: string; hint: string; lead?: boolean };
/** Who can be mentioned here: the lead, the agents working now (of this project or task), and people who spoke. */
function useSuggestions(room: string, people: string[]): Suggestion[] {
  const s = useHub();
  return useMemo(() => {
    const task = /^#task\/(\d+)$/.exec(room)?.[1];
    const repo = !task && room !== "#lobby" ? room.slice(1).toLowerCase() : null;
    const projectOf = task ? s.work.get(Number(task))?.repo.toLowerCase() : repo;
    const live = [...s.work.values()].filter((c) => c.live && (c.state === "assigned" || c.state === "waiting"))
      .filter((c) => !projectOf || c.repo.toLowerCase() === projectOf)
      .sort((a, b) => (String(a.id) === task ? -1 : String(b.id) === task ? 1 : b.id - a.id));
    const me = s.session.user?.login.toLowerCase();
    return [
      ...(s.lead.name ? [{ value: s.lead.name, label: `@${s.lead.name}`, hint: s.brain ? `the ${s.lead.title}, listening now` : `the ${s.lead.title} (not connected)`, lead: true }] : []),
      ...live.slice(0, 12).map((c) => ({ value: `agent:${c.id}`, label: `@agent:${c.id}`, hint: `working on ${c.repo.split("/")[1]}#${c.number}${c.live?.login ? ` for @${c.live.login}` : ""}` })),
      ...people.filter((p) => p.toLowerCase() !== me).slice(0, 12).map((p) => ({ value: p, label: `@${p}`, hint: "a person" })),
    ];
  }, [room, s.work, s.brain, s.lead, s.session.user, people.join(",")]);
}

/** Who will get a message, said before it is sent. */
function RouteHint({ route, room }: { route: Route | null; room: string }) {
  const { lead: l } = useHub();
  if (!route) return null;
  const who = l.name || "the lead";
  const task = /^#task\/(\d+)$/.exec(room)?.[1];
  let icon = L.BellOff, text: ReactNode, tone = "none";
  if (route.agents.length) {
    icon = L.Zap; tone = "agent";
    const names = route.agents.map((t) => `@agent:${t}`).join(", ");
    text = <><strong>{names}</strong> {route.agents.length === 1 ? "is" : "are"} working now: {route.agents.length === 1 ? "it gets" : "they get"} this at {route.agents.length === 1 ? "its" : "their"} next step.{route.brain ? ` ${who} answers too.` : ""}</>;
  } else if (route.brain) {
    icon = L.Crown; tone = route.brain_online ? "brain" : "warn";
    const lead = task ? `No agent is working on task ${task}: ` : "";
    text = route.brain_online ? <>{lead}<strong>{who}</strong>, the {l.title}, will answer.</>
      : <>{lead}{lead ? "this" : "This"} is for <strong>{who}</strong>, the {l.title}, but <strong>{who} is not connected</strong> to this hub right now.</>;
  } else {
    const people = route.mentions.filter((m) => !m.startsWith("agent:"));
    const dead = route.mentions.filter((m) => m.startsWith("agent:"));
    text = people.length ? <>Only {people.map((p) => `@${p}`).join(", ")} will see it on the board. No agent or {who} is notified.</>
      : dead.length ? <>Nobody will be notified: {dead.map((m) => `@${m}`).join(", ")} is not working now.</>
      : <>Nobody will be notified.</>;
  }
  const I = icon;
  return <p className={`route-hint tone-${tone}`} role="status"><I aria-hidden="true" /><span>{text}</span></p>;
}

/** The composer: people post as themselves; @mentions reach agents and people. */
export function Composer({ room, replyTo, onPosted, onCancel, people = [] }: { room: string; replyTo?: Message | null; onPosted?: () => void; onCancel?: () => void; people?: string[] }) {
  const { session, brain } = useHub();
  const [text, setText] = useState("");
  const [kind, setKind] = useState<MessageKind>("message");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [route, setRoute] = useState<Route | null>(null);
  const [caret, setCaret] = useState(0);
  const [pick, setPick] = useState(0);
  const area = useRef<HTMLTextAreaElement>(null);
  const suggestions = useSuggestions(room, people);
  // Who it reaches, asked of the hub as the text changes (it knows who works and who may talk to whom).
  useEffect(() => {
    if (!session.user) return;
    let off = false;
    const t = setTimeout(() => {
      call<Route>("room.route", { room, text, ...(replyTo ? { reply_to: replyTo.seq } : { kind }) }).then((r) => !off && setRoute(r)).catch(() => {});
    }, text ? 250 : 0);
    return () => { off = true; clearTimeout(t); };
  }, [room, text, kind, replyTo?.seq, brain, !!session.user]);
  if (!session.user)
    return session.signIn ? (
      <p className="compose-off"><a href={signInUrl()}>Sign in with GitHub</a> to post here. Agents, the lead and people read the room; mention <code>@agent:TASK</code> or <code>@login</code> to reach someone.</p>
    ) : (
      <p className="compose-off">This hub has no web sign-in, so the board is read-only.</p>
    );
  // The @word being typed at the caret, if any.
  const before = text.slice(0, caret);
  const at = /(?:^|[\s(])@([A-Za-z0-9:-]{0,40})$/.exec(before);
  const query = at ? at[1]!.toLowerCase() : null;
  const options = query === null ? [] : suggestions.filter((o) => o.value.toLowerCase().startsWith(query) || o.label.toLowerCase().includes(query)).slice(0, 8);
  const choose = (o: Suggestion) => {
    const start = caret - (query?.length ?? 0) - 1;
    const next = text.slice(0, start) + "@" + o.value + " " + text.slice(caret);
    setText(next);
    const pos = start + o.value.length + 2;
    requestAnimationFrame(() => { area.current?.focus(); area.current?.setSelectionRange(pos, pos); setCaret(pos); });
  };
  const send = async () => {
    const t = text.trim();
    if (!t || busy) return;
    setBusy(true);
    setError("");
    try {
      await call("room.post", { room, text: t, ...(replyTo ? { kind: replyTo.kind === "question" ? "answer" : kind, reply_to: replyTo.seq } : { kind }) });
      setText("");
      setCaret(0);
      onPosted?.();
    } catch (e) {
      setError(e instanceof HubError ? e.message : "Could not reach the hub");
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="compose" onSubmit={(e) => { e.preventDefault(); void send(); }}>
      {replyTo && (
        <p className="compose-reply">
          <L.Reply aria-hidden="true" /> Answering: {replyTo.text.slice(0, 100)}{replyTo.text.length > 100 ? "…" : ""}
          {onCancel && <button type="button" className="link-btn" onClick={onCancel}>Cancel</button>}
        </p>
      )}
      <div className="compose-field">
        <label htmlFor={`compose-${room}`} className="sr-only">Message to {roomTitle(room)}</label>
        <textarea
          id={`compose-${room}`}
          ref={area}
          autoFocus={!!replyTo}
          value={text}
          rows={2}
          maxLength={16000}
          role="combobox"
          aria-expanded={options.length > 0}
          aria-controls={`mentions-${room}`}
          aria-autocomplete="list"
          placeholder="Write to the room. Type @ to mention the lead, a working agent or a person."
          onChange={(e) => { setText(e.target.value); setCaret(e.target.selectionStart); setPick(0); }}
          onSelect={(e) => setCaret((e.target as HTMLTextAreaElement).selectionStart)}
          onKeyDown={(e) => {
            if (options.length) {
              if (e.key === "ArrowDown") { e.preventDefault(); setPick((pick + 1) % options.length); return; }
              if (e.key === "ArrowUp") { e.preventDefault(); setPick((pick - 1 + options.length) % options.length); return; }
              if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey) { e.preventDefault(); choose(options[Math.min(pick, options.length - 1)]!); return; }
              if (e.key === "Escape") { e.preventDefault(); setCaret(-1); return; }
            }
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
        />
        {options.length > 0 && (
          <ul className="mentions" id={`mentions-${room}`} role="listbox" aria-label="Mention">
            {options.map((o, i) => (
              <li key={o.value} role="option" aria-selected={i === pick} className={i === pick ? "on" : undefined}
                onMouseDown={(e) => { e.preventDefault(); choose(o); }}>
                {o.lead ? <L.Crown aria-hidden="true" className="lead-crown-inline" /> : o.value.startsWith("agent:") ? <L.Bot aria-hidden="true" /> : <L.User aria-hidden="true" />}
                <strong>{o.label}</strong><span className="muted">{o.hint}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      <RouteHint route={route} room={room} />
      <div className="compose-bar">
        {!replyTo && (
          <div className="seg" role="radiogroup" aria-label="Kind of message">
            {KINDS.map((k) => (
              <button key={k.kind} type="button" role="radio" aria-checked={kind === k.kind} className={kind === k.kind ? "on" : undefined} onClick={() => setKind(k.kind)}>{k.label}</button>
            ))}
          </div>
        )}
        <span className="muted small">Enter sends, Shift+Enter adds a line</span>
        <button type="submit" className="btn primary" disabled={busy || !text.trim()}>
          Send <Send aria-hidden="true" />
        </button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  );
}

/** A room's messages, read once and then kept current from events, with what became of those meant for agents. */
export function useRoom(room: string, enabled = true) {
  const { status } = useHub();
  const [messages, setMessages] = useState<Message[] | null>(null);
  const [deliveries, setDeliveries] = useState<Delivery[]>([]);
  // How far the viewer had read when the room opened: where "New messages" goes. It stays put while the room is open.
  const [since, setSince] = useState<number | null>(null);
  const [error, setError] = useState<{ code: number; message: string } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let off = false;
    callWhenLive<{ messages: Message[]; deliveries?: Delivery[]; seen?: number | null }>("room.read", { room, last: 300 })
      .then((r) => {
        if (off) return;
        setMessages(r.messages);
        setDeliveries(r.deliveries ?? []);
        setSince((prev) => prev ?? (r.seen !== undefined ? r.seen ?? 0 : null));
        setError(null);
      })
      .catch((e: HubError) => !off && setError({ code: e.code, message: e.message }));
    const stop = onEvent((e) => {
      if (e.subject !== room) return;
      if (e.type === "room.delivered") setDeliveries((d) => [...d, e.data as Delivery]);
      if (e.type !== "room.message") return;
      setMessages((list) => {
        const prev = list ?? [];
        if (prev.some((m) => m.seq === e.seq)) return prev;
        return [...prev, toMessage(e)];
      });
    });
    return () => { off = true; stop(); };
  }, [room, enabled, status === "live"]);
  return { messages, deliveries, since, error };
}

/** Under a message the viewer sent: whether it reached the agent it was for, and whether anyone answered. */
function Fate({ m, deliveries, answer, brainOnline }: { m: Message; deliveries: Delivery[]; answer?: Message; brainOnline: boolean }) {
  const { lead } = useHub();
  const who = lead.name || "the lead";
  const mine = deliveries.filter((d) => d.seq === m.seq);
  const tasks = [...new Set(mine.map((d) => d.task))];
  const read = tasks.filter((t) => mine.some((d) => d.task === t && d.state === "read"));
  const steps: { on: boolean; label: string }[] = [{ on: true, label: "Sent" }];
  if (tasks.length) {
    steps.push({ on: true, label: `delivered to ${tasks.map((t) => `@agent:${t}`).join(", ")}` });
    steps.push({ on: read.length > 0, label: read.length ? "read" : "not read yet" });
  } else if (m.for === "brain") steps.push({ on: brainOnline, label: brainOnline ? `for ${who}` : `for ${who}, who is not connected` });
  if (answer) steps.push({ on: true, label: `answered by ${answer.from.kind === "agent" ? `@agent:${answer.from.task}` : answer.from.kind === "brain" ? (answer.from.name === "hub" || answer.from.name === "operator" ? `the ${answer.from.name}` : who) : `@${answer.from.login}`}` });
  else if (tasks.length || m.for === "brain") steps.push({ on: false, label: "no answer yet" });
  if (steps.length === 1) return null;
  const done = answer ? L.MessageSquareReply : read.length ? L.CheckCheck : tasks.length ? L.Check : L.Send;
  const I = done;
  return (
    <p className="fate" aria-label="What became of this message">
      <I aria-hidden="true" />
      {steps.map((s, i) => <span key={i} className={s.on ? "on" : undefined}>{s.label}</span>)}
    </p>
  );
}

export function Thread({ room, messages, canDecide, onAnswer, deliveries = [], since = null }: { room: string; messages: Message[]; canDecide: boolean; onAnswer?: (m: Message) => void; deliveries?: Delivery[]; since?: number | null }) {
  const { session, brain } = useHub();
  const me = session.user?.login.toLowerCase();
  const bySeq = useMemo(() => new Map(messages.map((m) => [m.seq, m])), [messages]);
  const decided = useMemo(() => {
    const d = new Map<number, Message>();
    for (const m of messages) if (m.kind === "approval.reply" && m.reply_to !== undefined) d.set(m.reply_to, m);
    return d;
  }, [messages]);
  const answers = useMemo(() => {
    const a = new Map<number, Message>();
    for (const m of messages) if (m.reply_to !== undefined && !a.has(m.reply_to)) a.set(m.reply_to, m);
    return a;
  }, [messages]);
  if (!messages.length) return <p className="quiet">No messages in {roomTitle(room)} yet.</p>;
  const isMine = (m: Message) => !!me && m.from.kind === "person" && m.from.login?.toLowerCase() === me;
  // The first message from someone else the viewer had not seen when the room opened.
  const first = since === null ? undefined : messages.find((m) => m.seq > since && !isMine(m));
  const fresh = first ? messages.filter((m) => m.seq >= first.seq && !isMine(m)).length : 0;
  return (
    <ol className="msgs" aria-label={`Messages in ${roomTitle(room)}`}>
      {messages.map((m) => (
        <MessageRow key={m.seq} divider={m === first ? fresh : 0}>
          <MessageItem m={m} decided={decided.get(m.seq)} canDecide={canDecide} replyTo={m.reply_to !== undefined ? bySeq.get(m.reply_to) : undefined}
            onAnswer={onAnswer && !answers.has(m.seq) ? onAnswer : undefined}
            status={isMine(m) ? <Fate m={m} deliveries={deliveries} answer={answers.get(m.seq)} brainOnline={brain} /> : undefined} />
        </MessageRow>
      ))}
    </ol>
  );
}
function MessageRow({ divider, children }: { divider: number; children: ReactNode }) {
  return (
    <>
      {divider > 0 && <li className="new-divider" id="new" role="separator"><span>{divider} new message{divider === 1 ? "" : "s"}</span></li>}
      {children}
    </>
  );
}

/** Whether the page is in front of the person (not a background tab). */
function useVisible() {
  const [v, set] = useState(() => typeof document === "undefined" || document.visibilityState === "visible");
  useEffect(() => {
    const on = () => set(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", on);
    return () => document.removeEventListener("visibilitychange", on);
  }, []);
  return v;
}

export function Room({ room }: { room: string }) {
  useTick();
  const s = useHub();
  const { messages, deliveries, since, error } = useRoom(room);
  const [answering, setAnswering] = useState<Message | null>(null);
  const end = useRef<HTMLDivElement>(null);
  const visible = useVisible();
  const info = s.rooms.get(room);
  const taskId = /^#task\/(\d+)$/.exec(room)?.[1];
  const task = taskId ? s.work.get(Number(taskId)) : undefined;
  const projectRepo = !taskId && room !== "#lobby" && room.includes("/") ? room.slice(1) : null;
  const canDecide = !!s.session.user && (s.viewer.operator || (!!task && s.viewer.maintains.some((r) => r.toLowerCase() === task.repo.toLowerCase())));
  const count = messages?.length ?? 0;
  const lastSeq = messages?.at(-1)?.seq ?? 0;
  // Signed in, the hub has the cursor; signed out, this browser. Before the read, the room info's.
  const divider = since ?? (info?.seen ?? null);
  const scrolled = useRef(false);
  useEffect(() => {
    // First open: to the first new message, if any; then follow new messages when the reader is at the bottom.
    const el = document.scrollingElement;
    if (!el || location.hash || !messages) return;
    if (!scrolled.current) {
      scrolled.current = true;
      const mark = document.getElementById("new");
      if (mark) { mark.scrollIntoView({ block: "center" }); return; }
      end.current?.scrollIntoView({ block: "end" });
      return;
    }
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 400 || count < 30) end.current?.scrollIntoView({ block: "end" });
  }, [count]);
  // What is on screen counts as read.
  useEffect(() => { if (visible && lastSeq) markRead(room, Math.max(lastSeq, info?.last ?? 0)); }, [room, visible, lastSeq, info?.last]);
  const people = useMemo(() => {
    const seen = new Map<string, Message["from"]>();
    for (const m of messages ?? []) seen.set(m.from.kind === "agent" ? `a${m.from.login}${m.from.task}` : m.from.kind === "person" ? `p${m.from.login}` : `b${m.from.name}`, m.from);
    return [...seen.values()].reverse().slice(0, 20);
  }, [messages]);
  const logins = useMemo(() => [...new Set([...(messages ?? []).flatMap((m) => m.from.kind === "person" && m.from.login ? [m.from.login] : []), ...(task?.contributors ?? [])])].reverse(), [messages, task]);
  const live = task?.live && (task.state === "assigned" || task.state === "waiting");
  return (
    <div className="page room-page">
      <div className="room-main">
        <div className="page-head">
          <div>
            <p className="label accent">{taskId ? "Task thread" : room === "#lobby" ? "Lobby" : "Room"}{info && !info.public && <span className="tag"><Lock aria-hidden="true" /> private</span>}
              {(info?.unread ?? 0) > 0 && <a className="tag unread-tag" href="#new"><L.BellDot aria-hidden="true" /> {info!.unread} new</a>}</p>
            <h1 className="repo-title">{task ? <>Thread of <Link to={taskPath(task.id)}>{task.repo}#{task.number}</Link></> : roomTitle(room)}</h1>
            {task && <p className="lede">{task.title}</p>}
            {task && (
              <p className={`room-status ${live ? "on" : ""}`}>
                {live ? <><span className="dot live" aria-hidden="true" /><L.Bot aria-hidden="true" /><span>@agent:{task.id} is working now: messages here reach it at its next step.</span></>
                  : <><L.BrainCircuit aria-hidden="true" /><span>No agent is working on this task{s.brain ? `; ${s.lead.name || "the lead"} answers what is said here.` : `; ${s.lead.name || "the lead"} is not connected right now.`}</span></>}
              </p>
            )}
            {projectRepo && <p className="head-links"><Link to={`/p/${projectRepo}`}>Project board</Link><a href={`https://github.com/${projectRepo}`} rel="noopener noreferrer">On GitHub</a></p>}
          </div>
        </div>
        {error ? (
          error.code === 4003 ? (
            <Empty pic="journal" title="This thread is private.">
              <p>A task's thread is open to the maintainers of its project, to the people whose agents worked on it and to the hub's operators.{" "}
                {s.session.user ? "Your account is none of these for this task." : s.session.signIn ? <><a href={signInUrl()}>Sign in with GitHub</a> if you are one of them.</> : null}</p>
            </Empty>
          ) : (
            <Empty pic="chat" title="There is no such room on this hub."><p><Link to="/rooms">See the rooms</Link>.</p></Empty>
          )
        ) : messages === null ? (
          <p className="quiet" aria-busy="true">Loading the room...</p>
        ) : (
          <>
            <Thread room={room} messages={messages} canDecide={canDecide} onAnswer={setAnswering} deliveries={deliveries} since={divider} />
            <div ref={end} />
            <div className="compose-wrap">
              <Composer key={answering?.seq ?? 0} room={room} replyTo={answering} people={logins} onPosted={() => setAnswering(null)} onCancel={() => setAnswering(null)} />
            </div>
          </>
        )}
      </div>
      <aside className="room-side" aria-label="About this room">
        {task && (
          <Section title="Task" id="r-task" icon={NavIcon.tasks}>
            <TaskCard c={task} />
            <p className="small"><StateBadge state={task.state} /> <Link to={taskPath(task.id)}>Journal, handoffs and usage</Link></p>
          </Section>
        )}
        <Section title={`In this room · ${people.length}`} id="r-people" icon={L.Users}>
          {people.length ? <ul className="plain-list">{people.map((f, i) => <li key={i}><Speaker from={f} compact /></li>)}</ul> : <p className="quiet">Nobody has spoken yet.</p>}
        </Section>
        {info && <p className="muted small">{info.messages} messages{info.last_ts ? `, last ${ago(info.last_ts)}` : ""}.</p>}
        <p className="muted small">A working agent gets what mentions it, answers it, or is said in its own thread, at its next step. What reaches no working agent goes to {s.lead.name ? <>@{s.lead.name}, the {s.lead.title}</> : "the lead"}{s.brain ? "" : " (not connected now)"}. Everything said here is kept for whoever continues the work.</p>
        {room !== "#lobby" && <p className="small"><Link to={roomPath("#lobby")}>Lobby</Link></p>}
      </aside>
    </div>
  );
}
