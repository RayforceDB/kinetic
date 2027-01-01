import { handoffs } from "../handoffs";
import * as L from "lucide-react";
import { NavIcon } from "../icons";
import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Lock, Send } from "lucide-react";
import { call, followRoom, HubError, itemOfRoom, markRead, noThread, signInUrl, useAllRooms, useCards, useHub, usePick, type RoomThread } from "../hub";
import { useHubQuery } from "../query";
import { leadRoomFor, withMe } from "../attention";
import { CONTROL_ROOM, ago, plannedStatus, roomTitle, speakerOf, num } from "../format";
import { cameBack, roomPath, taskPath, useNamed } from "../route";
import { restore, useNarrow, useStick } from "../scroll";
import { SHOWN, windowStart } from "../window";
import type { Card, Delivery, LeadStatus, Message, MessageKind, RoomInfo, Route } from "../types";
import { Ago, AgentMark, Avatar, Empty, PICTURE, plainText, Link, MessageItem, RoleTag, Section, Speaker, StateBadge, TaskCard, stateName, useTick } from "../ui";
import { RoomTile } from "./everything";
import { TopicBrief } from "../brief";
import { HoldBar } from "./prs";
import { draftKey, draftOf, keepDraft } from "../drafts";
import { DraftNotes } from "./draft-notes";
import { DraftSuccessor } from "./draft-successor";
import type { PrHold } from "../types";

/** A pull request's hold on the hub, for those who may see it (its maintainers and the operators). */
function useHold(repo: string | null, number: number | null, enabled: boolean) {
  const { data, change } = useHubQuery<{ held: PrHold | null }>("pr.held", { repo, number }, { enabled: enabled && !!repo && !!number });
  return [data?.held ?? null, (held: PrHold | null) => void change(() => ({ held }))] as const;
}

/** The item a room is about, as a key: a task thread and its item's room share it. */
const itemKey = (r: RoomInfo) => (r.item ? `${r.item.repo.toLowerCase()}#${r.item.number}` : null);

export function Rooms() {
  useTick();
  const { rooms, ready, session } = useHub();
  // Every room, settled ones too: the snapshot has only the live ones.
  const loaded = useAllRooms();
  const [settled, setSettled] = useState(false);
  const all = [...rooms.values()].sort((a, b) => (b.last_ts ?? 0) - (a.last_ts ?? 0));
  const shown = all.filter((r) => !!r.settled === settled);
  const settledCount = all.filter((r) => r.settled).length;
  const forYou = all.filter((r) => (r.unread ?? 0) > 0);
  const fresh = all.filter((r) => !r.settled && !(r.unread ?? 0) && r.new);
  // Issues and pull requests: each item's room, with the task threads it had before (or a subtask's) under it.
  const items = new Map<string, RoomInfo[]>();
  for (const r of shown) { const k = itemKey(r); if (k) items.set(k, [...(items.get(k) ?? []), r]); }
  const groups: [string, RoomInfo[]][] = [
    ["Lobby and projects", shown.filter((r) => !itemKey(r) && r.task === null && r.public)],
    ["Other private rooms", shown.filter((r) => !itemKey(r) && r.task === null && !r.public)],
  ];
  const total = forYou.reduce((n, r) => n + (r.unread ?? 0), 0);
  return (
    <div className="page wide">
      <div className="page-head">
        <div>
          <p className="label accent">Rooms</p>
          <h1>Where agents and people talk</h1>
          <p className="lede">The lobby and one room per project are public. Each issue and pull request has one room for all the work on it, open to the project's maintainers and to whoever's agent worked on it. A room settles when its work is over.</p>
        </div>
        <div className="seg" role="radiogroup" aria-label="Which rooms">
          <button type="button" role="radio" aria-checked={!settled} className={!settled ? "on" : undefined} onClick={() => setSettled(false)}>Active</button>
          <button type="button" role="radio" aria-checked={settled} className={settled ? "on" : undefined} onClick={() => setSettled(true)}>Settled{settledCount ? ` · ${settledCount}` : ""}</button>
        </div>
      </div>
      {ready && all.length === 0 && <Empty pic="chat" title="No rooms yet." />}
      {session.user && forYou.length > 0 && (
        <Section title={`For you · ${total > 98 ? "99+" : total}`} id="g-new" icon={L.BellDot} action={<Link to="/needs" className="more">Needs you</Link>}>
          <ul className="unread-list">
            {forYou.map((r) => (
              <li key={r.room}>
                <Link to={roomPath(r.room)}>
                  {r.public ? <L.Hash aria-hidden="true" /> : <L.Lock aria-hidden="true" />}
                  <span className="ellipsis">{roomName(r)}</span>
                  <span className="unread-n" title="Messages for you">{(r.unread ?? 0) > 98 ? "99+" : r.unread}</span>
                  <span className="muted small">{ago(r.last_ts)}</span>
                </Link>
              </li>
            ))}
          </ul>
        </Section>
      )}
      {!settled && fresh.length > 0 && (
        <p className="muted small"><span className="dot new" aria-hidden="true" /> {fresh.length} room{fresh.length === 1 ? " has" : "s have"} news since you looked, none of it for you.</p>
      )}
      {settled && <p className="muted small">Settled rooms: no task works there and nothing waits on anyone. Their history stays; a message from a person, a new task or the item reopening wakes them. The most recently active ones are listed.</p>}
      {groups[0]![1].length > 0 && (
        <Section title={`${groups[0]![0]} · ${groups[0]![1].length}`} id="g-public" icon={L.Hash}>
          <div className="wall">{groups[0]![1].slice(0, 30).map((r) => <RoomTile key={r.room} r={r} />)}</div>
        </Section>
      )}
      {items.size > 0 && (
        <Section title={`Issues and pull requests · ${items.size}`} id="g-items" icon={L.Lock}>
          <div className="wall">
            {[...items.values()].slice(0, 60).map((list) => {
              const main = list.find((r) => r.task === null) ?? list[0]!;
              const threads = list.filter((r) => r !== main);
              return (
                <div key={main.room} className="item-rooms">
                  <RoomTile r={main} />
                  {threads.length > 0 && (
                    <p className="small muted item-threads">Task threads: {threads.map((t, i) => <span key={t.room}>{i ? ", " : ""}<Link to={roomPath(t.room)}>{roomTitle(t.room)}</Link></span>)}</p>
                  )}
                </div>
              );
            })}
          </div>
        </Section>
      )}
      {groups[1]![1].length > 0 && (
        <Section title={`${groups[1]![0]} · ${groups[1]![1].length}`} id="g-private" icon={L.Lock}>
          <div className="wall">{groups[1]![1].slice(0, 30).map((r) => <RoomTile key={r.room} r={r} />)}</div>
        </Section>
      )}
      {ready && all.length > 0 && !shown.length && <p className="quiet">{settled ? "No room has settled yet." : "No active rooms: nothing is being worked on or discussed right now."}</p>}
    </div>
  );
}

/** A room's name as the board shows it: an item's room by its item, a task thread by its task. */
export function roomName(r: Pick<RoomInfo, "room" | "item" | "task">) {
  if (r.item && r.task === null) return `${r.item.repo.split("/")[1]}#${r.item.number}${r.item.title ? ` · ${r.item.title}` : ""}`;
  return roomTitle(r.room);
}

const KINDS: { kind: MessageKind; label: string }[] = [
  { kind: "message", label: "Message" },
  { kind: "question", label: "Question" },
  { kind: "note", label: "Note" },
  // Kept as decided: the lead follows decisions until a newer one says otherwise.
  { kind: "decision", label: "Decision" },
];

type Suggestion = { value: string; label: string; hint: string };
/** Who can be mentioned here: the lead, the agents working now (of this project, item or task), the operators,
 * the project's maintainers, and people who spoke. */
