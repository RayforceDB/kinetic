// Hand-built diagrams for the landing page. Colours come from CSS classes
// (style.css, "Diagrams"), so both themes apply; there are no inline styles.
import { useId, type ReactNode } from "react";

function Arrowhead({ id, className = "ah" }: { id: string; className?: string }) {
  return (
    <marker id={id} viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M0 0 10 5 0 10z" className={className} />
    </marker>
  );
}

function Badge({ x, y, n }: { x: number; y: number; n: number }) {
  return (
    <g className="badge" aria-hidden="true">
      <circle cx={x} cy={y} r="15" />
      <text x={x} y={y + 5} textAnchor="middle">
        {n}
      </text>
    </g>
  );
}

function Zone({ x, label, sub, kind }: { x: number; label: string; sub: string; kind: string }) {
  return (
    <g>
      <rect x={x} y="14" width="320" height="472" rx="26" className={`zone ${kind}`} />
      <text x={x + 24} y="50" className="zone-t">
        {label}
      </text>
      <text x={x + 24} y="72" className="zone-s">
        {sub}
      </text>
    </g>
  );
}

function Flow({ d, marker, dash }: { d: string; marker: string; dash?: boolean }) {
  return (
    <g>
      <path d={d} className="wire" markerEnd={`url(#${marker})`} />
      {dash ? null : <path d={d} className="wire-flow" />}
    </g>
  );
}

/** Small stylised person (head and shoulders). */
function Person({ x, y, r = 9, className = "face" }: { x: number; y: number; r?: number; className?: string }) {
  return (
    <g className={className}>
      <circle cx={x} cy={y} r={r} />
      <circle cx={x} cy={y - r * 0.22} r={r * 0.36} className="face-head" />
      <path d={`M${x - r * 0.62} ${y + r * 0.62}a${r * 0.62} ${r * 0.5} 0 0 1 ${r * 1.24} 0`} className="face-head" />
    </g>
  );
}

/**
 * The whole path of one review, in three places: the project on GitHub, the hub,
 * and a contributor's computer. Numbers match the step list under it.
 */
