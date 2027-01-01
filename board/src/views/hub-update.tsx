import { ArrowUpCircle, Server } from "lucide-react";
import { useEffect, useState } from "react";
import { call, HubError } from "../hub";
import { useHubQuery } from "../query";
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

// The host updater writes its status to a file, so no event tells of a change: it is asked for. Each answer may cost the
// hub a request to GitHub, so only an update under way is followed closely, and not for ever.
const NOW = 2000, SELDOM = 5 * 60_000, FOLLOWED = 10 * 60_000, AWAITED = 30_000;

// Nodes mounts this only for a connected operator. Reconnecting reads status
// again; never replay an update request, even if the restart lost its reply.
export function HubUpdate() {
  // The request answers with the status from before it: what it did shows in a later one.
  const [asked, setAsked] = useState<{ at: number; waiting: boolean } | null>(null);
  const [requesting, setRequesting] = useState(false);
  const [refused, setRefused] = useState("");
  const awaits = (s: UpdateStatus | null | undefined) => !!asked && !!s && s.at <= asked.at;
  const { data: status, error: unread, failure, change, reload } = useHubQuery<UpdateStatus>("hub.update.status", {}, {
    poll: (s) => (awaits(s) && asked!.waiting) || (s && inProgress(s) && Date.now() - s.at < FOLLOWED) ? NOW : SELDOM,
  });
  const unsupported = failure?.code === -32601;
  const error = refused || (unsupported ? "" : unread);

  useEffect(() => {
    if (!asked?.waiting) return;
    const t = setTimeout(() => setAsked({ ...asked, waiting: false }), AWAITED);
    return () => clearTimeout(t);
  }, [asked]);

  async function update() {
    setRequesting(true);
    setRefused("");
    try {
      const next = await call<UpdateStatus>("hub.update", {});
      change(() => next);
      if (!unavailable(next)) setAsked({ at: next.at, waiting: true });
      void reload();
    } catch (e) {
      setRefused(e instanceof HubError ? e.message : "Could not reach the hub.");
    } finally {
      setRequesting(false);
    }
  }

  const disabled = unsupported || (status && unavailable(status));
  const pending = status && inProgress(status);
  const stale = awaits(status), waiting = stale && asked!.waiting;
  return (
    <Section title="Hub update" id="hub-update" icon={Server}>
      <div aria-live="polite" aria-busy={requesting || (!status && !failure)}>
        {stale && !unsupported && (
          <p className="quiet">Update request sent. {waiting ? "Waiting for a new status…" : "No new status yet: the host updater has not answered."}</p>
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
          <button type="button" className="btn upd" disabled={!status || requesting || !!pending || waiting || !!disabled} onClick={() => void update()}>
            <ArrowUpCircle aria-hidden="true" /> {requesting ? "Requesting update…" : pending ? "Update in progress…" : "Update this hub"}
          </button>
        </div>
      )}
    </Section>
  );
}
