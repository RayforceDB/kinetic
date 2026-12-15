import { useEffect, useRef, useState } from "react";
import { Box, Download, KeyRound, LayoutDashboard, Monitor, Pause, Play, RotateCcw, Terminal, UserRound, Copy, Check } from "lucide-react";
import { BRANDS } from "./brands";
import { REPO_URL } from "./base";
import { Reveal } from "./landing";
import { INSTALL } from "./base";
import { useReducedMotion, useVisible } from "./hooks";

const AGENTS = [
  { id: "claude", name: "Claude Code", mark: "#D97757", signs: "A Claude Pro or Max plan, or an Anthropic API key" },
  { id: "codex", name: "Codex", mark: "#ffffff", signs: "A ChatGPT plan (Plus, Pro, Business), or an OpenAI API key" },
  { id: "gemini", name: "Gemini CLI", mark: "url(#gemini-n)", signs: "A Google account (the free tier counts), or a Gemini API key" },
  { id: "opencode", name: "OpenCode", mark: "#ffffff", signs: "Any provider it supports: OpenCode Zen, Anthropic, OpenAI, Copilot, OpenRouter" },
] as const;

const NEEDS = [
  { Icon: Monitor, title: "Linux or macOS", text: "Any computer that can stay on for a while." },
  { Icon: Box, title: "Docker or Podman", text: "The node runs in a container. About 300 MB to download, 650 MB on disk." },
  { Icon: UserRound, title: "A GitHub account", text: "Your work is credited to it." },
  { Icon: KeyRound, title: "One agent to lend", text: "A plan or an API key for at least one of the agents below." },
];

const CMD = INSTALL;
const OUTPUT = ["Installed kinetic to ~/.local/bin/kinetic", "", "Next, run: kinetic"];

/** The timeline of the demo, in ms. Frames are the real setup screens. */
const FRAMES: { key: string; at: number }[] = [
  { key: "welcome", at: 4700 },
  { key: "github", at: 6500 },
  { key: "agents", at: 8800 },
  { key: "projects", at: 11800 },
  { key: "limits", at: 14000 },
  { key: "start", at: 16000 },
  { key: "dashboard", at: 18000 },
];
const T_OUT = 1900; // installer output starts
const T_RUN = 3900; // `kinetic` is typed
const T_DASH = 18000;
const T_END = 24500;
const PHASES = [
  { Icon: Download, title: "Install", text: "One command. No root: it goes to ~/.local/bin.", at: 0, end: T_RUN },
  { Icon: Terminal, title: "Set up", text: "GitHub sign-in, your agents, projects and limits.", at: T_RUN, end: T_DASH },
  { Icon: LayoutDashboard, title: "Run", text: "The dashboard shows your agents and every task they take.", at: T_DASH, end: T_END },
];
const CAPTIONS: { from: number; text: string }[] = [
  { from: 0, text: "Install: one command." },
  { from: T_RUN, text: "Run kinetic. It opens a guided setup." },
  { from: 6500, text: "Sign in with GitHub. Your work is credited to this account." },
  { from: 8800, text: "Turn on the agents you want to lend. Each signs in with its own login." },
  { from: 11800, text: "Every project on the hub, or only the ones you tick." },
  { from: 14000, text: "Optional: active hours and a daily cap." },
  { from: 16000, text: "Start it in the background, so it carries on after a reboot." },
  { from: T_DASH, text: "Then the dashboard: your agents, running tasks, totals and activity." },
];

const typed = (text: string, t: number, from: number, per = 28) => text.slice(0, Math.max(0, Math.min(text.length, Math.floor((t - from) / per))));

