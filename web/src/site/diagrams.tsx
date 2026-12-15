// Hand-built system diagrams for the landing page. Colours come from CSS
// classes (style.css, "Diagrams"), so both themes apply; no inline styles.
import { useId, type ReactNode } from "react";

function Arrow({ id, kind = "" }: { id: string; kind?: string }) {
  return (
    <marker id={id} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 1 9 5 0 9z" className={`ah ${kind}`} />
    </marker>
  );
}

const mid = () => useId().replace(/:/g, "");

/** A diamond: a saved checkpoint. */
function Ckpt({ x, y, r = 6, ghost }: { x: number; y: number; r?: number; ghost?: boolean }) {
  return <path d={`M${x} ${y - r}L${x + r} ${y}L${x} ${y + r}L${x - r} ${y}Z`} className={ghost ? "ckpt ghost" : "ckpt"} />;
}

function Cross({ x, y, r = 6 }: { x: number; y: number; r?: number }) {
  return <path d={`M${x - r} ${y - r}l${2 * r} ${2 * r}M${x + r} ${y - r}l${-2 * r} ${2 * r}`} className="x" />;
}

/** A step block on a node's track. */
function Step({
  x,
  y,
  w,
  n,
  kind,
  note,
}: {
  x: number;
  y: number;
  w: number;
  n: number;
  kind: "done" | "lost" | "todo" | "restored";
  note: string;
}) {
  return (
    <g>
      <rect x={x} y={y} width={w} height="30" rx="4" className={`step ${kind === "restored" ? "" : kind}`} />
      <text x={x + 10} y={y + 19} className={kind === "done" ? "t-on" : kind === "lost" ? "t-w" : "t-s"}>
        step {n}
      </text>
      <text x={x + w - 10} y={y + 19} textAnchor="end" className={kind === "done" ? "t-on" : kind === "lost" ? "t-w" : "t-d"}>
        {note}
      </text>
    </g>
  );
}

function HubBox({ y, h, title, children }: { y: number; h: number; title: string; children?: ReactNode }) {
  return (
    <g>
      <rect x="36" y={y} width="244" height={h} rx="6" className="box" />
      <text x="50" y={y + 22} className="t-s">
        {title}
      </text>
      {children}
    </g>
  );
}

/**
 * The whole path of a task: queued at the hub, leased to a node, worked step
 * by step with a checkpoint after each, lost mid-way, reclaimed, resumed by
 * a fresh agent elsewhere from the saved context, then assembled and credited.
 */