function useSuggestions(room: string, people: string[]): Suggestion[] {
  const s = useHub();
  return useMemo(() => {
    const task = /^#task\/(\d+)$/.exec(room)?.[1];
    const item = itemOfRoom(room);
    const repo = item ? item.repo : !task && room !== "#lobby" ? room.slice(1).toLowerCase() : null;
    const projectOf = task ? s.work.get(Number(task))?.repo.toLowerCase() : repo;
    const here = (c: { id: number; repo: string; number: number }) => String(c.id) === task || (!!item && c.repo.toLowerCase() === item.repo && c.number === item.number);
    const live = [...s.work.values()].filter((c) => c.live && (c.state === "assigned" || c.state === "waiting"))
      .filter((c) => !projectOf || c.repo.toLowerCase() === projectOf)
      .sort((a, b) => (here(a) ? -1 : here(b) ? 1 : b.id - a.id));
    const me = s.session.user?.login.toLowerCase();
    return [
      { value: "lead", label: "@lead", hint: s.lead ? "the lead, the coordinating agent, listening now" : "the lead, the coordinating agent (not connected)" },
      ...live.slice(0, 12).map((c) => ({ value: `agent:${c.id}`, label: `@agent:${c.id}`, hint: `working on ${c.repo.split("/")[1]}${num(c.number)}${c.live?.login ? ` for @${c.live.login}` : ""}` })),
      { value: "operators", label: "@operators", hint: "every operator of this hub" },
      ...(projectOf ? [{ value: "maintainers", label: "@maintainers", hint: `the maintainers of ${projectOf}` }] : []),
      ...people.filter((p) => p.toLowerCase() !== me).slice(0, 12).map((p) => ({ value: p, label: `@${p}`, hint: "a person" })),
    ];
  }, [room, s.work, s.lead, s.session.user, people.join(",")]);
}

/** Who will get a message, said before it is sent. */
function RouteHint({ route, room }: { route: Route | null; room: string }) {
  if (!route) return null;
  const task = /^#task\/(\d+)$/.exec(room)?.[1];
  const woken = route.settled ? <> This room has settled; your message wakes it.</> : null;
  let icon = L.BellOff, text: ReactNode, tone = "none";
  if (route.agents.length) {
    icon = L.Zap; tone = "agent";
    const names = route.agents.map((t) => `@agent:${t}`).join(", ");
    text = <><strong>{names}</strong> {route.agents.length === 1 ? "is" : "are"} working now: {route.agents.length === 1 ? "it gets" : "they get"} this at {route.agents.length === 1 ? "its" : "their"} next step.{route.lead ? " The lead answers too." : ""}</>;
  } else if (route.lead) {
    icon = L.BrainCircuit; tone = route.lead_online ? "brain" : "warn";
    const lead = task ? `No agent is working on task ${task}: ` : "";
    text = route.lead_online ? <>{lead}{lead ? "the" : "The"} <strong>lead</strong> (the coordinating agent) will answer.</>
      : <>{lead}{lead ? "this" : "This"} is for the lead, but <strong>no lead is connected</strong> to this hub right now.</>;
  } else {
    const people = route.mentions.filter((m) => !m.startsWith("agent:"));
    const dead = route.mentions.filter((m) => m.startsWith("agent:"));
    text = people.length ? <>Only {people.map((p) => `@${p}`).join(", ")} will see it on the board. No agent or the lead is notified.</>
      : dead.length ? <>Nobody will be notified: {dead.map((m) => `@${m}`).join(", ")} is not working now.</>
      : <>Nobody will be notified.</>;
  }
  const I = icon;
  return <p className={`route-hint tone-${tone}`} role="status"><I aria-hidden="true" /><span>{text}{woken}</span></p>;
}

