import { useEffect, useState, type ReactNode } from "react";
import { Loader2, TriangleAlert } from "lucide-react";
import { avatarUrl, githubUser } from "./api";
import { dayOnly, exactTime, isoTime, profileHash, relativeTime } from "./format";
import type { Load } from "./useApi";

const nowTick = () => Date.now();

/** Shared clock so relative times refresh once a minute. */
export function useNow(): number {
  const [now, setNow] = useState(nowTick);
  useEffect(() => {
    const t = setInterval(() => setNow(nowTick()), 60_000);
    return () => clearInterval(t);
  }, []);
  return now;
}

export function Time({ ms, now, date }: { ms: number | null; now: number; date?: boolean }) {
  if (ms === null) return <span className="muted">-</span>;
  return (
    <time dateTime={isoTime(ms)} title={exactTime(ms)}>
      {date ? dayOnly(ms) : relativeTime(ms, now)}
    </time>
  );
}

export function Avatar({ id, login, size = 32, label }: { id: number; login: string; size?: number; label?: boolean }) {
  return (
    <img
      className="avatar"
      src={avatarUrl(id)}
      width={size}
      height={size}
      alt={label ? `${login}'s GitHub avatar` : ""}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
    />
  );
}

export function Person({ login, id }: { login: string; id: number }) {
  return (
    <span className="person">
      <Avatar id={id} login={login} />
      <a href={profileHash(login)}>{login}</a>
      <a className="ext" href={githubUser(login)} rel="noopener noreferrer" aria-label={`${login} on GitHub`}>
        GitHub
      </a>
    </span>
  );
}

export function Loading({ what }: { what: string }) {
  return (
    <p className="state" role="status">
      <Loader2 className="spin" aria-hidden="true" /> Loading {what}...
    </p>
  );
}

export function ErrorBox({ message, retry }: { message: string; retry: () => void }) {
  return (
    <div className="state error" role="alert">
      <TriangleAlert aria-hidden="true" />
      <div>
        <p>{message}</p>
        <button type="button" className="btn" onClick={retry}>
          Try again
        </button>
      </div>
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="state empty">{children}</p>;
}

/** Renders loading and error states, and the children for loaded data. */
export function Async<T>({
  state,
  retry,
  what,
  children,
}: {
  state: Load<T>;
  retry: () => void;
  what: string;
  children: (data: T) => ReactNode;
}) {
  if (state.status === "loading") return <Loading what={what} />;
  if (state.status === "error") return <ErrorBox message={state.message} retry={retry} />;
  return <>{children(state.data)}</>;
}