export function SystemDiagram() {
  const m = mid();
  const a = `${m}-a`;
  const i = `${m}-i`;
  const n = `${m}-n`;
  const STEP_W = 150;
  const xs = [0, 1, 2, 3].map((k) => 446 + k * (STEP_W + 22));
  return (
    <svg className="diagram diagram-wide" viewBox="0 0 1160 470" role="img" aria-labelledby={`${m}-t`}>
      <title id={`${m}-t`}>
        System diagram. The hub holds a queue, short leases, the saved context of each task and the assembled
        results. It leases a task to node A, whose agent finishes steps 1 and 2 and saves a checkpoint to the hub
        after each, while heartbeats renew its lease. During step 3 node A runs out of quota and its heartbeats stop.
        The lease expires and the hub reclaims the task, then leases it to node B with the saved context. Node B's
        agent starts at step 3, finishes steps 3 and 4, and returns the result, which the hub assembles and credits to
        both contributors.
      </title>
      <defs>
        <Arrow id={a} kind="a" />
        <Arrow id={i} kind="i" />
        <Arrow id={n} />
      </defs>

      {/* The hub */}
      <rect x="16" y="16" width="284" height="438" rx="10" className="region" />
      <text x="36" y="42" className="t-h">
        hub
      </text>
      <text x="280" y="42" textAnchor="end" className="t-d">
        kinetic-hub · SQLite
      </text>

      <HubBox y={58} h={78} title="QUEUE">
        {[0, 1, 2].map((k) => (
          <g key={k}>
            <rect x={50 + k * 76} y="92" width="68" height="28" rx="4" className={k === 0 ? "box hot" : "box"} />
            <circle cx={62 + k * 76} cy="106" r="3.5" className={k === 0 ? "dot" : "dot dim"} />
            <text x={72 + k * 76} y="110" className={k === 0 ? "t-a" : "t-d"}>
              {k === 0 ? "task" : "···"}
            </text>
          </g>
        ))}
      </HubBox>
      <path d="M158 136V152" className="wire" markerEnd={`url(#${n})`} />

      <HubBox y={156} h={96} title="LEASES · ~2 min">
        <text x="50" y="202" className="t-s">
          node-a
        </text>
        <text x="266" y="202" textAnchor="end" className="t-w">
          expired → reclaimed
        </text>
        <text x="50" y="232" className="t-s">
          node-b
        </text>
        <rect x="112" y="223" width="96" height="10" rx="2" className="lease-bg" />
        <rect x="112" y="223" width="66" height="10" rx="2" className="pill" />
        <text x="266" y="232" textAnchor="end" className="t-a">
          active
        </text>
      </HubBox>

      <HubBox y={270} h={78} title="SAVED CONTEXT">
        <Ckpt x={58} y={320} />
        <Ckpt x={80} y={320} />
        <Ckpt x={102} y={320} ghost />
        <Ckpt x={124} y={320} ghost />
        <text x="266" y="324" textAnchor="end" className="t-s">
          one per finished step
        </text>
      </HubBox>

      <HubBox y={366} h={74} title="RESULT">
        <text x="50" y="414" className="t-a">
          assembled
        </text>
        <text x="266" y="414" textAnchor="end" className="t-s">
          credit: @alice @bob
        </text>
        <text x="50" y="430" className="t-d">
          one task, two contributors
        </text>
      </HubBox>

      {/* Node A */}
      <rect x="420" y="40" width="724" height="186" rx="10" className="box" />
      <text x="440" y="68" className="t-h">
        node-a
      </text>
      <text x="500" y="68" className="t-s">
        @alice's agent
      </text>
      <text x="1126" y="68" textAnchor="end" className="t-d">
        signed · outbound only · local limits
      </text>
      <Step x={xs[0]!} y={92} w={STEP_W} n={1} kind="done" note="done" />
      <Step x={xs[1]!} y={92} w={STEP_W} n={2} kind="done" note="done" />
      <Step x={xs[2]!} y={92} w={STEP_W} n={3} kind="lost" note="lost" />
      <Step x={xs[3]!} y={92} w={STEP_W} n={4} kind="todo" note="" />
      <Ckpt x={xs[0]! + STEP_W + 11} y={107} />
      <Ckpt x={xs[1]! + STEP_W + 11} y={107} />
      <Cross x={xs[2]! + 96} y={146} r={5} />
      <text x={xs[2]! + 108} y={150} className="t-w">
        quota exhausted
      </text>
      {/* Heartbeats renew the lease until the agent stops. */}
      {Array.from({ length: 12 }, (_, k) => xs[0]! + 8 + k * 36).map((x) => (
        <path key={x} d={`M${x} 140v12`} className="beat" />
      ))}
      <text x={xs[0]!} y={176} className="t-d">
        heartbeats renew the lease
      </text>
      <text x={xs[2]! + 108} y={176} className="t-d">
        heartbeats stop
      </text>
      <text x={xs[0]!} y={206} className="t-s">
        finished steps 1–2 are checkpointed to the hub and never redone
      </text>

      {/* Node B */}
      <rect x="420" y="254" width="724" height="186" rx="10" className="box hot" />
      <text x="440" y="282" className="t-h">
        node-b
      </text>
      <text x="500" y="282" className="t-s">
        @bob's agent · another machine
      </text>
      <text x="1126" y="282" textAnchor="end" className="t-d">
        fresh agent, same task
      </text>
      <Step x={xs[0]!} y={306} w={STEP_W} n={1} kind="restored" note="from context" />
      <Step x={xs[1]!} y={306} w={STEP_W} n={2} kind="restored" note="from context" />
      <Step x={xs[2]!} y={306} w={STEP_W} n={3} kind="done" note="done" />
      <Step x={xs[3]!} y={306} w={STEP_W} n={4} kind="done" note="done" />
      <Ckpt x={xs[2]! + STEP_W + 11} y={321} />
      <path d={`M${xs[2]! - 11} 350V366H${xs[3]! + STEP_W}V350`} className="wire a" />
      <text x={xs[2]! - 11} y={386} className="t-a">
        resumes at step 3
      </text>
      <text x={xs[0]!} y={420} className="t-s">
        the agent starts from the saved context, not from scratch
      </text>

      {/* Wires between hub and nodes */}
      <path d="M280 186H336V96H412" className="wire a" markerEnd={`url(#${a})`} />
      <text x="344" y="88" className="t-a">
        lease
      </text>
      <path d="M420 150H368V218H288" className="wire i" markerEnd={`url(#${i})`} />
      <text x="374" y="168" className="t-i">
        beat
      </text>
      <path d="M420 196H384V292H288" className="wire a" markerEnd={`url(#${a})`} />
      <text x="390" y="244" className="t-a">
        ckpt
      </text>
      <path d="M280 316H346V320H412" className="wire a" markerEnd={`url(#${a})`} />
      <text x="300" y="338" className="t-a">
        reclaim
      </text>
      <text x="300" y="352" className="t-a">
        + context
      </text>
      <path d="M420 410H288" className="wire a" markerEnd={`url(#${a})`} />
      <text x="320" y="402" className="t-a">
        result
      </text>
      <path d="M412 320H346" className="flow" />
    </svg>
  );
}

/**
 * One task on a time axis: node A works two steps and stops, its lease runs
 * out after the last heartbeat, and node B resumes at step 3.
 */
