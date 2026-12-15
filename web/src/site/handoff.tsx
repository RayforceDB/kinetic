import { useEffect, useRef, useState, type ReactNode } from "react";
import { useReducedMotion } from "./hooks";

// The handoff, drawn as three lanes with time running down. A scroll position
// (progress 0..1) decides how far down the story has been drawn.

const XA = 64;
const XH = 200;
const XB = 336;
const TOP = 66;
const BOTTOM = 548;

const CAPTIONS: { title: string; text: string }[] = [
  {
    title: "Everything is kept",
    text: "While the agent works, its node streams every message and tool call to the hub, and saves a checkpoint of the code after every change. Nothing waits for the end.",
  },
  {
    title: "Then the agent stops",
    text: "Quota runs out, the process crashes, the laptop sleeps, or its owner pauses it. Its connection to the hub closes. Everything it did so far is already on the hub.",
  },
  {
    title: "The hub takes the task back",
    text: "The moment the connection closes, the task is free again. No one has to notice and no one has to restart anything.",
  },
  {
    title: "Another agent continues",
    text: "A fresh agent on another machine gets the whole journal, the notes and the code as it was, and carries on from there. Nothing is redone. Everyone whose agent worked on it is credited by GitHub login.",
  },
];

const clamp = (v: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));
const ease = (v: number) => v * v * (3 - 2 * v);

function Arrow({ now, y, from, to, hot, label, labelX, labelAnchor = "middle" }: { now: number; y: number; from: number; to: number; hot?: boolean; label?: string; labelX?: number; labelAnchor?: "start" | "middle" | "end" }) {
  const k = ease(clamp((now - y) / 26));
  if (k <= 0) return null;
  const dir = to > from ? 1 : -1;
  const x2 = from + (to - from) * k;
  return (
    <g className={hot ? "sw-hot" : "sw-ink"} opacity={Math.min(1, k * 2)}>
      <line x1={from} y1={y} x2={x2} y2={y} className="sw-stroke" />
      {k > 0.9 && <path d={`M${to - dir * 7} ${y - 4}L${to} ${y}L${to - dir * 7} ${y + 4}`} className="sw-stroke sw-nofill" />}
      {label && k > 0.6 && (
        <text x={labelX ?? (from + to) / 2} y={y - 7} textAnchor={labelAnchor} className="sw-note">
          {label}
        </text>
      )}
    </g>
  );
}

function Bar({ now, x, y0, y1, who, end }: { now: number; x: number; y0: number; y1: number; who: "a" | "b"; end?: number }) {
  const h = clamp(Math.min(now, end ?? y1) - y0, 0, y1 - y0);
  if (h <= 0) return null;
  return <rect x={x - 6} y={y0} width="12" height={h} rx="3" className={`sw-bar ${who}`} />;
}

function Diamond({ now, x, y, hot }: { now: number; x: number; y: number; hot?: boolean }) {
  const k = ease(clamp((now - y) / 18));
  if (k <= 0) return null;
  return <rect x={x - 5} y={y - 5} width="10" height="10" transform={`rotate(45 ${x} ${y}) translate(0 0)`} className={hot ? "sw-dia hot" : "sw-dia"} opacity={k} />;
}