/** The composer: people post as themselves; @mentions reach agents and people. */
type ComposerProps = { obsolete?: boolean; room: string; replyTo?: Message | null; onPosted?: () => void; onCancel?: () => void; people?: string[]; task?: number };
export function Composer(props: ComposerProps) {
  const { session } = useHub();
  const key = session.user ? draftKey(session.user.id, props.room, props.task) : null;
  return <Editor {...props} key={JSON.stringify([key, props.replyTo?.seq])} where={props.replyTo ? null : key} />;
}
function Editor({ obsolete, room, replyTo, onPosted, onCancel, people = [], task, where }: ComposerProps & { where: string | null }) {
  const { session, lead } = useHub();
  // An answer is written under what it answers, which a reload closes: only what stands by itself is kept.

  const [text, setText] = useState(() => (where ? draftOf(where).text : ""));
  const [kind, setKind] = useState<MessageKind>(() => ((where && draftOf(where).kind) as MessageKind) || "message");
  const [saved, setSaved] = useState(false);
  useLayoutEffect(() => { setSaved(!!where && keepDraft(where, text, kind)); }, [where, text, kind]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [route, setRoute] = useState<Route | null>(null);
  const [caret, setCaret] = useState(0);
  const [pick, setPick] = useState(0);
  const area = useRef<HTMLTextAreaElement>(null);
  const suggestions = useSuggestions(room, people);
  const narrow = useNarrow(860);
  // Who it reaches, asked of the hub as the text changes (it knows who works and who may talk to whom).
  useEffect(() => {
    if (!session.user) return;
    let off = false;
    const t = setTimeout(() => {
      call<Route>("room.route", { room, text, ...(replyTo ? { reply_to: replyTo.seq } : { kind, ...(task !== undefined ? { task: String(task) } : {}) }) }).then((r) => !off && setRoute(r)).catch(() => {});
    }, text ? 250 : 0);
    return () => { off = true; clearTimeout(t); };
  }, [room, text, kind, replyTo?.seq, task, lead, !!session.user]);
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
  // Pictures (attachments.ts): pasted, dropped or picked, sent to the hub at once, and written into the
  // message as ![image WxH](address) where the caret is.
  const [sending, setSending] = useState(0);
  const file = useRef<HTMLInputElement>(null);
  const attach = async (files: File[]) => {
    const pics = files.filter((f) => /^image\/(png|jpeg|gif|webp)$/.test(f.type));
    if (!pics.length) { if (files.length) setError("Pictures only: PNG, JPEG, GIF or WebP."); return; }
    setError("");
    for (const f of pics) {
      if (f.size > 10 * 1024 * 1024) { setError(`${f.name || "The picture"} is larger than 10 MB.`); continue; }
      setSending((n) => n + 1);
      try {
        const r = await fetch("/files", { method: "POST", credentials: "same-origin", headers: { "x-kinetic-csrf": session.user?.csrf ?? "" }, body: f });
        const a = await r.json().catch(() => ({})) as { url?: string; width?: number | null; height?: number | null; error?: string };
        if (!r.ok || !a.url) { setError(a.error ?? `Could not send the picture (${r.status}).`); continue; }
        const md = `![image${a.width && a.height ? ` ${a.width}x${a.height}` : ""}](${a.url})`;
        const el = area.current, at = el ? el.selectionStart : text.length;
        setText((t) => { const pos = Math.min(at, t.length); const pre = t.slice(0, pos), post = t.slice(pos); return `${pre}${pre && !pre.endsWith("\n") ? "\n" : ""}${md}\n${post}`; });
      } catch { setError("Could not reach the hub to send the picture."); }
      finally { setSending((n) => n - 1); }
    }
  };
  const send = async () => {
    const t = text.trim();
    if (obsolete || !t || busy || sending) return;
    setBusy(true);
    setError("");
    try {
      await call("room.post", { room, text: t, ...(replyTo ? { kind: replyTo.kind === "question" ? "answer" : kind, reply_to: replyTo.seq } : { kind, ...(task !== undefined ? { task: String(task) } : {}) }) });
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
    <form className="compose" data-busy={sending || busy ? "" : undefined} onSubmit={(e) => { e.preventDefault(); void send(); }}>
      {obsolete && <p role="alert">This question was passed on or answered. Copy any text you want to keep before cancelling.</p>}
      {replyTo && (
        <p className="compose-reply">
          <L.Reply aria-hidden="true" /> Answering: {plainText(replyTo.text).slice(0, 100)}{plainText(replyTo.text).length > 100 ? "…" : ""}
          {onCancel && <button type="button" className="link-btn" onClick={onCancel}>Cancel</button>}
        </p>
      )}
      <div className="compose-field">
        <label htmlFor={`compose-${room}`} className="sr-only">Message to {roomTitle(room)}</label>
        <textarea
          id={`compose-${room}`}
          ref={area}
          data-kept={saved ? "" : undefined}
          data-unsaved={!saved && text ? "" : undefined}
          autoFocus={!!replyTo}
          value={text}
          rows={narrow ? 1 : 2}
          maxLength={16000}
          role="combobox"
          aria-expanded={options.length > 0}
          aria-controls={`mentions-${room}`}
          aria-autocomplete="list"
          placeholder={room.startsWith("#lead/") ? "Write to the lead" : room === CONTROL_ROOM ? "Write to the lead, or @advisor" : narrow ? "Write to the room, @ to mention" : "Write to the room. Type @ to mention the lead, a working agent or a person."}
          onChange={(e) => { setText(e.target.value); setCaret(e.target.selectionStart); setPick(0); }}
          onSelect={(e) => setCaret((e.target as HTMLTextAreaElement).selectionStart)}
          onPaste={(e) => { const fs = [...e.clipboardData.files]; if (fs.some((f) => f.type.startsWith("image/"))) { e.preventDefault(); void attach(fs); } }}
          onDragOver={(e) => { if ([...e.dataTransfer.items].some((i) => i.kind === "file")) e.preventDefault(); }}
          onDrop={(e) => { const fs = [...e.dataTransfer.files]; if (fs.length) { e.preventDefault(); void attach(fs); } }}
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
                {o.value === "lead" ? <L.BrainCircuit aria-hidden="true" /> : o.value.startsWith("agent:") ? <L.Bot aria-hidden="true" /> : o.value === "operators" || o.value === "maintainers" ? <L.Users aria-hidden="true" /> : <L.User aria-hidden="true" />}
                <strong>{o.label}</strong><span className="muted">{o.hint}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      {/* In one's own conversation with the lead it is the lead that answers: said only when it is not so. */}
      {room !== CONTROL_ROOM && !(room.startsWith("#lead/") && route?.lead_online) && <RouteHint route={route} room={room} />}
      {text.includes("](") && <Pictures text={text} />}
      <div className="compose-bar">
        <input ref={file} type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden onChange={(e) => { void attach([...(e.target.files ?? [])]); e.target.value = ""; }} />
        <button type="button" className="icon-btn" onClick={() => file.current?.click()} aria-label="Attach a picture" title="Attach a picture (or paste or drop one)" disabled={sending > 0}>
          {sending > 0 ? <L.Loader2 className="spin" aria-hidden="true" /> : <L.ImagePlus aria-hidden="true" />}
        </button>
        {!replyTo && (narrow ? (
          <select className="compose-kind" aria-label="Kind of message" value={kind} onChange={(e) => setKind(e.target.value as MessageKind)}>
            {KINDS.map((k) => <option key={k.kind} value={k.kind}>{k.label}</option>)}
          </select>
        ) : (
          <div className="seg" role="radiogroup" aria-label="Kind of message">
            {KINDS.map((k) => (
              <button key={k.kind} type="button" role="radio" aria-checked={kind === k.kind} className={kind === k.kind ? "on" : undefined} onClick={() => setKind(k.kind)}>{k.label}</button>
            ))}
          </div>
        ))}
        <span className="muted small">Enter sends, Shift+Enter adds a line</span>
        <button type="submit" className="btn primary" disabled={obsolete || busy || sending > 0 || !text.trim()}>
          Send <Send aria-hidden="true" />
        </button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  );
}

/** A room's messages, read once and then kept current from events, with what became of those meant for agents. */
export function useRoom(room: string, visible: boolean): RoomThread {
  const { status } = useHub();
  const [thread, setThread] = useState(noThread);
  const kept = useRef(noThread);
  const follow = useRef<ReturnType<typeof followRoom> | null>(null);
  useEffect(() => {
    follow.current = followRoom(room, kept.current, (t) => { kept.current = t; setThread(t); });
    return () => follow.current?.stop();
  }, [room, status === "live"]);
  useEffect(() => follow.current?.look(visible), [room, status === "live", visible]);
  return thread;
}

/** Under a message the viewer sent: whether it reached the agent it was for, and whether anyone answered. */
function Fate({ m, deliveries, answer, leadOnline }: { m: Message; deliveries: Delivery[]; answer?: Message; leadOnline: boolean }) {
  const leadActivity = usePick((s) => s.leadActivity), leadWho = usePick((s) => s.leadWho), leadStatus = usePick((s) => s.leadStatus);
  useTick(5000);
  const down = leadDown(leadStatus);
  const mine = deliveries.filter((d) => d.seq === m.seq);
  const tasks = [...new Set(mine.map((d) => d.task))];
  const read = tasks.filter((t) => mine.some((d) => d.task === t && d.state === "read"));
  if (!tasks.length && !m.for && !answer) return null;
  const by = (a: Message) => a.from.kind === "agent" ? `@agent:${a.from.task}` : a.from.kind === "person" ? `@${a.from.login}` : a.from.scope === "operator" ? "an operator" : "the lead";
  // Where it went: the agents it was delivered to, or the lead.
  const to = tasks.length
    ? <span className="fate-chip"><L.Bot aria-hidden="true" />{tasks.map((t) => `@agent:${t}`).join(", ")}</span>
    : m.for ? <span className="fate-chip">{leadWho.github ? <Avatar login={leadWho.github} size={14} /> : <L.BrainCircuit aria-hidden="true" />}the lead</span> : null;
  // What became of it now: one state, in its colour.
  const working = !answer && !tasks.length && !!m.for && leadOnline && !!leadActivity && leadActivity.at > m.ts;
  const state = answer
    ? <span className="fate-state is-done"><L.MessageSquareReply aria-hidden="true" />Answered by {by(answer)}</span>
    : tasks.length
      ? read.length
        ? <span className="fate-state is-done"><L.CheckCheck aria-hidden="true" />Read{tasks.length > 1 ? ` by ${read.length} of ${tasks.length}` : ""}</span>
        : <span className="fate-state is-wait"><L.Check aria-hidden="true" />Delivered, not read yet</span>
      : !leadOnline
        ? <span className="fate-state is-off"><L.PlugZap aria-hidden="true" />The lead is not connected</span>
        : down && !working
          ? <span className="fate-state is-down"><L.TriangleAlert aria-hidden="true" />The lead cannot answer now: {down}</span>
        : working
          ? <span className="fate-state is-work"><span className="fate-pulse" aria-hidden="true" />The lead is at work<span className="fate-tool">{leadActivity!.tool.replace(/_/g, " ")}</span><span className="fate-ago">{ago(leadActivity!.at)}</span></span>
          : <span className="fate-state is-wait"><L.Hourglass aria-hidden="true" />Waiting for the lead</span>;
  return (
    <p className="fate" aria-label="What became of this message">
      <span className="fate-chip is-sent"><L.Send aria-hidden="true" />Sent</span>
      {to && <><L.ChevronRight className="fate-sep" aria-hidden="true" />{to}</>}
      <L.ChevronRight className="fate-sep" aria-hidden="true" />{state}
    </p>
  );
}

/** In an item's room: which task a message belongs to. */
function TaskTag({ id }: { id: number }) {
  const c = usePick((s) => s.work.get(id));
  return <Link to={taskPath(id)} className="tag task-tag" label={`Task ${id}${c ? `, ${c.role}` : ""}`}>{c ? `${c.role} · ` : ""}task {id}</Link>;
}

const NONE: Delivery[] = [];
/** The task a question was asked from, when it was no person's. */
const askedBy = (m: Message) => (m.kind !== "question" || m.from.kind === "person" ? null : typeof m.task === "number" ? m.task : m.from.kind === "agent" && typeof m.from.task === "number" ? m.from.task : null);
/** The room's messages, the newest of them at first. Drawn again only when something of its own changed, not with every event of the hub. */
export const Thread = memo(function Thread({ room, messages: all, canDecide, onAnswer, deliveries = NONE, since = null, tags = true, named = null }: { room: string; messages: Message[]; canDecide: boolean; onAnswer?: (m: Message) => void; deliveries?: Delivery[]; since?: number | null; tags?: boolean; named?: number | null }) {
  const session = usePick((s) => s.session), lead = usePick((s) => s.lead);
  // The hub's own notes are its record, not talk: out of the way until asked for, or one is linked to.
  const notes = useMemo(() => all.filter(isHubNote).length, [all]);
  const linked = named !== null && all.some((m) => m.seq === named && isHubNote(m));
  const [record, setRecord] = useState(false);
  const withNotes = record || linked;
  const { messages: visible, passed, copies, closed } = useMemo(() => handoffs(all, named), [all, named]);
  const messages = useMemo(() => withNotes ? visible : visible.filter(m => !isHubNote(m)), [visible, withNotes]);
  const receipts = useMemo(() => deliveries.map(d => copies.has(d.seq) ? { ...d, seq: copies.get(d.seq)! } : d), [deliveries, copies]);
  const [limit, setLimit] = useState(SHOWN);
  const height = useRef<number | null>(null);
  const top = useRef<number | null>(null);
  // Earlier messages come in above: what the reader looks at stays where it is.
  useLayoutEffect(() => {
    const el = document.scrollingElement;
    if (height.current === null || !el) return;
    el.scrollTop = el.scrollHeight - height.current;
    height.current = null;
  }, [limit]);
  // The tasks that asked something and have ended.
  const ended = usePick((s) => messages.flatMap((m) => {
    const id = askedBy(m), c = id === null ? undefined : s.work.get(id);
    return c && !c.live && !["open", "assigned", "waiting"].includes(c.state) ? [id] : [];
  }).join(" "));
  const waiting = usePick((s) => s.waiting.map((w) => w.request).join(" "));
  const inItem = !!itemOfRoom(room);
  const me = session.user?.login.toLowerCase();
  const bySeq = useMemo(() => new Map(messages.map((m) => [m.seq, m])), [messages]);
  const decided = useMemo(() => {
    const d = new Map<number, Message>();
    for (const m of messages) if (m.kind === "approval.reply" && m.reply_to !== undefined) d.set(m.reply_to, m);
    return d;
  }, [messages]);
  const answers = useMemo(() => {
    const a = new Map<number, Message>();
    for (const m of messages) if (!m.undecided && m.reply_to !== undefined && !a.has(m.reply_to)) a.set(m.reply_to, m);
    return a;
  }, [messages]);
  const toggle = notes > 0 && !linked ? (
    <button type="button" className="btn small earlier" aria-pressed={record} onClick={() => setRecord(!record)}>{record ? "Hide" : "Show"} what the hub did · {notes}</button>
  ) : null;
  if (!messages.length) return <>{toggle}<p className="quiet">Nobody has said anything in {roomTitle(room)} yet.</p></>;
  // The lead's next word in the room after a message for it: its answer, whether or not it replied to it.
  const leadAfter = (m: Message) => messages.find((x) => x.seq > m.seq && (x.from.kind === "brain" || x.from.kind === "lead") && x.from.scope !== "operator" && x.from.name !== "hub");
  // An agent's, the lead's or the hub's question nobody answered, whose task has ended (HUB.md, Needs you).
  // One that still waits on the viewer (nothing else goes on on its item) is not over.
  const over = new Set(ended.split(" ")), waits = new Set(waiting.split(" "));
  const unanswered = (m: Message) => !passed.has(m.seq) && !answers.has(m.seq) && askedBy(m) !== null && over.has(String(askedBy(m))) && !waits.has(String(m.seq));
  const isMine = (m: Message) => !!me && m.from.kind === "person" && m.from.login?.toLowerCase() === me;
  // The first message from someone else the viewer had not seen when the room opened.
  const first = since === null ? undefined : messages.find((m) => m.seq > since && !isMine(m));
  const fresh = first ? messages.filter((m) => m.seq >= first.seq && !isMine(m)).length : 0;
  // What is drawn stays drawn as new ones come: taking one away above would move what the reader looks at.
  const start = windowStart(messages, limit, [first?.seq, named], top.current);
  top.current = messages[start]?.seq ?? null;
  const item = (m: Message) => {
    const next = passed.get(m.seq);
    if (next !== undefined) return (
      <li className="msg" id={`m${m.seq}`}>
        <details open={named === m.seq ? true : undefined}>
          <summary className="small muted">Original question · <a href={`#m${next}`}>Passed on by {bySeq.get(next)?.from.kind === "advisor" ? "advisor" : "lead"}</a></summary>
          <ol className="msgs"><MessageItem m={m} anchor={false} /></ol>
        </details>
      </li>
    );
    return (
    <MessageItem m={m} decided={decided.get(m.seq)} canDecide={canDecide} replyTo={m.reply_to !== undefined ? bySeq.get(m.reply_to) : undefined}
      about={<>{tags && inItem && m.task !== undefined ? <TaskTag id={m.task} /> : null}{unanswered(m) ? <span className="tag unanswered-tag" title="Nobody answered, and the task that asked has ended: the work went on without it. It is no longer on anyone's Needs you.">unanswered · its task ended</span> : null}</>}
      answer={m.options?.length ? answers.get(m.seq) : undefined}
      onAnswer={onAnswer && !closed.has(m.seq) && !answers.has(m.seq) ? onAnswer : undefined}
      status={isMine(m) ? <Fate m={m} deliveries={m.copy_of === undefined ? receipts : deliveries} answer={answers.get(m.seq) ?? (m.for ? leadAfter(m) : undefined)} leadOnline={lead} /> : undefined} />
    );
  };
  return (
    <>
    {toggle}
    {start > 0 && (
      <button type="button" className="btn small earlier" onClick={() => {
        const el = document.scrollingElement;
        if (el) height.current = el.scrollHeight - el.scrollTop;
        setLimit(messages.length - start + 60);
      }}><L.ChevronUp aria-hidden="true" /> Show earlier · {start}</button>
    )}
    <ol className="msgs" aria-label={`Messages in ${roomTitle(room)}`}>
      {runs(messages.slice(start)).map((r) => r.length === 1 && !isHubNote(r[0]!)
        ? <MessageRow key={r[0]!.seq} divider={r[0] === first ? fresh : 0}>{item(r[0]!)}</MessageRow>
        : <MessageRow key={`hub-${r[0]!.seq}`} divider={first && r.includes(first) ? fresh : 0}>
            <li className="hub-notes">
              <details open={named !== null && r.some((m) => m.seq === named) ? true : undefined}>
                <summary className="small muted">What the hub did: {r.length} note{r.length === 1 ? "" : "s"}, <Ago ts={r.at(-1)!.ts} /></summary>
                <ol className="msgs">{r.map((m) => <Fragment key={m.seq}>{item(m)}</Fragment>)}</ol>
              </details>
            </li>
          </MessageRow>)}
    </ol>
    </>
  );
});
/** The hub's own notes (rounds given, revisions pushed, jobs re-run, notes for the lead): its record of what it did,
 * folded on the board so a room reads as people, the lead and agents talking. Its questions stay in the open. */
export const isHubNote = (m: Message) => m.kind === "note" && (m.from.kind === "brain" || m.from.kind === "lead") && speakerOf(m.from).kind === "hub";
/** Messages in order, the hub's notes next to each other gathered into one run; every other message a run of its own. */
function runs(messages: Message[]): Message[][] {
  const out: Message[][] = [];
  for (const m of messages) {
    const last = out.at(-1);
    if (isHubNote(m) && last && isHubNote(last[0]!)) last.push(m);
    else out.push([m]);
  }
  return out;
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

/** The topic of a message in an item's room: its task (its tag, or the agent that wrote it), else the
 * topic of the message it answers, else none (General). */
function topicOf(m: Message, bySeq: Map<number, Message>): number | null {
  for (let x: Message | undefined = m, hops = 0; x && hops < 20; hops++) {
    if (typeof x.task === "number") return x.task;
    if (x.from.kind === "agent" && typeof x.from.task === "number") return x.from.task;
    x = x.reply_to !== undefined ? bySeq.get(x.reply_to) : undefined;
  }
  return null;
}
type TopicKey = "all" | "general" | number;
type Topic = { key: number | "general"; task?: Card; messages: Message[]; last: number; live: boolean };
const isLive = (c?: Card) => !!c?.live && (c.state === "assigned" || c.state === "waiting");
const VERDICT: Record<string, string> = { approve: "approved", changes: "asks for changes", comment: "could not tell" };

/** Where a topic's task stands, in a few words: running, waiting on a person, done with its verdict. */
function topicState(c: Card): { text: string; cls: string } {
  if (c.state === "assigned" && c.live) return { text: "running", cls: "is-on" };
  if (c.state === "waiting") return { text: "waiting on a person", cls: "is-wait" };
  if (c.state === "done") return { text: c.verdict ? `done · ${VERDICT[c.verdict] ?? c.verdict}` : "done", cls: c.verdict === "changes" ? "is-warn" : "is-ok" };
  return { text: stateName(c.state), cls: "" };
}

/** The messages of an item's room by topic, one per task, and General for the rest. */
function useTopics(messages: Message[], tasks: Card[]): Topic[] {
  const work = useHub().work;
  // Apart from the tasks: these change with every event, and each topic's messages stay the same list meanwhile.
  const said = useMemo(() => {
    const bySeq = new Map(messages.map((m) => [m.seq, m]));
    const groups = new Map<number | "general", Message[]>();
    for (const m of messages) {
      const t = topicOf(m, bySeq) ?? "general", list = groups.get(t);
      if (list) list.push(m);
      else groups.set(t, [m]);
    }
    return groups;
  }, [messages]);
  return useMemo(() => {
    const groups = new Map<number | "general", Message[]>(tasks.map((c) => [c.id, []]));
    for (const [k, list] of said) groups.set(k, list);
    const out: Topic[] = [];
    for (const [key, list] of groups) {
      const task = key === "general" ? undefined : work.get(key) ?? tasks.find((c) => c.id === key);
      if (!list.length && !isLive(task)) continue;
      out.push({ key, task, messages: list, last: list.at(-1)?.ts ?? task?.created_at ?? 0, live: isLive(task) });
    }
    // General first, then the live topics, then the rest, newest activity first.
    return out.sort((a, b) => (a.key === "general" ? -1 : b.key === "general" ? 1 : 0) || Number(b.live) - Number(a.live) || b.last - a.last);
  }, [said, tasks, work]);
}

function TopicHead({ t, open, onToggle, onOpen, waits = 0 }: { t: Topic; open: boolean; onToggle: () => void; onOpen?: () => void; waits?: number }) {
  const c = t.task;
  const [brief, setBrief] = useState(false);
  const st = c ? topicState(c) : null;
  const who = c?.live?.login ? `@${c.live.login}` : c?.contributors.length ? c.contributors.map((l) => "@" + l).join(", ") : null;
  const last = t.messages.at(-1);
  return (
    <div className="topic-head">
      <button type="button" className="topic-toggle" aria-expanded={open} onClick={onToggle} title={open ? "Fold this topic" : "Show this topic"}>
        {open ? <L.ChevronDown aria-hidden="true" /> : <L.ChevronRight aria-hidden="true" />}
        {t.key === "general" ? <span className="topic-name">General</span> : (
          <>
            {t.live && <span className="dot live" aria-hidden="true" />}
            {c ? <RoleTag role={c.role} /> : null}
            <span className="topic-name">task {t.key}</span>
            {c?.draft_rev ? <span className="tag">rev {c.draft_rev}</span> : null}
            {st && <span className={`topic-state ${st.cls}`}>{st.text}</span>}
            {c?.live?.agent && <AgentMark agent={c.live.agent} model={c.live.model} />}
            {who && <span className="muted">{who}</span>}
          </>
        )}
        {waits > 0 && <span className="tag waits-tag"><L.HelpCircle aria-hidden="true" /> waits on you{waits > 1 ? ` · ${waits}` : ""}</span>}
        <span className="topic-meta muted">{t.messages.length} message{t.messages.length === 1 ? "" : "s"}{t.messages.length ? ` · ${ago(t.last)}` : ""}</span>
      </button>
      {!open && last && <p className="topic-preview"><Speaker from={last.from} compact /> <span>{plainText(last.text).slice(0, 140)}{plainText(last.text).length > 140 ? "…" : ""}</span></p>}
      {typeof t.key === "number" && <span className="topic-links"><button type="button" className="link-btn" aria-expanded={brief} onClick={() => setBrief(!brief)} title="The task's instructions, why it was given and the work it refers to">{brief ? "Hide the brief" : "Brief"}</button>{onOpen && <button type="button" className="link-btn" onClick={onOpen}>Only this topic</button>}<Link to={taskPath(t.key)}>Task</Link></span>}
      {typeof t.key === "number" && brief && <TopicBrief task={t.key} />}
    </div>
  );
}

const MINE_KEY = "kinetic.board.control.mine";
type Advice = { advisors: { name: string; github: string | null }[]; messages: Message[] };

/** What the lead and the advisor said to each other in the rooms of issues and pull requests, by room, newest last. */
function Elsewhere({ messages }: { messages: Message[] }) {
  const rooms = usePick((s) => s.rooms);
  const parts: Message[][] = [];
  for (const m of messages) { const p = parts.at(-1); if (p && p[0]!.room === m.room) p.push(m); else parts.push([m]); }
  return (
    <>
      {parts.map((p) => {
        const room = p[0]!.room, r = rooms.get(room), last = p.at(-1)!;
        return (
          <section key={p[0]!.seq} className="topic" aria-label={roomTitle(room)}>
            <p className="topic-from"><Link to={`${roomPath(room)}#m${last.seq}`}>{r ? roomName(r) : roomTitle(room)}</Link></p>
            <Thread room={room} messages={p} canDecide={false} />
          </section>
        );
      })}
    </>
  );
}

export function Room({ room }: { room: string }) {
  useTick();
  const s = useHub();
  const visible = useVisible();
  const { messages, deliveries, since, whole, error } = useRoom(room, visible);
  const [answering, setAnswering] = useState<Message | null>(null);
  const obsolete = useMemo(() => {
    if (!answering || !messages) return false;
    const { passed, closed } = handoffs(messages, null);
    return passed.has(answering.seq) || closed.has(answering.seq);
  }, [answering, messages]);
  const [topic, setTopic] = useState<TopicKey>("all");
  const [folds, setFolds] = useState<Map<number | "general", boolean>>(new Map());
  const info = s.rooms.get(room);
  const taskId = /^#task\/(\d+)$/.exec(room)?.[1];
  // A person's own conversation with the lead (#lead/LOGIN).
  const leadOf = /^#lead\/([a-z0-9-]{1,39})$/.exec(room)?.[1] ?? null;
  // The control room: with it, what the lead and the advisor said to each other in other rooms, and a filter for one's own part.
  const isControl = room.toLowerCase() === CONTROL_ROOM;
  const [part, setPart] = useState<"all" | "mine" | "elsewhere">(() => (localStorage.getItem(MINE_KEY) === "1" ? "mine" : "all"));
  const pickPart = (p: typeof part) => { setPart(p); if (p !== "elsewhere") try { localStorage.setItem(MINE_KEY, p === "mine" ? "1" : "0"); } catch { /* ignore */ } };
  const { data: advice } = useHubQuery<Advice>("advisor.list", {}, { enabled: isControl });
  const me = s.session.user?.login.toLowerCase();
  // What an operator said to the lead before there was a control room.
  const earlier = isControl && me && s.rooms.get(`#lead/${me}`)?.messages ? `#lead/${me}` : null;
  const item = info?.item && info.task === null ? info.item : itemOfRoom(room);
  // An item's room: the tasks on the item that talk here, newest first.
  // The cards this room speaks of: its item's tasks, or its thread's task; and who works now, for mentions.
  useCards(item ? { repo: item.repo, number: item.number } : taskId ? { ids: [Number(taskId)] } : null);
  useCards(s.session.user ? { live: true } : null);
  const itemTasks = item ? [...s.work.values()].filter((c) => c.repo.toLowerCase() === item.repo.toLowerCase() && c.number === item.number && c.parent === null).sort((a, b) => b.id - a.id) : [];
  const task = taskId ? s.work.get(Number(taskId)) : itemTasks.find((c) => c.live && (c.state === "assigned" || c.state === "waiting")) ?? itemTasks[0];
  const projectRepo = !taskId && !item && leadOf === null && room !== "#lobby" && room.includes("/") ? room.slice(1) : item ? (task?.repo ?? item.repo) : null;
  const repo = task?.repo ?? item?.repo;
  const canDecide = !!s.session.user && (s.viewer.operator || (!!repo && s.viewer.maintains.some((r) => r.toLowerCase() === repo.toLowerCase())));
  const lastSeq = messages?.at(-1)?.seq ?? 0;
  // Signed in, the hub has the cursor; signed out, this browser. Before the read, the room info's.
  const divider = since ?? (info?.seen ?? null);
  const stick = useStick();
  const named = useNamed();
  // Below this the room is one column, and what is said about it folds above the messages: the page ends with the composer.
  const narrow = useNarrow(1180);
  // What is on screen counts as read, as far as the thread lacks nothing.
  useEffect(() => { if (visible && whole) markRead(room, whole); }, [room, visible, whole, info?.last]);
  const people = useMemo(() => {
    const seen = new Map<string, Message["from"]>();
    for (const m of messages ?? []) seen.set(m.from.kind === "agent" ? `a${m.from.login}${m.from.task}` : m.from.kind === "person" ? `p${m.from.login}` : `b${m.from.name}`, m.from);
    return [...seen.values()].reverse().slice(0, 20);
  }, [messages]);
  const logins = useMemo(() => [...new Set([...(messages ?? []).flatMap((m) => m.from.kind === "person" && m.from.login ? [m.from.login] : []), ...(task?.contributors ?? [])])].reverse(), [messages, task]);
  const live = task?.live && (task.state === "assigned" || task.state === "waiting");
  const working = item ? itemTasks.filter((c) => c.live && (c.state === "assigned" || c.state === "waiting")) : [];
  const kind = item ? (itemTasks[0]?.kind ?? item.kind) : null;
  // An item's room by topic (one per task, and General); task threads and other rooms are one stream.
  const topics = useTopics(item && !taskId ? messages ?? [] : [], itemTasks);
  const byTopic = item && !taskId && topics.some((t) => t.key !== "general");
  const shown = topic === "all" ? topics : topics.filter((t) => t.key === topic);
  const firstNew = divider === null ? undefined : messages?.find((m) => m.seq > divider && !(m.from.kind === "person" && m.from.login?.toLowerCase() === s.session.user?.login.toLowerCase()));
  // What waits on the viewer in this room (their "Needs you" entries here), and the topics that hold it.
  const here = s.waiting.filter((w) => w.room === room);
  const waitsIn = (t: Topic) => here.filter((w) => t.messages.some((m) => m.seq === w.request)).length;
  const unfolded = (t: Topic) => folds.get(t.key) ?? (t.key === "general" ? t.messages.length > 0 : t.live || waitsIn(t) > 0);
  const isOpen = (t: Topic) => topic !== "all" || unfolded(t);
  const [showing, setShowing] = useState<number | null>(null);
  /** Goes to a message, in whatever topic it is and however far back. */
  const reveal = (seq: number) => {
    const t = topics.find((x) => x.messages.some((m) => m.seq === seq));
    if (t && topic !== "all" && topic !== t.key) setTopic("all");
    if (t && topic !== t.key && !unfolded(t)) setFolds((f) => new Map(f).set(t.key, true));
    stick.to({ id: `m${seq}` });
  };
  // Where a room opens: at the message the address names, else at the first new one, else at its end. The same when a link
  // to a message of this room is followed later.
  const opened = useRef(-1);
  useEffect(() => {
    if (!messages || opened.current === named.nth) return;
    const first = opened.current === -1;
    opened.current = named.nth;
    if (named.seq !== null && messages.some((m) => m.seq === named.seq)) { setShowing(named.seq); reveal(named.seq); }
    else if (first && cameBack() !== null) restore(cameBack()!);
    else if (first) stick.to(firstNew && (!byTopic || isOpen(topics.find((t) => t.messages.includes(firstNew))!)) ? { id: "new" } : "end");
  }, [messages, named]);
  const show = (w: (typeof here)[number]) => {
    reveal(w.request);
    setShowing(w.request);
  };
  // How many came while the reader is further up.
  const [low, setLow] = useState(0);
  useEffect(() => { if (!stick.away) setLow(lastSeq); }, [stick.away, lastSeq]);
  const below = stick.away && low ? (messages ?? []).filter((m) => m.seq > low).length : 0;
  const fold = (t: Topic) => setFolds((f) => new Map(f).set(t.key, !isOpen(t)));
  const postTask = typeof topic === "number" ? topic : undefined;
  const inOthers = isControl && part === "elsewhere", onlyMine = isControl && part === "mine" && !!me;
  const mine = useMemo(() => (isControl && me ? withMe(messages ?? [], me) : []), [isControl, messages, me]);
  const isPr = !!item && !taskId && kind === "pr";
  const lastHub = messages?.filter((m) => m.from.kind === "brain").at(-1)?.seq ?? 0;
  const [held, setHeld] = useHold(repo ?? null, item?.number ?? null, isPr && canDecide);
  const about = (
    <>
        {item ? (
          itemTasks.length > 0 && (
            <Section title={`Tasks · ${itemTasks.length}`} id="r-task" icon={NavIcon.tasks}>
              {itemTasks.slice(0, 8).map((c) => <TaskCard key={c.id} c={c} compact />)}
              {itemTasks.length > 8 && <p className="muted small">and {itemTasks.length - 8} earlier.</p>}
            </Section>
          )
        ) : task && (
          <Section title="Task" id="r-task" icon={NavIcon.tasks}>
            <TaskCard c={task} />
            <p className="small"><StateBadge state={task.state} /> <Link to={taskPath(task.id)}>Journal, handoffs and usage</Link></p>
          </Section>
        )}
        {item && !taskId && <Planned repo={item.repo} number={item.number} />}
        {(leadOf !== null || isControl) && <Decisions room={room} />}
        {leadOf === null && <Section title={`In this room · ${people.length}`} id="r-people" icon={L.Users}>
          {people.length ? <ul className="plain-list">{people.map((f, i) => <li key={i}><Speaker from={f} compact /></li>)}</ul> : <p className="quiet">Nobody has spoken yet.</p>}
        </Section>}
        {info && <p className="muted small">{info.messages} messages{info.last_ts ? `, last ${ago(info.last_ts)}` : ""}.</p>}
        {leadOf !== null ? <p className="muted small">Everything you write here goes to the lead, which answers here: what stands now, new work you want, a project's direction. Choose Decision for what is settled: the lead follows it until a newer one says otherwise. Only you, the lead and the hub's operators read this conversation.</p>
        : isControl ? <p className="muted small">Here the operators, the lead and the advisor talk about what is wider than one issue; about one issue they talk in its room. Choose Decision for what is settled: the lead follows it until a newer one says otherwise. Only they read this.</p>
        : <p className="muted small">A working agent gets what mentions it, answers it, or is said in its own room, at its next step. What reaches no working agent goes to the lead{s.lead ? "" : " (not connected now)"}. Mention <code>@operators</code> or <code>@maintainers</code> to put it on their "Needs you". Everything said here is kept for whoever continues the work.</p>}
        {room !== "#lobby" && <p className="small"><Link to={roomPath("#lobby")}>Lobby</Link></p>}
    </>
  );
  return (
    <div className="page room-page">
      <div className="room-main">
        <div className="page-head">
          <div>
            <p className="label accent">{taskId ? "Task thread" : item ? (kind === "pr" ? "Pull request room" : "Issue room") : leadOf !== null ? "Conversation with the lead" : room === "#lobby" ? "Lobby" : isControl ? "Operators, the lead and the advisor" : "Room"}{info && !info.public && <span className="tag"><Lock aria-hidden="true" /> private</span>}
              {info?.settled && <span className="tag">settled</span>}
              {(info?.unread ?? 0) > 0 && <a className="tag unread-tag" href="#new"><L.BellDot aria-hidden="true" /> {info!.unread} new</a>}</p>
            <h1 className="repo-title">{item ? <>{task?.repo ?? item.repo}#{item.number}</> : task ? <>Thread of <Link to={taskPath(task.id)}>{task.repo}{num(task.number)}</Link></> : leadOf !== null ? (leadOf === me ? "The lead" : <>The lead and @{leadOf}</>) : roomTitle(room)}</h1>
            {(task || item?.title) && <p className="lede">{task?.title ?? item?.title}</p>}
            {(leadOf !== null || isControl) && <><LeadHead /><LeadSession /></>}
            {leadOf !== null && leadOf === me && s.viewer.operator && <p className="room-status"><L.MessagesSquare aria-hidden="true" /><span>You talk with the lead in the <Link to="/lead">Control room</Link> now. This is your earlier conversation.</span></p>}
            {isControl && (
              <p className="room-status"><L.MessagesSquare aria-hidden="true" /><span>
                {advice?.advisors.length ? <>Advisor: {advice.advisors.map((a, i) => <Fragment key={a.name}>{i > 0 && ", "}{a.name}{a.github ? <> (<a href={`https://github.com/${a.github}`} rel="noopener noreferrer">@{a.github}</a>)</> : null}</Fragment>)}. </> : advice ? "Nobody fills the role of advisor now. " : ""}
                What you write here goes to the lead; name <code>@advisor</code>, or answer it, to write to the advisor.{earlier && <> <Link to={roomPath(earlier)}>Your earlier conversation with the lead</Link></>}
              </span></p>
            )}
            {isPr && canDecide && repo && <HoldBar repo={repo} number={item!.number} held={held} onChanged={setHeld} />}
            {!!item && !taskId && kind === "issue" && !!s.session.user && s.viewer.operator && repo && <DraftNotes repo={repo} number={item.number} />}
            {!!item && !taskId && kind === "issue" && !!s.session.user && s.viewer.operator && repo && <DraftSuccessor repo={repo} number={item.number} reload={lastHub} />}
            {info?.settled && (
              <p className="room-status"><L.Archive aria-hidden="true" /><span>This room has settled: its work is over and nothing waits on anyone. Agents no longer post here; a message from you, a new task or the item reopening wakes it.</span></p>
            )}
            {item && !info?.settled && (
              <p className={`room-status ${working.length ? "on" : ""}`}>
                {working.length ? <><span className="dot live" aria-hidden="true" /><L.Bot aria-hidden="true" /><span>{working.map((c) => `@agent:${c.id} (${c.role})`).join(", ")} {working.length === 1 ? "is" : "are"} working now: what you write here reaches {working.length === 1 ? "it" : "them"} at the next step.</span></>
                  : <><L.BrainCircuit aria-hidden="true" /><span>No agent is working on this {kind === "pr" ? "pull request" : "issue"}{s.lead ? "; the lead answers what is said here." : "; no lead is connected right now."}</span></>}
              </p>
            )}
            {task && !item && (
              <p className={`room-status ${live ? "on" : ""}`}>
                {live ? <><span className="dot live" aria-hidden="true" /><L.Bot aria-hidden="true" /><span>@agent:{task.id} is working now: messages here reach it at its next step.</span></>
                  : <><L.BrainCircuit aria-hidden="true" /><span>No agent is working on this task{s.lead ? "; the lead answers what is said here." : "; no lead is connected right now."}</span></>}
              </p>
            )}
            {projectRepo && <p className="head-links"><Link to={`/p/${projectRepo}`}>Project board</Link><a href={`https://github.com/${projectRepo}`} rel="noopener noreferrer">On GitHub</a></p>}
          </div>
        </div>
        {narrow && messages && <details className="room-about"><summary>About this room</summary>{about}</details>}
        {error ? (
          error.code === 4003 ? (
            <Empty pic="journal" title="This room is private.">
              <p>An issue's or pull request's room, like a task's thread, is open to the maintainers of its project, to the people whose agents worked on it and to the hub's operators.{" "}
                {s.session.user ? "Your account is none of these for this task." : s.session.signIn ? <><a href={signInUrl()}>Sign in with GitHub</a> if you are one of them.</> : null}</p>
            </Empty>
          ) : (
            <Empty pic="chat" title="There is no such room on this hub."><p><Link to="/rooms">See the rooms</Link>.</p></Empty>
          )
        ) : messages === null ? (
          <p className="quiet" aria-busy="true">Loading the room...</p>
        ) : (
          <>
            {here.length > 0 && (
              <section className="room-waits" aria-label="Waiting on you here">
                <p className="label accent"><L.HelpCircle aria-hidden="true" /> Waiting on you here · {here.length}</p>
                <ul className="plain-list">
                  {here.map((w) => {
                    const m = messages.find((x) => x.seq === w.request);
                    return (
                      <li key={w.request} className="room-wait">
                        <Speaker from={w.from} compact /> <span className="room-wait-text">{plainText(w.text).slice(0, 220)}{plainText(w.text).length > 220 ? "…" : ""}</span>
                        <span className="room-wait-actions">
                          <button type="button" className="link-btn" onClick={() => show(w)}>Show{w.task !== null ? ` in task ${w.task}` : ""}</button>
                          {m && w.kind !== "approval" && <button type="button" className="btn small" onClick={() => { setAnswering(m); show(w); }}><L.Reply aria-hidden="true" /> Answer</button>}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </section>
            )}
            {isControl && (
              <nav className="topic-strip" aria-label="What to show">
                {([["all", "All", messages.length], ["mine", "Only with me", mine.length], ["elsewhere", "Lead and advisor in rooms of issues", advice?.messages.length ?? 0]] as const).map(([p, label, n]) => (
                  <button key={p} type="button" className={`chip ${part === p ? "on" : ""}`} aria-pressed={part === p} onClick={() => pickPart(p)}>{label}<span className="chip-n">{n}</span></button>
                ))}
              </nav>
            )}
            {inOthers ? (advice?.messages.length ? <Elsewhere messages={advice.messages} /> : <p className="quiet">Nothing said between them there yet.</p>) : byTopic ? (
              <>
                <nav className="topic-strip" aria-label="Topics">
                  <button type="button" className={`chip ${topic === "all" ? "on" : ""}`} aria-pressed={topic === "all"} onClick={() => setTopic("all")}>All</button>
                  {topics.map((t) => (
                    <button key={t.key} type="button" className={`chip ${topic === t.key ? "on" : ""}`} aria-pressed={topic === t.key} onClick={() => setTopic(t.key)}>
                      {t.live && <span className="dot live" aria-hidden="true" />}
                      {waitsIn(t) > 0 && <L.HelpCircle className="chip-wait" aria-label="waits on you" />}
                      {t.key === "general" ? "General" : `${t.task?.role ?? "task"} · ${t.key}`}
                      <span className="chip-n">{t.messages.length}</span>
                    </button>
                  ))}
                </nav>
                {shown.map((t) => (
                  <section key={t.key} className={`topic ${t.live ? "is-live" : ""}`} aria-label={t.key === "general" ? "General" : `Task ${t.key}`}>
                    <TopicHead t={t} open={isOpen(t)} onToggle={() => fold(t)} onOpen={topic === "all" ? () => setTopic(t.key) : undefined} waits={waitsIn(t)} />
                    {isOpen(t) && (t.messages.length
                      ? <Thread room={room} messages={t.messages} canDecide={canDecide} onAnswer={setAnswering} deliveries={deliveries} since={firstNew && t.messages.includes(firstNew) ? divider : null} tags={false} named={showing} />
                      : <p className="quiet topic-empty">Nothing said in this topic yet.</p>)}
                  </section>
                ))}
              </>
            ) : <Thread room={room} messages={onlyMine ? mine : messages} canDecide={canDecide} onAnswer={setAnswering} deliveries={deliveries} since={divider} named={showing} />}
            <div className="compose-wrap">
              {stick.away && <button type="button" className={`btn small to-end${below ? " has-new" : ""}`} onClick={() => stick.to("end")}><L.ArrowDown aria-hidden="true" /> {below ? `${below} new` : "Latest"}</button>}
              {byTopic && !answering && (
                <p className="topic-target muted small">{typeof topic === "number"
                  ? <>Posting in the topic of task {topic}{isLive(s.work.get(topic)) ? ": its agent gets it at its next step." : "."}</>
                  : <>Posting in General. Pick a topic above to write to one task's agent.</>}</p>
              )}
              <Composer key={`${answering?.seq ?? 0} ${topic}`} room={room} obsolete={obsolete} replyTo={answering} people={logins} task={postTask} onPosted={() => { setAnswering(null); if (inOthers) pickPart("all"); stick.to("end"); }} onCancel={() => setAnswering(null)} />
            </div>
          </>
        )}
      </div>
      {!narrow && <aside className="room-side" aria-label="About this room">{about}</aside>}
    </div>
  );
}

/** Why the lead cannot answer now (lead.status), in a few words, with the next try. */
export function leadDown(st: LeadStatus | null): string | null {
  if (st?.state !== "unavailable") return null;
  const next = typeof st.retry_at === "number" && st.retry_at > Date.now() ? `, next try in ${Math.max(1, Math.round((st.retry_at - Date.now()) / 60_000))} min` : "";
  return `${st.reason ?? "its model does not answer"}${next}`;
}

type LeadView = { online: boolean; can_restart: boolean; started_at: number | null; hub: string | null; restart: { asked_at: number; now: boolean; by: string } | null };

/** When the lead opened its session, and starting it again: for the operators (lead.view, lead.restart). */
function LeadSession() {
  const s = useHub();
  const [v, setV] = useState<LeadView | null>(null), [error, setError] = useState(""), [busy, setBusy] = useState(false);
  useTick(30_000);
  const live = s.status === "live" && s.viewer.operator;
  async function ask(method: "lead.view" | "lead.restart", params: { now?: boolean } = {}) {
    if (method === "lead.restart") setBusy(true);
    try { setV(await call<LeadView>(method, params)); setError(""); }
    catch (e) { setError(e instanceof HubError ? e.message : "Could not reach the hub"); }
    finally { setBusy(false); }
  }
  useEffect(() => { if (live) void ask("lead.view"); }, [live, s.lead]);
  // A restart under way is followed until it is done.
  useEffect(() => {
    if (!live || !v?.restart) return;
    const t = window.setInterval(() => void ask("lead.view"), 2000);
    return () => window.clearInterval(t);
  }, [live, !!v?.restart]);
  if (!live || !v) return null;
  return (
    <p className="room-status lead-session" aria-live="polite">
      {v.started_at && <span>Session opened {ago(v.started_at)}{v.hub ? <> with the tools of <code>{v.hub}</code></> : null}.</span>}
      {v.restart
        ? <span>{v.restart.now ? "Restarting now." : "It restarts when its turn ends."}</span>
        : v.can_restart && <button type="button" className="link-btn" disabled={busy} onClick={() => void ask("lead.restart")} title="Opens its session again with the hub's tools of now. It keeps the conversation.">Restart the lead</button>}
      {v.restart && !v.restart.now && <button type="button" className="link-btn" disabled={busy} onClick={() => void ask("lead.restart", { now: true })} title="Cuts the turn it is in; its events are told again">Do not wait for the turn</button>}
      {error && <span className="error">{error}</span>}
    </p>
  );
}

/** Who the lead is and whether it listens now, at the top of a conversation with it; short: that alone. */
export function LeadHead({ short = false }: { short?: boolean }) {
  const s = useHub();
  useTick(30_000);
  const who = s.leadWho;
  const down = leadDown(s.leadStatus);
  if (s.lead && down)
    return (
      <p className="room-status is-down">
        {who.github ? <Avatar login={who.github} size={20} /> : <L.BrainCircuit aria-hidden="true" />}
        <L.TriangleAlert aria-hidden="true" />
        <span>The lead{who.name ? ` (${who.name})` : ""} is connected but cannot answer now: {down}. What you write here waits for it.</span>
      </p>
    );
  return (
    <p className={`room-status ${s.lead ? "on" : ""}`}>
      {who.github ? <Avatar login={who.github} size={20} /> : <L.BrainCircuit aria-hidden="true" />}
      {s.lead ? <span className="dot live" aria-hidden="true" /> : null}
      <span>{s.lead
        ? <>The lead{who.name ? ` (${who.name})` : ""} is listening{short ? "." : ": it answers here, and can give work, ask people and hold merges for you."}</>
        : <>The lead{who.name ? ` (${who.name})` : ""} is not connected right now{short ? "." : "; it reads what you write here when it is back."}</>}</span>
    </p>
  );
}

/** What was recorded as decided in this conversation (decisions.list), newest first. */
function Decisions({ room }: { room: string }) {
  const { data, error } = useHubQuery<{ decisions: { seq: number; ts: number; text: string; by: { login?: string; name?: string; kind?: string }; message: number }[] }>("decisions.list", { room });
  const list = data?.decisions ?? (error ? [] : null);
  return (
    <Section title={`Decisions${list?.length ? ` · ${list.length}` : ""}`} id="r-decisions" icon={L.BookmarkCheck}>
      {list === null ? <p className="quiet" aria-busy="true">Loading...</p>
        : list.length ? (
          <ul className="plain-list decisions">
            {list.map((d) => (
              <li key={d.seq}>
                <a href={`#m${d.message}`}>{d.text}</a>
                <span className="muted small"> · {d.by.login ? `@${d.by.login}` : "the lead"}, {ago(d.ts)}</span>
              </li>
            ))}
          </ul>
        ) : <p className="quiet">Nothing recorded yet. Send a message as a Decision, or ask the lead to record what you settled.</p>}
    </Section>
  );
}

/** Where the signed-in person talks with the lead (/lead): the control room for an operator, else their own conversation. */
export function LeadView() {
  const s = useHub();
  if (!s.session.user)
    return (
      <div className="page">
        <Empty pic="chat" title="Sign in to talk with the lead.">
          <p>{s.session.signIn ? <><a href={signInUrl()}>Sign in with GitHub</a>: the lead, the hub's coordinating agent, is always here to discuss what stands, new work and your projects' direction.</> : "This hub has no web sign-in."}</p>
        </Empty>
      </div>
    );
  return <Room room={leadRoomFor(s.viewer.operator, s.session.user.login)} />;
}

/** An item's planned steps (plans.list): work the lead put in the graph ahead, given by the hub once nothing it waits for is open. */
function Planned({ repo, number }: { repo: string; number: number }) {
  const list = useHubQuery<{ plans: { ref: string; role: string; why: string; by: string; state: string; detail: string | null; waits_for: string[] }[] }>("plans.list", { repo, number }).data?.plans ?? [];
  if (!list.length) return null;
  return (
    <Section title={`Planned · ${list.length}`} id="r-planned" icon={L.Route}>
      <ul className="plain-list decisions">
        {list.map((p) => (
          <li key={p.ref}>
            <RoleTag role={p.role} /> <span className="muted small">{p.ref}</span>
            <p className="small">{plannedStatus(p)}</p>
            <p className="muted small">{p.why}</p>
          </li>
        ))}
      </ul>
    </Section>
  );
}

/** The pictures a message being written holds, small, so the writer sees what goes with it. */
function Pictures({ text }: { text: string }) {
  const pics = [...text.matchAll(PICTURE)].map((m) => m[2]!);
  if (!pics.length) return null;
  return <div className="compose-pics">{pics.map((u) => <img key={u} src={u} alt="" loading="lazy" decoding="async" />)}</div>;
}
