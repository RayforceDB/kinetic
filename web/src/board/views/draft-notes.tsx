import * as L from "lucide-react";
import { useEffect, useState } from "react";
import { call, callWhenLive, HubError } from "../hub";

// A draft's migration notes before its first publication (HUB.md, Correcting migration notes on the board): for the
// hub's operators signed in, in the issue's room. Each revision's BREAKING CHANGE: lines with their pins and validity,
// and the refusal its publication waits on. An operator selects lines to retire and the one line of the latest revision
// that stays instead, previews the notes before and after, and records the correction. Recording publishes nothing: the
// lead retries the publication (draft_publish).

type Pin = { revision: number; index: number; digest: string };
type Line = { index: number; digest: string; length: number; valid: boolean; text: string | null; corrected?: "replaced" | "superseded"; superseded_by?: Pin };
type View = {
  repo: string; number: number; state: "open" | "published" | "closed"; revision: number;
  revisions: { n: number; task: string; lines: Line[] }[];
  corrections: { revision: number; replaces: (Pin & { superseded_by?: Pin })[]; text?: string; why: string; by: { login?: string; token?: string } }[];
  publication: { published: boolean; pull_url: string | null; refused: { task: string; revision: number; error: string } | null; retry: boolean; prepared: boolean; corrected_since_refusal: boolean };
};
type Notes = { notes: string[] } | { refused: string };
type Preview = { fingerprint: string; before: Notes; after: Notes; already?: boolean };

const errorText = (e: unknown) => (e instanceof HubError ? e.message : "Could not reach the hub");
const key = (p: { revision: number; index: number }) => `${p.revision}:${p.index}`;
const short = (d: string) => d.slice(0, 12);

function NotesOf({ n, label }: { n: Notes; label: string }) {
  return (
    <div className="draft-notes-side">
      <p className="label">{label}</p>
      {"refused" in n ? <p className="error">Refused: {n.refused}</p>
        : n.notes.length ? <ul className="plain-list">{n.notes.map((t) => <li key={t}><code>BREAKING CHANGE: {t}</code></li>)}</ul>
        : <p className="muted">No migration notes.</p>}
    </div>
  );
}

/** Where the draft's publication stands, in plain words. */
function Publication({ v }: { v: View }) {
  const p = v.publication;
  if (p.published) return <p className="room-status"><L.GitPullRequest aria-hidden="true" /><span>Published as <a href={p.pull_url ?? undefined} rel="noopener noreferrer">{p.pull_url}</a>: its migration notes are no longer corrected here.</span></p>;
  return (
    <p className="room-status">
      <L.CircleAlert aria-hidden="true" />
      <span>Not published.{" "}
        {p.refused ? <>Its first publication of revision {p.refused.revision} (task {p.refused.task}) was refused: {p.refused.error}. {p.corrected_since_refusal ? "A correction was recorded since; the refusal stands until " : "It waits for "}the lead's explicit retry (draft_publish).</>
          : p.prepared ? <>Its publication prepared its commit: its migration notes are fixed and cannot be corrected here.</>
          : <>A correction recorded here publishes nothing.</>}
      </span>
    </p>
  );
}

