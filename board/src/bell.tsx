import { useState } from "react";
import { Bell, BellOff } from "./icon-set";
import { useHub } from "./hub";
import { disableNotify, enableNotify, useNotifyState } from "./notify";

/** Turns the system's notifications on or off for this browser (a click: browsers ask only then). */
export function NotifyBell() {
  const { session } = useHub();
  const n = useNotifyState();
  const [hint, setHint] = useState(false);
  if (!session.user || n === "unsupported") return null;
  const title = n === "on" ? "Notifications are on: click to turn them off"
    : n === "blocked" ? "Notifications are blocked for this site in the browser: allow them in its site settings"
    : n === "install" ? "On iPhone and iPad, notifications come to the board added to the Home Screen: Share, Add to Home Screen, open it from there and turn them on"
    : "Get a notification when the lead answers you or something waits on you";
  if (n === "install")
    return (
      <span className="bell-wrap">
        <button type="button" className="icon-btn bell-btn" title={title} aria-expanded={hint} onClick={() => setHint((v) => !v)}>
          <BellOff aria-hidden="true" />
          <span className="sr-only">Notifications</span>
        </button>
        {hint && <span className="bell-hint" role="note">{title}.</span>}
      </span>
    );
  return (
    <button type="button" className={`icon-btn bell-btn${n === "on" ? " on" : ""}`} title={title} aria-pressed={n === "on"} disabled={n === "blocked"}
      onClick={() => (n === "on" ? disableNotify() : void enableNotify())}>
      {n === "on" ? <Bell aria-hidden="true" /> : <BellOff aria-hidden="true" />}
      <span className="sr-only">{title}</span>
    </button>
  );
}