export function TimelineDiagram() {
  const m = mid();
  const a = `${m}-a`;
  const L = 172; // lanes start
  const beatsA = Array.from({ length: 13 }, (_, k) => 196 + k * 34);
  const lastBeat = beatsA[beatsA.length - 1]!;
  const expire = lastBeat + 150;
  const beatsB = Array.from({ length: 9 }, (_, k) => expire + 26 + k * 36);
  return (
    <svg className="diagram diagram-wide" viewBox="0 0 1160 330" role="img" aria-labelledby={`${m}-t`}>
      <title id={`${m}-t`}>
        Timeline of one task handed off mid-way. The hub leases the task to node A. Node A finishes step 1 and step
        2, saving a checkpoint after each, while heartbeats renew its lease. Partway through step 3 it stops. About two
        minutes after the last heartbeat the lease expires and the hub reclaims the task. Node B receives a new lease
        and the saved context, finishes steps 3 and 4, and the hub assembles the result.
      </title>
      <defs>
        <Arrow id={a} kind="a" />
      </defs>
      {/* lanes */}
      {[
        ["hub", "leases, context"],
        ["node-a", "@alice"],
        ["node-b", "@bob"],
      ].map(([name, sub], k) => (
        <g key={name}>
          <rect x={L} y={34 + k * 84} width={1160 - L - 12} height="64" rx="6" className="lane" />
          <text x="16" y={62 + k * 84} className="t-h">
            {name}
          </text>
          <text x="16" y={80 + k * 84} className="t-d">
            {sub}
          </text>
        </g>
      ))}
      {/* time grid */}
      {Array.from({ length: 12 }, (_, k) => L + 80 * k + 20).map((x) => (
        <path key={x} d={`M${x} 26V290`} className="grid-l" />
      ))}
      <path d={`M${L} 300H1146`} className="axis" markerEnd={`url(#${a})`} />
      <text x="1146" y="320" textAnchor="end" className="t-d">
        time
      </text>

      {/* hub lane: lease A, expiry, lease B, assembled */}
      <rect x="190" y="58" width={expire - 190} height="16" rx="3" className="lease-bg" />
      <path d={`M190 66H${expire}`} className="lease" />
      <text x="196" y="52" className="t-i">
        lease → node-a
      </text>
      <path d={`M${lastBeat} 46V82M${expire} 46V82`} className="wire w" />
      <path d={`M${lastBeat + 4} 88H${expire - 4}`} className="wire w" />
      <text x={(lastBeat + expire) / 2} y="52" textAnchor="middle" className="t-w">
        ≈ 2 min, no heartbeat
      </text>
      <Cross x={expire} y={66} r={5} />
      <text x={expire + 10} y="92" className="t-w">
        reclaimed
      </text>
      <rect x={expire + 14} y="58" width={1110 - expire - 14} height="16" rx="3" className="lease-bg" />
      <path d={`M${expire + 14} 66H1110`} className="lease" />
      <text x={expire + 90} y="52" className="t-i">
        lease → node-b
      </text>
      <Ckpt x={1124} y={66} r={7} />
      <text x="1124" y="92" textAnchor="end" className="t-a">
        assembled
      </text>

      {/* node-a lane */}
      <rect x="190" y="132" width="150" height="20" rx="3" className="step done" />
      <text x="200" y="146" className="t-on">
        step 1
      </text>
      <Ckpt x={348} y={142} />
      <rect x="356" y="132" width="150" height="20" rx="3" className="step done" />
      <text x="366" y="146" className="t-on">
        step 2
      </text>
      <Ckpt x={514} y={142} />
      <rect x="522" y="132" width={lastBeat - 522} height="20" rx="3" className="step lost" />
      <text x="532" y="146" className="t-w">
        step 3
      </text>
      <Cross x={lastBeat + 10} y={142} r={5} />
      <text x={lastBeat + 22} y="146" className="t-w">
        agent stops
      </text>
      {beatsA.map((x) => (
        <path key={x} d={`M${x} 160v8`} className="beat" />
      ))}

      {/* hand-off arrow */}
      <path d={`M514 152C514 230 ${expire - 20} 186 ${expire + 12} 222`} className="wire a" markerEnd={`url(#${a})`} />
      <text x={expire + 4} y="258" textAnchor="end" className="t-a">
        resumes with the saved context of steps 1–2
      </text>

      {/* node-b lane */}
      <rect x={expire + 26} y="216" width="170" height="20" rx="3" className="step done" />
      <text x={expire + 36} y="230" className="t-on">
        step 3
      </text>
      <Ckpt x={expire + 204} y={226} />
      <rect x={expire + 212} y="216" width={1100 - expire - 212} height="20" rx="3" className="step done" />
      <text x={expire + 222} y="230" className="t-on">
        step 4
      </text>
      <Ckpt x={1108} y={226} />
      {beatsB.map((x) => (
        <path key={x} d={`M${x} 244v8`} className="beat" />
      ))}
    </svg>
  );
}
