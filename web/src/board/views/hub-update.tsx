import { ArrowUpCircle, RefreshCw, Server } from "lucide-react";
import { useEffect, useState } from "react";
import { call, HubError } from "../hub";
import { Section } from "../ui";

type UpdateStatus = {
  running: string | null;
  automatic: boolean;
  phase: string;
  target: string | null;
  detail: string;
  at: number;
};

const unavailable = (s: UpdateStatus) => s.phase === "unavailable" || s.phase === "unsupported";
const inProgress = (status: UpdateStatus) =>
  ["queued", "checking", "pulling", "updating"].includes(status.phase);

// Nodes mounts this only for a connected operator. Reconnecting reads status
// again; never replay an update request, even if the restart lost its reply.
export function HubUpdate() {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [busy, setBusy] = useState<"checking" | "requesting" | null>("checking");
  const [error, setError] = useState("");
  const [unsupported, setUnsupported] = useState(false);

  const [followUp, setFollowUp] = useState<{ at: number; remaining: number } | null>(null);

  async function run(method: "hub.update.status" | "hub.update") {
    if (method === "hub.update" && !confirm("Install the newest release now? The hub restarts and disconnects everyone for a few seconds; if the new release does not start, it goes back to this one.")) return;
    setBusy(method === "hub.update" ? "requesting" : "checking");
    setError("");
    try {
      const next = await call<UpdateStatus>(method, {});
      setStatus(next);
      // The child forwards the request and immediately returns its cached snapshot.
      // Only a subsequent status read can report the outcome.
      if (unavailable(next)) setFollowUp(null);
      else if (method === "hub.update") setFollowUp({ at: next.at, remaining: 5 });
      else setFollowUp(prev => {
        if (!prev || (next.at > prev.at && !inProgress(next))) return null;
        return { ...prev, remaining: Math.max(0, prev.remaining - 1) };
      });
    } catch (e) {
      if (e instanceof HubError && e.code === -32601) setUnsupported(true);
      else setError(e instanceof HubError ? e.message : "Could not reach the hub.");
    } finally {
      setBusy(null);
    }
  }
  useEffect(() => { void run("hub.update.status"); }, []);

  useEffect(() => {
    if (!followUp?.remaining || busy || error || unsupported) return;
    const timer = window.setTimeout(() => void run("hub.update.status"), 1500);
    return () => window.clearTimeout(timer);
  }, [followUp, busy, error, unsupported]);

  const disabled = unsupported || (status && unavailable(status));
  const pending = status && inProgress(status);
  const stale = followUp && status && status.at <= followUp.at;
  return (
    <Section title="Hub update" id="hub-update" icon={Server}>
      <div aria-live="polite" aria-busy={!!busy}>
        {stale && !unsupported && (
          <p className="quiet">Update request sent. {followUp.remaining && !error ? "Waiting for a new status…" : "No new status yet. Refresh to check again."}</p>
        )}
        {status && !stale && (
          <dl className="facts">
            <div><dt>Running</dt><dd><code>{status.running ?? "Unknown"}</code></dd></div>
            <div><dt>Automatic updates</dt><dd>{status.automatic ? "On" : "Off"}</dd></div>
            <div><dt>Phase</dt><dd>{status.phase}</dd></div>
            <div><dt>Newest release</dt><dd>{status.target ? <code>{status.target}</code> : "This one"}</dd></div>
            {status.detail && <div><dt>Detail</dt><dd className="wait-text">{status.detail}</dd></div>}
            <div><dt>Last status</dt><dd>{status.at ? new Date(status.at).toLocaleString() : "Not yet reported"}</dd></div>
          </dl>
        )}
        {disabled && <p className="quiet">This hub has no host updater: it was not installed with <code>install.sh --hub</code>, so it is updated by hand (HUB.md, Updates).</p>}
        {error && <p className="error">{error}</p>}
      </div>
      {!unsupported && (
        <div className="row-actions">
          <button type="button" className="btn upd" disabled={!status || !!busy || !!pending || !!followUp?.remaining || disabled || !!error} onClick={() => void run("hub.update")}>
            <ArrowUpCircle aria-hidden="true" /> {busy === "requesting" ? "Requesting update…" : pending ? "Update in progress…" : "Update this hub"}
          </button>
          <button type="button" className="btn" disabled={!!busy} onClick={() => void run("hub.update.status")}>
            <RefreshCw aria-hidden="true" /> {busy === "checking" ? "Checking…" : "Refresh status"}
          </button>
        </div>
      )}
    </Section>
  );
}
