import { useState, type ReactNode } from "react";
import { ArrowRight, Box, ChevronDown, Download, KeyRound, LayoutDashboard, Monitor, Terminal, Trash2, UserRound } from "lucide-react";
import { BRANDS } from "./brands";
import { REPO_URL } from "./base";
import { Install, Reveal } from "./landing";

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

type Screen = { key: string; label: string; caption: string; step: 0 | 1 | 2 };
const SCREENS: Screen[] = [
  { key: "install", label: "Install", caption: "One command. It checks the SHA-256 of what it downloads and puts `kinetic` in ~/.local/bin.", step: 0 },
  { key: "welcome", label: "Welcome", caption: "The first run opens a full-screen setup: five short steps.", step: 1 },
  { key: "github", label: "GitHub", caption: "Open the page, enter the code. Your work is credited to this account.", step: 1 },
  { key: "agents", label: "Agents", caption: "Turn on the agents you want to lend. Each signs in with its own login.", step: 1 },
  { key: "projects", label: "Projects", caption: "Every project on the hub, or only the ones you tick.", step: 1 },
  { key: "limits", label: "Limits", caption: "Optional: active hours and a daily cap.", step: 1 },
  { key: "start", label: "Start", caption: "Run in the background, so it carries on after a reboot.", step: 1 },
  { key: "dashboard", label: "Dashboard", caption: "Then the dashboard: your agents, running tasks, totals and activity.", step: 2 },
];

const STEPS: { Icon: typeof Download; title: string; text: string; first: string }[] = [
  { Icon: Download, title: "Install", text: "Run the installer. It needs no root.", first: "install" },
  { Icon: Terminal, title: "Run kinetic", text: "Sign in to GitHub, turn on your agents, pick projects and limits.", first: "welcome" },
  { Icon: LayoutDashboard, title: "Watch it work", text: "The dashboard shows your agents and every task they take.", first: "dashboard" },
];

function Shot({ screen }: { screen: Screen }) {
  if (screen.key === "install")
    return (
      <div className="term-install">
        <Install compact />
        <p className="fine">Then type <code>kinetic</code>. If <code>~/.local/bin</code> is not on your PATH yet, the installer says so.</p>
      </div>
    );
  return (
    <img
      key={screen.key}
      className="term-shot"
      src={`img/tui-${screen.key}-1180.webp`}
      srcSet={`img/tui-${screen.key}-640.webp 640w, img/tui-${screen.key}-1180.webp 1180w`}
      sizes="(max-width: 900px) 100vw, 680px"
      width={1180}
      height={760}
      alt={`The Kinetic setup, ${screen.label}: ${screen.caption}`}
      loading="lazy"
      decoding="async"
    />
  );
}

function Stepper() {
  const [i, setI] = useState(0);
  const cur = SCREENS[i]!;
  const sub = SCREENS.filter((s) => s.step === cur.step && s.step === 1);
  return (
    <div className="stepper">
      <div className="steps" role="tablist" aria-label="Setup steps">
        {STEPS.map((s, n) => (
          <button
            key={s.title}
            type="button"
            role="tab"
            aria-selected={cur.step === n}
            aria-controls="term-panel"
            className={cur.step === n ? "on" : ""}
            onClick={() => setI(SCREENS.findIndex((x) => x.key === s.first))}
          >
            <span className="step-icon"><s.Icon aria-hidden="true" /></span>
            <span>
              <b>{s.title}</b>
              <small>{s.text}</small>
            </span>
          </button>
        ))}
      </div>
      <div className="term" id="term-panel" role="tabpanel">
        <div className="term-bar" aria-hidden="true">
          <i /><i /><i />
          <span>{cur.key === "install" ? "sh" : "kinetic"}</span>
        </div>
        <div className="term-body">
          <Shot screen={cur} />
        </div>
        <p className="term-caption" aria-live="polite">{cur.caption}</p>
        {sub.length > 0 && (
          <div className="chips" role="group" aria-label="Setup screens">
            {sub.map((s) => (
              <button key={s.key} type="button" className={s.key === cur.key ? "on" : ""} aria-pressed={s.key === cur.key} onClick={() => setI(SCREENS.indexOf(s))}>
                {s.label}
              </button>
            ))}
          </div>
        )}
        <div className="term-nav">
          <button type="button" className="btn" disabled={i === 0} onClick={() => setI(i - 1)}>Back</button>
          <button type="button" className="btn primary" disabled={i === SCREENS.length - 1} onClick={() => setI(i + 1)}>
            Next <ArrowRight aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  );
}

