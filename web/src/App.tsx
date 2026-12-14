import { status } from "./status";
import { useState } from "react";
import { usePanel } from "./usePanel";
import {
  Layers,
  GitPullRequest,
  Cpu,
  ChevronRight,
  Clock3,
  History,
  Activity,
  ScanEye,
  FlaskConical,
  Code2,
  ArrowUpRight,
  CheckCircle2,
  RotateCcw,
} from "lucide-react";
const time = (x: number) => new Date(x).toISOString().slice(11, 19),
  dur = (x: number) =>
    Math.floor(x / 60000) + "m " + Math.floor((x / 1000) % 60) + "s";
export function App() {
  const { snap: s, problem } = usePanel();
  const [key, set] = useState(""),
    [run, select] = useState(""),
    [tab, go] = useState(0);
  if (!s) return <main>{problem?.detail || "Connecting…"}</main>;
  const tasks = (s.tasks || []).filter(
    (t) =>
      tab !== 1 ||
      s.jobs.some((j) => t.runs?.includes(j.id) && j.role === "review"),
  );
  const t = tasks.find((t) => t.key === key) || tasks[0];
  const all = s.jobs.filter((j) => t?.runs?.includes(j.id)),
    jobs = all.filter((j) => tab !== 1 || j.role === "review"),
    focus = jobs.find((j) => j.id === run) || jobs[0];
  const timed = jobs.filter((j) => j.startedAt && j.endedAt),
    start = Math.min(...timed.map((j) => j.startedAt!)),
    end = Math.max(...timed.map((j) => j.endedAt!)),
    span = end - start;
  return (
    <>
      <header>
        <strong>
          <svg width="34" height="32" viewBox="0 0 34 32">
            <path
              fill="#72f4d0"
              d="M0 29L12 3h7L7 29zm11-11L25 3h9L19 18l7 11h-9z"
            />
          </svg>
          Kinetic
        </strong>
        {["Tasks", "Reviews", "Nodes"].map((l, i) => {
          const I = [Layers, GitPullRequest, Cpu][i]!;
          return (
            <button
              key={i}
              onClick={() => go(i)}
              className={i === tab ? "on" : ""}
            >
              <I />
              {l}
            </button>
          );
        })}
        <small>
          <History />{" "}
          {problem
            ? "Disconnected"
            : s.jobs.some((j) => j.supervised)
              ? "Recorded activity"
              : "Controller"}
        </small>
      </header>
      {tab === 2 ? (
        <main>
          <h1>Nodes</h1>
          {s.nodes.map((n) => (
            <p key={n.node}>
              {n.node} · {n.provider} ·{" "}
              {problem || !n.seen || s.now - n.seen > 30000
                ? "Offline"
                : n.paused
                  ? "Paused"
                  : `${n.available ?? "Unknown"} available`}
            </p>
          ))}
          {!s.nodes.length && "No connected nodes"}
        </main>
      ) : (
        <main>
          <aside>
            <h3>
              {tab ? "Reviews" : "Tasks"} <em>{tasks.length}</em>
            </h3>
            {tasks.map((a) => (
              <button
                key={a.key}
                className={t === a ? "chosen" : ""}
                onClick={() => {
                  set(a.key);
                  select("");
                }}
              >
                <small>
                  {status(a, s.jobs) === "Outcome recorded" ? (
                    <CheckCircle2 />
                  ) : (
                    <Activity />
                  )}
                  {(a.title ?? "Untitled").split(" · ")[0]}
                  <ChevronRight />
                </small>
                <b>{(a.title ?? "Untitled").split(" · ").pop()}</b>
                <footer>
                  {status(a, s.jobs)} · {a.runs?.length ?? "—"}{" "}
                  {a.runs?.length === 1 ? "run" : "runs"}
                </footer>
              </button>
            ))}
          </aside>
          {t ? (
            <article>
              <section>
                <svg
                  className="waves"
                  viewBox="0 0 550 260"
                  preserveAspectRatio="none"
                >
                  {Array.from({ length: 44 }, (_, i) => (
                    <path
                      key={i}
                      d={`M0 ${280 - i * 3} C150 ${240 + i * 2} 135 ${-80 + i * 6} 290 ${105 + i * 3} S485 ${100 - i * 6} 570 ${50 + i * 3}`}
                      fill="none"
                      stroke={i < 15 ? "#53e4e6" : "#9e94ff"}
                      strokeWidth="1.25"
                      opacity=".55"
                    />
                  ))}
                </svg>
                <small>
                  {(t.title ?? "Untitled").split(" · ")[0]}{" "}
                  <span>{status(t, s.jobs)}</span>
                </small>
                <h1>{(t.title ?? "Untitled").split(" · ").pop()}</h1>
                <p>{t.description}</p>
              </section>
              <div className="metrics">
                {[
                  [Clock3, "Time span", timed.length ? dur(span) : "—"],
                  [Layers, "Runs", jobs.length],
                  [
                    ScanEye,
                    "Reviews",
                    jobs.filter((j) => j.role === "review").length,
                  ],
                  [
                    RotateCcw,
                    "Restarts",
                    jobs.filter((j) => j.restartOf).length,
                  ],
                ].map(([Icon, l, v]: any) => (
                  <div key={l}>
                    <small>
                      <Icon />
                      {l}
                    </small>
                    <strong>{v}</strong>
                  </div>
                ))}
              </div>
              <div className="chart">
                <h3>
                  Execution timeline{" "}
                  <small>
                    {timed.length
                      ? new Date(start).toISOString().slice(0, 10) + " · UTC"
                      : ""}
                  </small>
                </h3>
                {timed.length > 0 && (
                  <div className="ticks">
                    {[0, 1, 2, 3, 4].map((i) => (
                      <small key={i}>{time(start + (span * i) / 4)}</small>
                    ))}
                  </div>
                )}
                {jobs.map((j) => {
                  const I =
                    j.role === "review"
                      ? ScanEye
                      : j.role === "test"
                        ? FlaskConical
                        : Code2;
                  const ok = j.startedAt && j.endedAt;
                  return (
                    <button
                      className={
                        "row " + (j === focus ? "active " : "") + j.role
                      }
                      key={j.id}
                      onClick={() => select(j.id)}
                    >
                      <b>
                        <I />
                        {j.agent || j.role}
                      </b>
                      <svg
                        width="100%"
                        height="36"
                        viewBox="0 0 600 36"
                        preserveAspectRatio="none"
                      >
                        {[0, 150, 300, 450, 600].map((x) => (
                          <path key={x} stroke="#30384b" d={`M${x} 0v36`} />
                        ))}
                        {ok && (
                          <rect
                            rx="5"
                            x={(600 * (j.startedAt! - start)) / (span || 1)}
                            y="9"
                            width={Math.max(
                              4,
                              (600 * (j.endedAt! - j.startedAt!)) / (span || 1),
                            )}
                            height="18"
                          />
                        )}
                      </svg>
                      <small>
                        {ok ? dur(j.endedAt! - j.startedAt!) : j.state}
                      </small>
                    </button>
                  );
                })}
              </div>
              {focus && (
                <div className="detail">
                  <small>
                    <ArrowUpRight />
                    {focus.agent || focus.role} ·{" "}
                    {focus.review === "changes"
                      ? "Changes requested"
                      : focus.review || focus.state}
                  </small>
                  <p>{focus.reason || focus.node || focus.state}</p>
                  <footer>
                    {focus.supervised ? "Supervised history" : "Controller"} ·{" "}
                    {focus.role} ·{" "}
                    {focus.state === "granted"
                      ? "Awaiting confirmation"
                      : focus.state}
                    {focus.queuedAt != null && focus.grantedAt != null
                      ? " · Queued " +
                        dur(Math.max(0, focus.grantedAt - focus.queuedAt))
                      : ""}
                    {focus.restartOf ? " · Restart of " + focus.restartOf : ""}
                  </footer>
                </div>
              )}
              {t.outcome && <p>{t.outcome}</p>}
            </article>
          ) : (
            <p>No tasks reported</p>
          )}
        </main>
      )}
    </>
  );
}
