import * as L from "lucide-react";
import { useEffect, useState } from "react";
import { call, callWhenLive, signInUrl, useHub } from "../hub";
import { ago } from "../format";
import { projectPath, roomPath, taskPath } from "../route";
import { Empty, Link, Section } from "../ui";

// The lead's memory (HUB.md, The lead's memory): what leads noted for the sessions after them. Operators read, search and
// correct it; a search answers with decisions and task reports too, as the lead's own does.
type Note = { id: number; repo: string | null; title: string; text: string; by: string; created_at: number; updated_at: number; topics: string[]; links: string[]; closed?: string[]; via?: string };
type Found = { notes: Note[]; linked?: Note[]; topics?: { topic: string; notes: number[] }[]; decisions?: { at: number; room: string; text: string }[];
  reports?: { task: number; item: string; title: string; role: string; verdict: string | null; ended_at: number | null; text: string; more?: number }[];
  messages?: { seq: number; room: string; at: number; from: string; text: string }[]; items?: { item: string; kind: string; title: string; state: string }[] };

// What a note is tied to in the work graph: an item, a task or another note. Items and tasks open; a note shows what is around it.
function Tie({ to, walk }: { to: string; walk: (at: string) => void }) {
  const item = /^(.+)#(\d+)$/.exec(to), task = /^task:(\d+)$/.exec(to);
  if (item) return <Link to={roomPath(`#${item[1]}/${item[2]}`)}>{to}</Link>;
  if (task) return <Link to={taskPath(Number(task[1]))}>task {task[1]}</Link>;
  return <button type="button" className="linkish" onClick={() => walk(to)}>{to.replace(":", " ")}</button>;
}

