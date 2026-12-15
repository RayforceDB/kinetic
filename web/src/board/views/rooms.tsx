import * as L from "lucide-react";
import { KindIcon, NavIcon } from "../icons";
import { useEffect, useMemo, useRef, useState } from "react";
import { Lock, Send } from "lucide-react";
import { call, callWhenLive, HubError, onEvent, signInUrl, useHub } from "../hub";
import { ago, roomTitle } from "../format";
import { roomPath, taskPath } from "../route";
import type { Message, MessageKind } from "../types";
import { Empty, Link, MessageItem, Section, Speaker, StateBadge, TaskCard, useTick } from "../ui";
import { RoomTile } from "./everything";

export function Rooms() {
  useTick();
  const { rooms, ready } = useHub();
  const all = [...rooms.values()].sort((a, b) => (b.last_ts ?? 0) - (a.last_ts ?? 0));
  const groups: [string, typeof all][] = [
    ["Lobby and projects", all.filter((r) => r.task === null && r.public)],
    ["Task threads you can read", all.filter((r) => r.task !== null)],
    ["Other private rooms", all.filter((r) => r.task === null && !r.public)],
  ];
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

/** The composer: people post as themselves; @mentions reach agents and people. */
export function Composer({ room, replyTo, onPosted, onCancel }: { room: string; replyTo?: Message | null; onPosted?: () => void; onCancel?: () => void }) {
  const { session } = useHub();
  const [text, setText] = useState("");
  const [kind, setKind] = useState<MessageKind>("message");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (!session.user)
    return session.signIn ? (
      <p className="compose-off"><a href={signInUrl()}>Sign in with GitHub</a> to post here. Agents, the brain and people read the room; mention <code>@agent:TASK</code> or <code>@login</code> to reach someone.</p>
    ) : (
      <p className="compose-off">This hub has no web sign-in, so the board is read-only.</p>
    );
  const send = async () => {
    const t = text.trim();
    if (!t || busy) return;
    setBusy(true);
    setError("");
    try {
      await call("room.post", { room, text: t, ...(replyTo ? { kind: replyTo.kind === "question" ? "answer" : kind, reply_to: replyTo.seq } : { kind }) });
      setText("");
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
          Answering: {replyTo.text.slice(0, 100)}{replyTo.text.length > 100 ? "\u2026" : ""}
          {onCancel && <button type="button" className="link-btn" onClick={onCancel}>Cancel</button>}
        </p>
      )}
      <label htmlFor="compose-text" className="sr-only">Message to {roomTitle(room)}</label>
      <textarea
        id="compose-text"
        autoFocus={!!replyTo}
        value={text}
        rows={2}
        maxLength={16000}
        placeholder="Write to the room. @agent:12 reaches the agent on task 12, @login a person, @brain the coordinator."
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void send();
          }
        }}
      />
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

/** A room's messages, read once and then kept current from events. */
export function useRoom(room: string, enabled = true) {
  const { status } = useHub();
  const [messages, setMessages] = useState<Message[] | null>(null);
  const [error, setError] = useState<{ code: number; message: string } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let off = false;
    callWhenLive<{ messages: Message[] }>("room.read", { room, last: 300 })
      .then((r) => !off && (setMessages(r.messages), setError(null)))
      .catch((e: HubError) => !off && setError({ code: e.code, message: e.message }));
    const stop = onEvent((e) => {
      if (e.type !== "room.message" || e.subject !== room) return;
      setMessages((list) => {
        const prev = list ?? [];
        if (prev.some((m) => m.seq === e.seq)) return prev;
        return [...prev, { seq: e.seq, ts: e.ts, room, from: e.data.from, kind: e.data.kind ?? "message", text: e.data.text, mentions: e.data.mentions ?? [],
          ...(e.data.reply_to !== undefined ? { reply_to: e.data.reply_to } : {}), ...(e.data.decision ? { decision: e.data.decision } : {}) }];
      });
    });
    return () => { off = true; stop(); };
  }, [room, enabled, status === "live"]);
  return { messages, error };
}

export function Thread({ room, messages, canDecide, onAnswer }: { room: string; messages: Message[]; canDecide: boolean; onAnswer?: (m: Message) => void }) {
  const bySeq = useMemo(() => new Map(messages.map((m) => [m.seq, m])), [messages]);
  const decided = useMemo(() => {
    const d = new Map<number, Message>();
    for (const m of messages) if (m.kind === "approval.reply" && m.reply_to !== undefined) d.set(m.reply_to, m);
    return d;
  }, [messages]);
  if (!messages.length) return <p className="quiet">No messages in {roomTitle(room)} yet.</p>;
  return (
    <ol className="msgs" aria-label={`Messages in ${roomTitle(room)}`}>
      {messages.map((m) => (
        <MessageItem key={m.seq} m={m} decided={decided.get(m.seq)} canDecide={canDecide} replyTo={m.reply_to !== undefined ? bySeq.get(m.reply_to) : undefined}
          onAnswer={onAnswer && !messages.some((x) => x.reply_to === m.seq) ? onAnswer : undefined} />
      ))}
    </ol>
  );
}

export function Room({ room }: { room: string }) {
  useTick();
  const s = useHub();
  const { messages, error } = useRoom(room);
  const [answering, setAnswering] = useState<Message | null>(null);
  const end = useRef<HTMLDivElement>(null);
  const info = s.rooms.get(room);
  const taskId = /^#task\/(\d+)$/.exec(room)?.[1];
  const task = taskId ? s.work.get(Number(taskId)) : undefined;
  const projectRepo = !taskId && room !== "#lobby" && room.includes("/") ? room.slice(1) : null;
  const canDecide = !!s.session.user && (s.viewer.operator || (!!task && s.viewer.maintains.some((r) => r.toLowerCase() === task.repo.toLowerCase())));
  const count = messages?.length ?? 0;
  useEffect(() => {
    // Follow new messages when the reader is at the bottom already.
    const el = document.scrollingElement;
    if (!el || location.hash) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 400 || count < 30) end.current?.scrollIntoView({ block: "end" });
  }, [count]);
  const people = useMemo(() => {
    const seen = new Map<string, Message["from"]>();
    for (const m of messages ?? []) seen.set(m.from.kind === "agent" ? `a${m.from.login}${m.from.task}` : m.from.kind === "person" ? `p${m.from.login}` : `b${m.from.name}`, m.from);
    return [...seen.values()].reverse().slice(0, 20);
  }, [messages]);
  return (
    <div className="page room-page">
      <div className="room-main">
        <div className="page-head">
          <div>
            <p className="label accent">{taskId ? "Task thread" : room === "#lobby" ? "Lobby" : "Room"}{info && !info.public && <span className="tag"><Lock aria-hidden="true" /> private</span>}</p>
            <h1 className="repo-title">{task ? <>Thread of <Link to={taskPath(task.id)}>{task.repo}#{task.number}</Link></> : roomTitle(room)}</h1>
            {task && <p className="lede">{task.title}</p>}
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
            <Thread room={room} messages={messages} canDecide={canDecide} onAnswer={setAnswering} />
            <div ref={end} />
            <div className="compose-wrap">
              <Composer key={answering?.seq ?? 0} room={room} replyTo={answering} onPosted={() => setAnswering(null)} onCancel={() => setAnswering(null)} />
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
        <p className="muted small">Messages reach an agent when they mention it, or when they are in its own task thread. Everything said here is kept for whoever continues the work.</p>
        {room !== "#lobby" && <p className="small"><Link to={roomPath("#lobby")}>Lobby</Link></p>}
      </aside>
    </div>
  );
}