export function FlowDiagram() {
  const m = useId().replace(/:/g, "");
  const ah = `${m}-ah`;
  return (
    <svg className="diagram flow" viewBox="0 0 1120 500" role="img" aria-labelledby={`${m}-t`}>
      <title id={`${m}-t`}>
        How a review travels: a maintainer labels a pull request on GitHub, the hub queues it, a contributor's node
        takes it, their own agent reviews the public diff with no tools, the node returns a signed result, and the hub
        posts the review on the pull request crediting the contributor.
      </title>
      <defs>
        <Arrowhead id={ah} />
      </defs>
      <Zone x={16} kind="gh" label="GitHub" sub="where the project lives" />
      <Zone x={400} kind="hub" label="Kinetic hub" sub="queues work, posts reviews" />
      <Zone x={784} kind="you" label="Contributor's computer" sub="the kinetic node and their own agent" />

      {/* 1: pull request with the label */}
      <g>
        <rect x="40" y="96" width="272" height="128" rx="16" className="card" />
        <g className="ink-2" transform="translate(60 116)">
          <circle cx="6" cy="4" r="4" className="hollow" />
          <circle cx="6" cy="24" r="4" className="hollow" />
          <circle cx="22" cy="24" r="4" className="hollow" />
          <path d="M6 8v12M22 20V12a4 4 0 0 0-4-4h-6" className="stroke" />
        </g>
        <text x="96" y="126" className="t-b">
          Pull request
        </text>
        <text x="96" y="146" className="t-s">
          owner/project #42
        </text>
        <rect x="60" y="160" width="120" height="7" rx="3.5" className="bar-add" />
        <rect x="186" y="160" width="62" height="7" rx="3.5" className="bar-del" />
        <g transform="translate(60 182)">
          <rect width="98" height="26" rx="13" className="pill-accent" />
          <path d="M10 13.5l4.5-4.5h6v6l-4.5 4.5z" className="pill-icon" />
          <circle cx="17.5" cy="11.5" r="1.4" className="pill-dot" />
          <text x="30" y="18" className="t-pill">
            kinetic
          </text>
        </g>
        <Person x={286} y={195} r={13} className="face maint" />
        <Badge x={40} y={96} n={1} />
      </g>

      {/* 2: open queue */}
      <Flow d="M312 160H418" marker={ah} />
      <text x="365" y="148" textAnchor="middle" className="t-w">
        labelled
      </text>
      <g>
        <rect x="424" y="96" width="272" height="128" rx="16" className="card" />
        <text x="444" y="126" className="t-b">
          Open queue
        </text>
        <text x="676" y="126" textAnchor="end" className="t-s">
          current head
        </text>
        {[0, 1, 2].map((i) => (
          <g key={i} transform={`translate(444 ${140 + i * 25})`}>
            <rect width="232" height="19" rx="6" className={i === 0 ? "ticket hot" : "ticket"} />
            <circle cx="11" cy="9.5" r="3.5" className={i === 0 ? "dot-accent" : "dot-muted"} />
            <rect x="22" y="7" width={[96, 120, 80][i]} height="5" rx="2.5" className="ticket-line" />
          </g>
        ))}
        <Badge x={424} y={96} n={2} />
      </g>

      {/* 3: the node takes work */}
      <Flow d="M696 160H802" marker={ah} />
      <text x="749" y="148" textAnchor="middle" className="t-w">
        work
      </text>
      <text x="749" y="182" textAnchor="middle" className="t-w2">
        node asks
      </text>
      <text x="749" y="197" textAnchor="middle" className="t-w2">
        outbound, signed
      </text>
      <g>
        <rect x="808" y="96" width="272" height="128" rx="16" className="card" />
        <g transform="translate(828 110)">
          <rect width="30" height="24" rx="6" className="term" />
          <path d="M7 8l5 4-5 4M15 17h8" className="term-ink" />
        </g>
        <text x="868" y="126" className="t-b">
          kinetic node
        </text>
        <text x="868" y="144" className="t-s">
          key in the system keychain
        </text>
        {[
          ["your limits", 828, 72],
          ["your projects", 908, 90],
          ["pause any time", 828, 104],
        ].map(([label, x, w], i) => (
          <g key={label as string} transform={`translate(${x} ${i < 2 ? 160 : 190})`}>
            <rect width={w as number} height="22" rx="11" className="chip" />
            <text x={(w as number) / 2} y="15" textAnchor="middle" className="t-chip">
              {label}
            </text>
          </g>
        ))}
        <Person x={1052} y={196} r={13} className="face you" />
        <Badge x={808} y={96} n={3} />
      </g>

      {/* 4: the sandboxed agent */}
      <Flow d="M944 224V308" marker={ah} />
      <text x="954" y="262" className="t-w">
        public diff
      </text>
      <g>
        <rect x="808" y="316" width="272" height="146" rx="16" className="sandbox" />
        <text x="828" y="344" className="t-b">
          Their own agent
        </text>
        <text x="828" y="362" className="t-s">
          own subscription or API key
        </text>
        <g transform="translate(828 378)">
          <rect width="58" height="64" rx="8" className="sheet" />
          {[12, 22, 32, 42, 52].map((y, i) => (
            <rect key={y} x="9" y={y} width={[36, 28, 40, 22, 32][i]} height="4" rx="2" className={i === 2 ? "bar-add" : i === 3 ? "bar-del" : "sheet-line"} />
          ))}
        </g>
        <path d="M894 410h22" className="wire thin" markerEnd={`url(#${ah})`} />
        <g transform="translate(930 384)">
          <rect width="54" height="50" rx="14" className="bot" />
          <circle cx="27" cy="24" r="6" className="bot-eye" />
          <path d="M27 0v-6" className="bot-ant" />
          <circle cx="27" cy="-8" r="3.5" className="dot-accent" />
        </g>
        <g transform="translate(998 382)">
          {["no tools", "empty dir"].map((t, i) => (
            <g key={t} transform={`translate(0 ${i * 28})`}>
              <rect width="74" height="22" rx="11" className="chip safe" />
              <text x="37" y="15" textAnchor="middle" className="t-chip">
                {t}
              </text>
            </g>
          ))}
        </g>
        <Badge x={808} y={316} n={4} />
      </g>

      {/* 5: signed result back to the hub, credited in the ledger */}
      <Flow d="M808 389H702" marker={ah} />
      <text x="755" y="377" textAnchor="middle" className="t-w">
        signed
      </text>
      <text x="755" y="410" textAnchor="middle" className="t-w2">
        result
      </text>
      <Badge x={755} y={436} n={5} />
      <g>
        <rect x="424" y="316" width="272" height="146" rx="16" className="card" />
        <text x="444" y="344" className="t-b">
          Public ledger
        </text>
        <text x="676" y="344" textAnchor="end" className="t-s">
          every task credited
        </text>
        {[0, 1, 2].map((i) => (
          <g key={i} transform={`translate(444 ${360 + i * 30})`}>
            <rect width="232" height="24" rx="7" className={i === 0 ? "ticket hot" : "ticket"} />
            <Person x={14} y={12} r={8} className={i === 0 ? "face you" : "face other"} />
            {i === 0 ? (
              <>
                <text x="30" y="17" className="t-login">
                  @login
                </text>
                <text x="220" y="17" textAnchor="end" className="t-plus">
                  +1 review
                </text>
              </>
            ) : (
              <rect x="30" y="10" width={[0, 70, 54][i]} height="5" rx="2.5" className="ticket-line" />
            )}
          </g>
        ))}
      </g>

      {/* 6: the review posted on the pull request */}
      <Flow d="M424 389H318" marker={ah} />
      <text x="371" y="377" textAnchor="middle" className="t-w">
        posted
      </text>
      <g>
        <rect x="40" y="316" width="272" height="146" rx="16" className="card" />
        <Person x={66} y={342} r={13} className="face you" />
        <text x="88" y="340" className="t-b">
          Kinetic review
        </text>
        <text x="88" y="357" className="t-s">
          contributed by <tspan className="t-login">@login</tspan>
        </text>
        {[0, 1, 2].map((i) => (
          <rect key={i} x="60" y={378 + i * 13} width={[220, 190, 140][i]} height="5" rx="2.5" className="ticket-line" />
        ))}
        <g transform="translate(60 424)">
          <rect width="150" height="22" rx="11" className="chip" />
          <text x="75" y="15" textAnchor="middle" className="t-chip">
            advice, not approval
          </text>
        </g>
        <Badge x={40} y={316} n={6} />
      </g>
    </svg>
  );
}

