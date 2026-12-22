import * as L from "lucide-react";
import { useEffect, useState } from "react";
import { call, callWhenLive, HubError } from "../hub";

// A metadata-only commit on a published draft's branch (HUB.md, Drafts, #166):
// for the hub's operators signed in, in the issue's room. Someone pushed one commit on the head Kinetic last wrote,
// changing no file, and the next revision's publication is refused. Check reads the branch on GitHub and shows the
// commit with its pins, or why it cannot be acknowledged; nothing is recorded. Acknowledge records it for the latest
// revision only: nothing is written to GitHub and nothing is published; the lead publishes (draft_publish).

type Successor = {
  repo: string; number: number; revision: number; pull_url: string; branch: string; parent: string; child: string; tree: string;
  message: { subject: string; length: number; closes: boolean; credit: number; breaking: number; text: string };
  author: Signature | null; committer: Signature | null; commit_url: string; fingerprint: string; already?: boolean;
};
type Signature = { name: string; email: string; date: string };

const errorText = (e: unknown) => (e instanceof HubError ? e.message : "Could not reach the hub");
const short = (s: string) => s.slice(0, 12);
// Someone's name and address as git recorded them: untrusted text, shown as text only.
const signed = (p: Signature | null) => (p ? `${p.name} <${p.email}>${p.date ? `, ${p.date}` : ""}` : "not given");

export function DraftSuccessor({ repo, number, reload }: { repo: string; number: number; reload: number }) {
  // Shown for a published draft only (its state read from the hub, not from GitHub).
  const [published, setPublished] = useState(false);
  const [preview, setPreview] = useState<Successor | null>(null);
  const [why, setWhy] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  useEffect(() => {
    callWhenLive<{ state: string }>("draft.migration", { repo, number }).then((v) => setPublished(v.state === "published"), () => setPublished(false));
    // Anything the hub says in the room may have changed the draft: the preview is read again, never kept.
    setPreview(null);
  }, [repo, number, reload]);
  if (!published) return null;
  const act = async (fn: () => Promise<void>) => { setBusy(true); setError(""); setDone(""); try { await fn(); } catch (e) { setError(errorText(e)); } finally { setBusy(false); } };
  const check = () => act(async () => { setPreview(null); setPreview(await call<Successor>("draft.successor", { repo, number })); });
  const acknowledge = () => act(async () => {
    const p = preview!;
    const r = await call<{ already?: boolean }>("draft.successor_acknowledge", { repo, number, revision: p.revision, parent: p.parent, child: p.child, fingerprint: p.fingerprint, why: why.trim() });
    setDone(r.already ? "This commit was already acknowledged for this revision." : "Acknowledged. Nothing was written to GitHub and nothing is published: the lead is told, and publishes with its own draft_publish (the hub does not publish on top of it by itself).");
    setWhy(""); setPreview(null);
  });
  return (
    <section className="draft-notes" aria-label="A commit on the draft's branch">
      <p className="label accent"><L.GitCommitVertical aria-hidden="true" /> Someone else's commit on the draft's branch (operators)</p>
      <div className="draft-notes-act">
        <button type="button" className="btn small" disabled={busy} onClick={check}>{busy && !preview ? "Checking..." : "Check the branch"}</button>
        <span className="muted small">One commit on the head Kinetic last wrote that changes no file can be acknowledged, so the latest revision goes on top of it.</span>
      </div>
      {preview && (
        <form className="draft-notes-preview" onSubmit={(e) => { e.preventDefault(); if (why.trim()) void acknowledge(); }}>
          <ul className="plain-list small">
            <li>Commit <code>{short(preview.child)}</code> on <code>{preview.branch}</code> of <a href={preview.pull_url} rel="noopener noreferrer">{preview.pull_url}</a>, on <code>{short(preview.parent)}</code> Kinetic last wrote, same tree <code>{short(preview.tree)}</code></li>
            <li>Pinned commit: <a href={preview.commit_url} rel="noopener noreferrer">{preview.commit_url}</a></li>
            <li>Author: <span className="mono">{signed(preview.author)}</span></li>
            <li>Committer: <span className="mono">{signed(preview.committer)}</span></li>
            <li>Its message ({preview.message.length} characters{preview.message.closes ? ", closes only this issue" : ""}{preview.message.credit ? `, ${preview.message.credit} co-author line${preview.message.credit === 1 ? "" : "s"} within the draft's credit` : ""}{preview.message.breaking ? `, ${preview.message.breaking} migration line${preview.message.breaking === 1 ? "" : "s"} already in the draft's notes` : ""}), in full, as written (not rendered):
              <pre className="draft-successor-message">{preview.message.text}</pre>
            </li>
            <li>For revision {preview.revision}, the latest: its publication goes on top of this commit as a fast forward, the commit kept.</li>
          </ul>
          {preview.already ? <p className="muted">This commit is already acknowledged for revision {preview.revision}.</p> : <>
            <label className="sr-only" htmlFor={`succ-why-${repo}-${number}`}>Why</label>
            <input id={`succ-why-${repo}-${number}`} value={why} maxLength={500} placeholder="Why this commit may stay (kept in the audit and said in the room)" onChange={(e) => setWhy(e.target.value)} />
            <button type="submit" className="btn small primary" disabled={busy || !why.trim()}>{busy ? "Acknowledging..." : "Acknowledge"}</button>
            <p className="muted small">Acknowledging writes nothing to GitHub and publishes nothing, and the hub never publishes on top of it by itself; only the lead's own draft_publish does, and checks the branch, the commit and every gate again.</p>
          </>}
        </form>
      )}
      {done && <p role="status">{done}</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}