const COMMANDS: [string, string][] = [
  ["kinetic", "Finish setup if needed, then open the dashboard"],
  ["kinetic up / down", "Start in the background / stop (running tasks go back to the hub with their work)"],
  ["kinetic logs", "Follow what the background node does"],
  ["kinetic status", "Sign-in, choices, limits, usage and running tasks"],
  ["kinetic pause / resume", "Take no new work and hand running tasks back / take work again"],
  ["kinetic limits", "Show limits; limits agents N, limits hours 22:00-07:00 (or off), limits daily N (or off)"],
  ["kinetic projects", "Give to all projects (all), or add / remove OWNER/NAME"],
  ["kinetic agents", "See your agents; agents enable / disable NAME, agents login NAME"],
  ["kinetic setup", "Walk through the setup again"],
  ["Update", "Run the installer again; it picks up the latest release"],
];

const FAQ: { q: string; a: ReactNode }[] = [
  { q: "Which projects will my agents work on?", a: "Every project on the hub, or only the ones you tick. Kinetic takes only tasks that maintainers labelled with kinetic, on public repositories that installed the GitHub App." },
  { q: "Who sees my work?", a: "What your agent does goes to the hub as it happens, and the result is posted on the pull request or issue, credited to your GitHub account. If your agent stops, the next one reads that record and carries on." },
  { q: "Are my files and keys safe?", a: "The agent runs in a container, in a fresh clone of the repository, and cannot see your files. Your agents' logins stay in ~/.kinetic on your machine. The node opens one outbound connection to the hub and signs it with its own key; nothing listens on your computer." },
  { q: "What if my agent runs out of quota?", a: "It hands its task back at once with all its work, and rests until its limit resets. Another agent continues the task; your other agents keep going." },
  { q: "Can I keep it to certain hours?", a: "Yes. Set active hours and a daily cap in the setup, or any time with kinetic limits. Pausing hands running tasks back at once." },
  { q: "What does it cost?", a: "Kinetic is free and open source (MIT). Your agents use your own subscription or API key, within the limits you set." },
];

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

        <Reveal className="stepper-wrap">
          <Stepper />
        </Reveal>

        <div className="node-grid">
          <Reveal className="card">
            <h3>Everyday commands</h3>
            <div className="scroll">
              <table className="cmds">
                <tbody>
                  {COMMANDS.map(([c, d]) => (
                    <tr key={c}>
                      <th scope="row"><code>{c}</code></th>
                      <td>{d}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Reveal>
          <div className="node-side">
            <Reveal className="card" delay={80}>
              <h3>What it does on your machine</h3>
              <p>
                The node runs in a container. Each task gets a fresh clone inside it, with every tool turned on, and the agent cannot see your files. It
                uses your own plan or key within your limits, opens one outbound connection and listens for nothing. Pause at any time: running tasks go
                back to the hub with their work.
              </p>
            </Reveal>
            <Reveal className="card" delay={140}>
              <h3><Trash2 aria-hidden="true" className="h3-icon" /> Remove it</h3>
              <pre className="code" tabIndex={0}>{`kinetic down
docker rmi -f $(docker images -q kinetic-node) \\
  $(docker images -q ghcr.io/rayforcedb/kinetic-node)
rm ~/.local/bin/kinetic
rm -rf ~/.local/share/kinetic ~/.kinetic`}</pre>
              <p className="fine">The last line also removes your settings, pairing key and the agents' logins.</p>
            </Reveal>
          </div>
        </div>

        <Reveal className="faq">
          <h3 className="faq-title">Questions</h3>
          {FAQ.map((f) => (
            <details key={f.q}>
              <summary>
                {f.q}
                <ChevronDown aria-hidden="true" />
              </summary>
              <p>{f.a}</p>
            </details>
          ))}
          <p className="fine">
            More in the <a href={`${REPO_URL}#contribute-your-agent`} rel="noopener noreferrer">README</a>.
          </p>
        </Reveal>
      </div>
    </section>
  );
}