const words = (s: string) => s.split(/[,\s]+/).filter(Boolean);
function Form({ note, projects, done, cancel }: { note?: Note; projects: string[]; done: () => void; cancel: () => void }) {
  const [title, setTitle] = useState(note?.title ?? "");
  const [text, setText] = useState(note?.text ?? "");
  const [repo, setRepo] = useState(note?.repo ?? "");
  const [topics, setTopics] = useState(note?.topics.join(", ") ?? "");
  const [about, setAbout] = useState(note?.links.join(", ") ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const save = async () => {
    setBusy(true); setError("");
    try { await call("memory.keep", { title, text, repo: repo || null, topics: words(topics), about: words(about), ...note ? { id: note.id } : {} }); done(); } catch (e) { setError((e as Error).message); setBusy(false); }
  };
  return (
    <form className="note-form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <input autoFocus aria-label="Title" placeholder="The fact in one line" maxLength={120} value={title} onChange={(e) => setTitle(e.target.value)} />
      <textarea aria-label="Text" rows={4} placeholder="Why it is so, and where it shows (#12, task:345)" value={text} onChange={(e) => setText(e.target.value)} />
      <input aria-label="Topics" placeholder="Topics: joins, flaky-tests" value={topics} onChange={(e) => setTopics(e.target.value)} />
      <input aria-label="About" placeholder="About: owner/repo#12, task:345, note:5" value={about} onChange={(e) => setAbout(e.target.value)} />
      <p className="actions">
        <select className="small" aria-label="Project" value={repo} onChange={(e) => setRepo(e.target.value)}>
          <option value="">every project</option>{[...new Set([...projects.map((p) => p.toLowerCase()), ...repo ? [repo] : []])].map((p) => <option key={p} value={p}>{p}</option>)}
        </select>
        <button type="submit" className="btn small" disabled={busy || !title.trim() || !text.trim()}>Save</button>
        <button type="button" className="btn small quiet" onClick={cancel}>Cancel</button>
      </p>
      {error && <p className="error small">{error}</p>}
    </form>
  );
}

function NoteItem({ n, projects, reload, walk, topic }: { n: Note; projects: string[]; reload: () => void; walk: (at: string) => void; topic: (t: string) => void }) {
  const [edit, setEdit] = useState(false);
  const [sure, setSure] = useState(false);
  const [error, setError] = useState("");
  if (edit) return <li className="finding note"><Form note={n} projects={projects} done={() => { setEdit(false); reload(); }} cancel={() => setEdit(false)} /></li>;
  const forget = () => call("memory.forget", { id: n.id }).then(reload, (e) => setError((e as Error).message));
  return (
    <li className="finding note">
      <p><strong>{n.title}</strong> <span className="muted small">#{n.id}</span></p>
      <p className="note-text">{n.text}</p>
      <p className="muted small">{n.repo ? <Link to={projectPath(n.repo)}>{n.repo}</Link> : "Every project"}{` · ${n.by}, ${ago(n.updated_at)}`}{n.via && ` · found through ${n.via.replace(/^(topic|note|task):/, "$1 ")}`}</p>
      {(n.topics.length > 0 || n.links.length > 0) && <p className="note-ties small">{n.topics.map((t) => <button type="button" className="tag" key={t} onClick={() => topic(t)}>{t}</button>)}{n.links.map((l) => <span key={l}><Tie to={l} walk={walk} />{n.closed?.includes(l) && <span className="muted"> closed</span>}</span>)}</p>}
      <p className="actions">
        <button type="button" className="btn small" onClick={() => walk(`note:${n.id}`)}><L.Waypoints aria-hidden="true" /> Around it</button>
        <button type="button" className="btn small" onClick={() => setEdit(true)}><L.Pencil aria-hidden="true" /> Edit</button>
        {sure ? <><button type="button" className="btn small" onClick={() => void forget()}>Yes, forget it</button><button type="button" className="btn small quiet" onClick={() => setSure(false)}>Cancel</button></>
          : <button type="button" className="btn small" onClick={() => setSure(true)}><L.X aria-hidden="true" /> Forget</button>}
      </p>
      {error && <p className="error small">{error}</p>}
    </li>
  );
}

export function MemoryView() {
  const s = useHub(), may = !!s.viewer.operator;
  const [typed, setTyped] = useState("");
  const [query, setQuery] = useState("");
  const [data, setData] = useState<Found | null>(null);
  const [error, setError] = useState("");
  const [topic, setTopic] = useState("");
  const [at, setAt] = useState("");
  const [topics, setTopics] = useState<{ topic: string; notes: number[] }[]>([]);
  const [adding, setAdding] = useState(false);
  const [n, setN] = useState(0);
  const reload = () => setN((x) => x + 1);
  useEffect(() => { const t = setTimeout(() => setQuery(typed.trim()), 300); return () => clearTimeout(t); }, [typed]);
  useEffect(() => {
    if (!may) return;
    let off = false;
    callWhenLive<Found>("memory.list", at ? { at } : { ...query ? { query } : {}, ...topic ? { topic } : {} }).then((r) => { if (!off) { setData(r); setError(""); if (!at && !query && !topic) setTopics(r.topics ?? []); } }, (e) => { if (!off) setError((e as Error).message); });
    return () => { off = true; };
  }, [query, topic, at, n, may]);
  const walk = (v: string) => setAt(v), byTopic = (v: string) => { setAt(""); setTopic(v); };
  const item = (x: Note) => <NoteItem key={x.id} n={x} projects={s.projects} reload={reload} walk={walk} topic={byTopic} />;
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <p className="label accent">Lead's memory</p>
          <h1>What the lead keeps in mind</h1>
          <p className="lede">The lead's session ends when it grows long. These notes are what it learned and the next one starts with. Correct what is wrong. A search also looks through decisions, task reports, rooms and the titles of issues and pull requests, as the lead's does.</p>
        </div>
      </div>
      {!may ? (
        <Empty pic="journal" title="For the hub's operators."><p>{s.session.user ? "The lead's notes are shown to the hub's operators." : <><a href={signInUrl()}>Sign in</a> as an operator to see them.</>}</p></Empty>
      ) : <>
        <Section title={data ? `Notes · ${data.notes.length}` : "Notes"} id="m-notes" icon={L.NotebookPen}
          action={<span className="filters">
            <input className="small" type="search" aria-label="Search" placeholder="Search" value={typed} onChange={(e) => { setAt(""); setTyped(e.target.value); }} />
            <button type="button" className="btn small" onClick={() => setAdding(true)}><L.Plus aria-hidden="true" /> Add</button>
          </span>}>
          {topics.length > 0 && <p className="note-ties small">{topics.map((t) => <button type="button" className={`tag${topic === t.topic ? " on" : ""}`} aria-pressed={topic === t.topic} key={t.topic} onClick={() => byTopic(topic === t.topic ? "" : t.topic)}>{t.topic} {t.notes.length}</button>)}</p>}
          {at && <p className="quiet">Around {at.replace(":", " ")} in the work graph. <button type="button" className="linkish" onClick={() => setAt("")}>Show all</button></p>}
          {adding && <Form projects={s.projects} done={() => { setAdding(false); reload(); }} cancel={() => setAdding(false)} />}
          {error ? <p className="quiet">{error}</p> : !data ? <p className="quiet">Loading…</p> : data.notes.length
            ? <ul className="plain-list findings">{data.notes.map(item)}</ul>
            : <p className="quiet">{at ? "Nothing else is tied to it." : query ? "No note says that." : "No notes yet."}</p>}
        </Section>
        {!!data?.linked?.length && <Section title="Linked to what was found" id="m-linked" icon={L.Waypoints}><ul className="plain-list findings">{data.linked.map(item)}</ul></Section>}
        {!!data?.decisions?.length && <Section title="Decisions" id="m-decisions" icon={L.Gavel}>
          <ul className="plain-list findings">{data.decisions.map((d) => <li className="finding note" key={`${d.at}${d.room}`}><p>{d.text}</p><p className="muted small"><Link to={roomPath(d.room)}>{d.room}</Link> · {ago(d.at)}</p></li>)}</ul>
        </Section>}
        {!!data?.reports?.length && <Section title="Task reports" id="m-reports" icon={L.FileText}>
          <ul className="plain-list findings">{data.reports.map((r) => <li className="finding note" key={r.task}><p><Link to={taskPath(r.task)}>{r.item} {r.role}</Link>: {r.title}</p><p className="note-text">{r.text}</p>{r.ended_at && <p className="muted small">{ago(r.ended_at)}{r.more ? ` · ${r.more} more report${r.more === 1 ? "" : "s"} on it say so` : ""}</p>}</li>)}</ul>
        </Section>}
        {!!data?.messages?.length && <Section title="Said in rooms" id="m-messages" icon={L.MessagesSquare}>
          <ul className="plain-list findings">{data.messages.map((x) => <li className="finding note" key={x.seq}><p className="note-text">{x.text}</p><p className="muted small">{x.from} in <Link to={roomPath(x.room)}>{x.room}</Link> · {ago(x.at)}</p></li>)}</ul>
        </Section>}
        {!!data?.items?.length && <Section title="Issues and pull requests" id="m-items" icon={L.CircleDot}>
          <ul className="plain-list findings">{data.items.map((x) => <li className="finding note" key={x.item}><p><Link to={roomPath(`#${x.item.replace("#", "/")}`)}>{x.item}</Link> {x.title} <span className="muted small">{x.state}</span></p></li>)}</ul>
        </Section>}
      </>}
    </div>
  );
}
