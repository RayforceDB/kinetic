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

// Nodes mounts this only for a connected operator. Reconnecting reads status
// again; never replay an update request, even if the restart lost its reply.
export function HubUpdate() {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [busy, setBusy] = useState<"checking" | "requesting" | null>("checking");
  const [error, setError] = useState("");
  const [unsupported, setUnsupported] = useState(false);

  async function run(method: "hub.update.status" | "hub.update") {
    if (method === "hub.update" && !confirm("Update this hub now? The hub may restart and briefly disconnect everyone on the board.")) return;
    setBusy(method === "hub.update" ? "requesting" : "checking");
    setError("");
    try {
      setStatus(await call<UpdateStatus>(method, {}));
    } catch (e) {
      if (e instanceof HubError && e.code === -32601) setUnsupported(true);
      else setError(e instanceof HubError ? e.message : "Could not reach the hub.");
    } finally {
      setBusy(null);
    }
  }
  useEffect(() => { void run("hub.update.status"); }, []);

  const unavailable = unsupported || status?.phase === "unsupported";
  const pending = status && ["pending", "queued", "checking", "downloading", "installing", "updating", "restarting"].includes(status.phase);
  return (
    <Section title="Hub update" id="hub-update" icon={Server}>
      <div aria-live="polite" aria-busy={!!busy}>
        {status && (
          <dl className="facts">
            <div><dt>Running SHA</dt><dd><code>{status.running ?? "Unknown"}</code></dd></div>
            <div><dt>Automatic updates</dt><dd>{status.automatic ? "On" : "Off"}</dd></div>
            <div><dt>Phase</dt><dd>{status.phase}</dd></div>
            <div><dt>Target</dt><dd><code>{status.target ?? "None"}</code></dd></div>
            {status.detail && <div><dt>Detail</dt><dd className="wait-text">{status.detail}</dd></div>}
            <div><dt>Last status</dt><dd>{status.at ? new Date(status.at).toLocaleString() : "Not yet reported"}</dd></div>
          </dl>
        )}
        {unavailable && <p className="quiet">This hub does not support manual updates from the board.</p>}
        {error && <p className="error">{error}</p>}
      </div>
      {!unsupported && (
        <div className="row-actions">
          <button type="button" className="btn upd" disabled={!status || !!busy || !!pending || unavailable || !!error} onClick={() => void run("hub.update")}>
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