export function DraftNotes({ repo, number, reload }: { repo: string; number: number; reload: number }) {
  const [view, setView] = useState<View | null>(null);
  const [retire, setRetire] = useState<Set<string>>(new Set());
  const [stays, setStays] = useState<number | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [why, setWhy] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const load = () => callWhenLive<View>("draft.migration", { repo, number }).then(setView, () => setView(null));
  useEffect(() => { void load(); }, [repo, number, reload]);
  // Nothing is chosen for the operator: a change of the draft clears the selection and the preview.
  useEffect(() => { setRetire(new Set()); setStays(null); setPreview(null); }, [view?.revision, view?.corrections.length]);
  if (!view || view.state === "closed" || !view.revisions.some((r) => r.lines.length)) return null;
  const latest = view.revisions.find((r) => r.n === view.revision);
  const pins = (): Pin[] => view.revisions.flatMap((r) => r.lines.filter((l) => retire.has(key({ revision: r.n, index: l.index }))).map((l) => ({ revision: r.n, index: l.index, digest: l.digest })));
  const successor = latest?.lines.find((l) => l.index === stays);
  const selection = () => ({ repo, number, revision: view.revision, retire: pins(), successor: { index: successor!.index, digest: successor!.digest } });
  const open = view.state === "open" && !view.publication.prepared;
  const act = async (fn: () => Promise<void>) => { setBusy(true); setError(""); setDone(""); try { await fn(); } catch (e) { setError(errorText(e)); } finally { setBusy(false); } };
  const toggle = (k: string) => { setPreview(null); setRetire((s) => { const n = new Set(s); n.has(k) ? n.delete(k) : n.add(k); return n; }); };
  const show = () => act(async () => setPreview(await call<Preview>("draft.migration_preview", selection())));
  const record = () => act(async () => {
    const r = await call<{ already?: boolean }>("draft.migration_correct", { ...selection(), fingerprint: preview!.fingerprint, why: why.trim() });
    setDone(r.already ? "This correction was already recorded." : "Correction recorded. The draft is not published: the lead is told, and publication needs an explicit retry (draft_publish).");
    setWhy(""); await load();
  });
  return (
    <section className="draft-notes" aria-label="Migration notes before the first publication">
      <p className="label accent"><L.FileWarning aria-hidden="true" /> Migration notes of the draft (operators)</p>
      <Publication v={view} />
      {view.corrections.length > 0 && (
        <ul className="plain-list small">
          {view.corrections.map((c, i) => (
            <li key={i}>Correction recorded by {c.by.login ?? c.by.token ?? "someone"} as of revision {c.revision}: {c.replaces.map((r) => `revision ${r.revision}'s line ${r.index}${r.superseded_by ? ` retired for revision ${r.superseded_by.revision}'s line ${r.superseded_by.index}` : " replaced"}`).join("; ")}. Why: {c.why}</li>
          ))}
        </ul>
      )}
      {view.revisions.filter((r) => r.lines.length).map((r) => (
        <div key={r.n} className="draft-notes-rev">
          <p className="label">Revision {r.n}{r.n === view.revision ? " (latest)" : ""} · task {r.task}</p>
          <ul className="plain-list">
            {r.lines.map((l) => {
              const k = key({ revision: r.n, index: l.index });
              const may = r.n === view.revision && l.valid && !l.corrected;
              return (
                <li key={k} className={`draft-line ${l.valid ? "" : "invalid"}`}>
                  {open && !l.corrected && <label><input type="checkbox" checked={retire.has(k)} disabled={stays === l.index && r.n === view.revision} onChange={() => toggle(k)} /> Retire</label>}
                  {open && may && <label><input type="radio" name={`stays-${repo}-${number}`} checked={stays === l.index} disabled={retire.has(k)} onChange={() => { setPreview(null); setStays(l.index); }} /> Stays instead</label>}
                  <span className="muted small">line {l.index} · sha256 {short(l.digest)} · {l.length} characters · {l.valid ? "valid" : "invalid"}{l.corrected ? ` · ${l.corrected === "superseded" ? "retired" : "replaced"}` : ""}</span>
                  {l.text !== null ? <code>{l.text}</code> : <span className="muted small">Not valid migration text (1 to 500 characters on one line); not shown.</span>}
                </li>
              );
            })}
          </ul>
        </div>
      ))}
      {open && (
        <div className="draft-notes-act">
          <button type="button" className="btn small" disabled={busy || !retire.size || !successor} onClick={show}>{busy && !preview ? "Previewing..." : "Preview"}</button>
          {!successor && <span className="muted small">Select the lines to retire and the line of revision {view.revision} that stays instead.</span>}
        </div>
      )}
      {preview && (
        <form className="draft-notes-preview" onSubmit={(e) => { e.preventDefault(); if (why.trim()) void record(); }}>
          <div className="draft-notes-sides"><NotesOf n={preview.before} label="Now" /><NotesOf n={preview.after} label="After the correction" /></div>
          {preview.already ? <p className="muted">This correction is already recorded.</p> : <>
            <label className="sr-only" htmlFor={`why-${repo}-${number}`}>Why</label>
            <input id={`why-${repo}-${number}`} value={why} maxLength={500} placeholder="Why these lines retire (kept in the audit and said in the room)" onChange={(e) => setWhy(e.target.value)} />
            <button type="submit" className="btn small primary" disabled={busy || !why.trim()}>{busy ? "Recording..." : "Record correction"}</button>
            <p className="muted small">Recording publishes nothing and writes nothing to GitHub; the refusal stays until the lead retries the publication.</p>
          </>}
        </form>
      )}
      {done && <p role="status">{done}</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}