function Panel({ children, label, m }: { children: ReactNode; label: string; m: string }) {
  return (
    <svg className="diagram fair" viewBox="0 0 320 200" role="img" aria-label={label}>
      <defs>
        <Arrowhead id={`${m}-a`} />
        <Arrowhead id={`${m}-x`} className="ah-off" />
      </defs>
      {children}
    </svg>
  );
}

function Node({ x, y, who, label, className }: { x: number; y: number; who: string; label: string; className?: string }) {
  return (
    <g transform={`translate(${x} ${y})`} className={className}>
      <rect width="116" height="44" rx="12" className="card" />
      <Person x={22} y={22} r={12} className={`face ${who}`} />
      <text x="42" y="27" className="t-s strong">
        {label}
      </text>
    </g>
  );
}

function Mark({ x, y, ok }: { x: number; y: number; ok: boolean }) {
  return (
    <g transform={`translate(${x} ${y})`} className={ok ? "mark ok" : "mark no"}>
      <circle r="11" />
      <path d={ok ? "M-5 0l3.5 3.5L5-4" : "M-4-4l8 8M4-4l-8 8"} />
    </g>
  );
}

/** Nobody is given their own pull request. */
export function FairOwn() {
  const m = useId().replace(/:/g, "");
  return (
    <Panel m={m} label="A pull request opened by you is never sent to your node; it goes to another contributor's node.">
      <g transform="translate(16 78)">
        <rect width="104" height="48" rx="12" className="card" />
        <text x="14" y="21" className="t-b sm">
          Your PR
        </text>
        <text x="14" y="38" className="t-s">
          by <tspan className="t-login">@you</tspan>
        </text>
      </g>
      <path d="M120 92C150 92 160 50 190 46" className="wire off" markerEnd={`url(#${m}-x)`} />
      <path d="M120 112C150 112 160 150 190 154" className="wire" markerEnd={`url(#${m}-a)`} />
      <Node x={196} y={24} who="you" label="your node" className="dim" />
      <Node x={196} y={132} who="other" label="another node" />
      <Mark x={156} y={64} ok={false} />
      <Mark x={156} y={140} ok />
    </Panel>
  );
}