function Demo() {
  const reduced = useReducedMotion();
  const [wrap, visible] = useVisible<HTMLDivElement>();
  const [t, setT] = useState(0);
  const [playing, setPlaying] = useState(true);
  const [held, setHeld] = useState(false);
  const [copied, setCopied] = useState(false);
  const started = useRef(false);
  const run = !reduced && playing && !held && visible;
  // Start from the top the first time the block is on screen.
  useEffect(() => {
    if (visible && !started.current) {
      started.current = true;
      setT(0);
    }
  }, [visible]);
  useEffect(() => {
    if (!run) return;
    let raf = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const dt = now - last;
      last = now;
      setT((v) => Math.min(T_END, v + dt));
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [run]);
  const time = reduced ? T_END : t;
  const done = time >= T_END;
  const frame = [...FRAMES].reverse().find((f) => time >= f.at)?.key ?? null;
  const caption = [...CAPTIONS].reverse().find((c) => time >= c.from)!.text;
  const phase = time >= T_DASH ? 2 : time >= T_RUN ? 1 : 0;
  const showText = frame === null;
  const out = Math.max(0, Math.min(OUTPUT.length, Math.floor((time - T_OUT) / 380)));
  const reveal = time >= T_DASH ? Math.min(1, (time - T_DASH) / 2600) : 0;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(INSTALL);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard may be blocked; the command stays selectable.
    }
  };
  const jump = (at: number) => {
    setT(at);
    setPlaying(true);
  };
  return (
    <div className="demo" ref={wrap} onMouseEnter={() => setHeld(true)} onMouseLeave={() => setHeld(false)} onFocus={() => setHeld(true)} onBlur={() => setHeld(false)}>
      <div className="term">
        <div className="term-bar">
          <i aria-hidden="true" /><i aria-hidden="true" /><i aria-hidden="true" />
          <span aria-hidden="true">{time < T_RUN ? "sh" : "kinetic"}</span>
          <button type="button" className="term-copy" onClick={copy} aria-label="Copy the install command">
            {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
            <span>{copied ? "Copied" : "Copy command"}</span>
          </button>
        </div>
        <div className="term-body">
          <pre className={`term-text ${showText ? "on" : ""}`} aria-hidden={!showText}>
            <span className="prompt">$ </span>{typed(CMD, time, 150, 22)}
            {time - 150 < CMD.length * 22 && !reduced ? <i className="caret" /> : null}
            {"\n"}
            {OUTPUT.slice(0, out).map((l, i) => (
              <span key={i} className="out">{l || " "}{"\n"}</span>
            ))}
            {time >= T_RUN ? <><span className="prompt">$ </span>{typed("kinetic", time, T_RUN, 70)}<i className="caret" /></> : null}
          </pre>
          {FRAMES.map((f) => (
            <img
              key={f.key}
              className={`term-shot ${frame === f.key ? "on" : ""} ${f.key === "dashboard" ? "dash" : ""}`}
              style={f.key === "dashboard" ? ({ "--reveal": `${reveal * 100}%` } as React.CSSProperties) : undefined}
              src={`img/tui-${f.key}-1180.webp`}
              srcSet={`img/tui-${f.key}-640.webp 640w, img/tui-${f.key}-1180.webp 1180w`}
              sizes="(max-width: 900px) 100vw, 900px"
              width={1180}
              height={760}
              alt={frame === f.key ? `The Kinetic terminal: ${caption}` : ""}
              loading="lazy"
              decoding="async"
            />
          ))}
        </div>
        <div className="term-foot">
          <p aria-live="off">{caption}</p>
          {!reduced && (
            <span className="term-ctl">
              <button type="button" aria-label={playing ? "Pause the animation" : "Play the animation"} aria-pressed={!playing} onClick={() => setPlaying((v) => !v)}>
                {playing && !done ? <Pause aria-hidden="true" /> : <Play aria-hidden="true" />}
              </button>
              <button type="button" aria-label="Replay from the start" onClick={() => jump(0)}>
                <RotateCcw aria-hidden="true" />
              </button>
            </span>
          )}
        </div>
      </div>
      <ol className="phases">
        {PHASES.map((p, n) => {
          const fill = reduced ? 1 : Math.max(0, Math.min(1, (time - p.at) / (p.end - p.at)));
          return (
            <li key={p.title} className={phase === n ? "on" : ""}>
              <button type="button" onClick={() => jump(p.at + (n === 0 ? 0 : 200))} aria-current={phase === n ? "step" : undefined}>
                <span className="phase-bar" aria-hidden="true"><span style={{ transform: `scaleX(${fill})` }} /></span>
                <span className="phase-head"><p.Icon aria-hidden="true" />{p.title}</span>
                <span className="phase-text">{p.text}</span>
              </button>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

export function RunNode() {
  return (
    <section id="node" className="band node" aria-labelledby="node-h">
      <div className="wrap">
        <div className="band-head">
          <Reveal as="h2">
            <span id="node-h">Run a node.</span>
          </Reveal>
          <Reveal as="p" className="lede" delay={80}>
            Lend your agent's spare time to open source. It takes one command and a short guided setup, and you can stop whenever you like.
          </Reveal>
        </div>

        <Reveal as="ul" className="needs">
          {NEEDS.map((n) => (
            <li key={n.title}>
              <n.Icon aria-hidden="true" />
              <h3>{n.title}</h3>
              <p>{n.text}</p>
            </li>
          ))}
        </Reveal>

        <svg width="0" height="0" aria-hidden="true" focusable="false">
          <defs>
            <linearGradient id="gemini-n" x1="4" y1="20" x2="20" y2="4" gradientUnits="userSpaceOnUse">
              <stop offset="0" stopColor="#4285F4" />
              <stop offset="0.55" stopColor="#9B72CB" />
              <stop offset="1" stopColor="#D96570" />
            </linearGradient>
          </defs>
        </svg>
        <Reveal as="ul" className="signins">
          {AGENTS.map((a) => (
            <li key={a.id}>
              <span className="signin-head">
                <svg viewBox="0 0 24 24" className="mark" aria-hidden="true" focusable="false">
                  <path d={BRANDS[a.id]!.path} fill={a.mark} fillRule={a.id === "codex" ? "evenodd" : undefined} />
                </svg>
                {a.name}
              </span>
              <span className="signin-text">{a.signs}</span>
            </li>
          ))}
        </Reveal>

        <Reveal className="demo-wrap">
          <Demo />
        </Reveal>

        <Reveal as="p" className="fine node-note">
          It runs in a container, uses your own plan or key within your limits, opens one outbound connection and listens for nothing. Pause any time and
          running tasks go back to the hub with their work. To remove it: <code>kinetic down</code>, then delete <code>~/.local/bin/kinetic</code>,{" "}
          <code>~/.local/share/kinetic</code> and <code>~/.kinetic</code> (full steps in the{" "}
          <a href={`${REPO_URL}#remove-kinetic`} rel="noopener noreferrer">README</a>).
        </Reveal>
      </div>
    </section>
  );
}