export function Swimlane({ progress, still }: { progress: number; still?: boolean }) {
  const now = still ? BOTTOM + 10 : TOP + clamp(progress) * (BOTTOM - TOP);
  const lease = clamp((now - 266) / (332 - 266));
  const result = ease(clamp((now - 512) / 22));
  return (
    <svg viewBox="0 0 400 580" className="swim" role="img" aria-label="Agent A streams its work to the hub and stops; the hub frees the task and agent B continues with the whole context.">
      {[
        [XA, "Agent A"],
        [XH, "Hub"],
        [XB, "Agent B"],
      ].map(([x, t]) => (
        <g key={t as string}>
          <text x={x as number} y="26" textAnchor="middle" className="sw-head">
            {t}
          </text>
          <line x1={x as number} y1="40" x2={x as number} y2={BOTTOM + 4} className="sw-lane" />
        </g>
      ))}

      {/* Agent A: two steps, each saved, then a third it never finishes. */}
      <Bar now={now} x={XA} y0={TOP} y1={134} who="a" />
      <Bar now={now} x={XA} y0={140} y1={204} who="a" />
      <Bar now={now} x={XA} y0={210} y1={266} who="a" end={266} />
      <Arrow now={now} y={134} from={XA + 8} to={XH - 8} label="checkpoint" labelX={XA + 14} labelAnchor="start" />
      <Arrow now={now} y={204} from={XA + 8} to={XH - 8} label="checkpoint" labelX={XA + 14} labelAnchor="start" />
      <Diamond now={now} x={XH} y={134} />
      <Diamond now={now} x={XH} y={204} />
      {now > 266 && (
        <g opacity={ease(clamp((now - 266) / 16))} className="sw-stop">
          <path d={`M${XA - 6} 273l12 12m0-12l-12 12`} className="sw-stroke" />
          <text x={XA + 14} y="284" className="sw-note">
            out of quota
          </text>
        </g>
      )}

      {/* The hub holds the task while A is connected, and frees it when the connection closes. */}
      {now > 140 && <rect x={XH - 4} y={140} width="8" height={clamp(Math.min(now, 266) - 140, 0, 126)} rx="2" className="sw-lease" />}
      {lease > 0 && <rect x={XH - 4} y={266} width="8" height={66 * lease} rx="2" className="sw-lease run" />}
      {now > 270 && (
        <text x={XH + 14} y="296" className="sw-note" opacity={ease(clamp((now - 270) / 20))}>
          <tspan x={XH + 14}>connection closed:</tspan>
          <tspan x={XH + 14} dy="15">the task is free</tspan>
        </text>
      )}
      {now > 332 && <circle cx={XH} cy="336" r="7" className="sw-hotfill" opacity={ease(clamp((now - 332) / 14))} />}
      {now > 340 && (
        <text x={XH - 14} y="340" textAnchor="end" className="sw-note hot" opacity={ease(clamp((now - 340) / 16))}>
          task taken back
        </text>
      )}

      {/* Agent B picks up from the last checkpoint. */}
      <Arrow now={now} y={366} from={XH + 8} to={XB - 8} hot label="journal + code" labelX={XB - 14} labelAnchor="end" />
      <Bar now={now} x={XB} y0={372} y1={442} who="b" />
      <Bar now={now} x={XB} y0={448} y1={496} who="b" />
      <Arrow now={now} y={442} from={XB - 8} to={XH + 8} label="checkpoint" labelX={XB - 14} labelAnchor="end" />
      <Arrow now={now} y={496} from={XB - 8} to={XH + 8} label="done" labelX={XB - 14} labelAnchor="end" />
      <Diamond now={now} x={XH} y={442} />
      <Diamond now={now} x={XH} y={496} />

      <g opacity={result} className="sw-result">
        <rect x={XH - 160} y="516" width="320" height="38" rx="19" className="sw-pill" />
        <text x={XH} y="540" textAnchor="middle" className="sw-pilltext">
          Pull request opened, A and B co-authors
        </text>
      </g>
    </svg>
  );
}

/** The scroll-driven section body: captions on one side, the stage sticky on the other. */
export function HandoffScroll(): ReactNode {
  const reduced = useReducedMotion();
  const [p, setP] = useState(0);
  const caps = useRef<(HTMLElement | null)[]>([]);

  useEffect(() => {
    if (reduced) return;
    let raf = 0;
    const measure = () => {
      raf = 0;
      const mid = innerHeight * 0.55;
      const els = caps.current.filter((e): e is HTMLElement => !!e);
      if (els.length === 0) return;
      const first = els[0]!.getBoundingClientRect();
      const last = els[els.length - 1]!.getBoundingClientRect();
      let v: number;
      if (mid <= first.top) v = 0;
      else if (mid >= last.bottom) v = 1;
      else {
        v = 0;
        els.forEach((el, i) => {
          const r = el.getBoundingClientRect();
          if (mid >= r.top && mid < r.bottom) {
            const f = (mid - r.top) / r.height;
            v = (i + (i === els.length - 1 ? Math.min(1, f / 0.55) : f)) / els.length;
          }
        });
      }
      setP(v);
    };
    const on = () => {
      if (!raf) raf = requestAnimationFrame(measure);
    };
    measure();
    addEventListener("scroll", on, { passive: true });
    addEventListener("resize", on);
    return () => {
      removeEventListener("scroll", on);
      removeEventListener("resize", on);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [reduced]);

  const active = Math.min(CAPTIONS.length - 1, Math.floor(p * CAPTIONS.length));
  return (
    <div className={`how-body ${reduced ? "flat" : ""}`}>
      <div className="how-stage panel">
        <Swimlane progress={p} still={reduced} />
      </div>
      <ol className="how-caps">
        {CAPTIONS.map((c, i) => (
          <li key={c.title} ref={(el) => void (caps.current[i] = el)} className={reduced || i === active ? "on" : ""}>
            <h3>{c.title}</h3>
            <p>{c.text}</p>
          </li>
        ))}
      </ol>
    </div>
  );
}