/** A failed or refused attempt reopens the work for a different account. */
export function FairOnce() {
  const m = useId().replace(/:/g, "");
  return (
    <Panel m={m} label="If a contributor's attempt fails, the work reopens for a different contributor; the same account never gets it again.">
      <g transform="translate(16 78)">
        <rect width="92" height="48" rx="12" className="card" />
        <text x="14" y="21" className="t-b sm">
          Task
        </text>
        <text x="14" y="38" className="t-s">
          open
        </text>
      </g>
      <path d="M108 92C140 92 160 46 190 46" className="wire" markerEnd={`url(#${m}-a)`} />
      <path d="M196 70C150 96 150 112 196 140" className="wire off" markerEnd={`url(#${m}-a)`} />
      <text x="104" y="112" className="t-w2">
        reopens
      </text>
      <Node x={196} y={24} who="other" label="attempt 1" />
      <Node x={196} y={132} who="third" label="attempt 2" />
      <Mark x={300} y={26} ok={false} />
      <Mark x={300} y={134} ok />
    </Panel>
  );
}

/** Every finished review names its contributor, on GitHub and in the ledger. */
export function FairCredit() {
  const m = useId().replace(/:/g, "");
  return (
    <Panel m={m} label="A finished review is posted as contributed by the contributor's GitHub login and counted in the public ledger.">
      <g transform="translate(16 50)">
        <rect width="136" height="100" rx="12" className="card" />
        <Person x={24} y={24} r={11} className="face you" />
        <text x="42" y="22" className="t-b sm">
          Review
        </text>
        <text x="42" y="38" className="t-s">
          by <tspan className="t-login">@login</tspan>
        </text>
        {[0, 1, 2].map((i) => (
          <rect key={i} x="14" y={56 + i * 12} width={[106, 92, 64][i]} height="5" rx="2.5" className="ticket-line" />
        ))}
      </g>
      <path d="M152 100H182" className="wire" markerEnd={`url(#${m}-a)`} />
      <g transform="translate(188 34)">
        <rect width="118" height="132" rx="12" className="card" />
        <text x="14" y="24" className="t-b sm">
          Ledger
        </text>
        {[0, 1, 2].map((i) => (
          <g key={i} transform={`translate(10 ${38 + i * 30})`}>
            <rect width="98" height="24" rx="7" className={i === 0 ? "ticket hot" : "ticket"} />
            <Person x={13} y={12} r={8} className={`face ${["you", "other", "third"][i]}`} />
            {i === 0 ? (
              <text x="88" y="17" textAnchor="end" className="t-plus">
                +1
              </text>
            ) : (
              <rect x="28" y="10" width={[0, 50, 38][i]} height="5" rx="2.5" className="ticket-line" />
            )}
          </g>
        ))}
      </g>
    </Panel>
  );
}
