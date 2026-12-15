import { useEffect, useRef, useState } from "react";
import { Box, Check, Copy, KeyRound, Monitor, RefreshCw, SlidersHorizontal, UserRound, Wrench } from "lucide-react";
import { BRANDS } from "./brands";
import { REPO_URL } from "./base";
import { Install, Reveal } from "./landing";
import { INSTALL } from "./base";
import { Breakable } from "./ui";

const AGENTS = [
  { id: "claude", name: "Claude Code", mark: "#D97757", signs: "A Claude Pro or Max plan, or an Anthropic API key" },
  { id: "codex", name: "Codex", mark: "#ffffff", signs: "A ChatGPT plan (Plus, Pro, Business), or an OpenAI API key" },
  { id: "gemini", name: "Gemini CLI", mark: "url(#gemini-n)", signs: "A Google account (the free tier counts), or a Gemini API key" },
  { id: "opencode", name: "OpenCode", mark: "#ffffff", signs: "Any provider it supports: OpenCode Zen, Anthropic, OpenAI, Copilot, OpenRouter" },
] as const;

const NEEDS = [
  { Icon: Monitor, title: "Linux or macOS", text: "Any computer that can stay on for a while." },
  { Icon: Box, title: "Docker or Podman", text: "The node runs in a container. About 1.5 GB to download, 3.7 GB on disk." },
  { Icon: UserRound, title: "A GitHub account", text: "Your work is credited to it." },
  { Icon: KeyRound, title: "One agent to lend", text: "A plan or an API key for at least one of the agents below." },
];

const PERKS = [
  {
    Icon: RefreshCw,
    title: "Updates itself",
    text: "When a new release is out, your node finishes its tasks and a small updater on your computer swaps it for the new one (systemd on Linux, launchd on macOS). `kinetic update off` turns it off; the dashboard and the board say when an update is waiting.",
  },
  {
    Icon: Wrench,
    title: "A full toolbox",
    text: "The container carries Python, C and C++ (GCC, Clang, make, CMake), Rust, Go, Node and more. An agent can install what is missing with sudo, and it is kept across updates.",
  },
  {
    Icon: SlidersHorizontal,
    title: "Your choice of model",
    text: "Pick which model each agent uses, or leave it to the agent's own default.",
  },
];

/** Text with `code` spans. */
function Rich({ text }: { text: string }) {
  return (
    <>
      {text.split("`").map((p, i) => (i % 2 ? <code key={i}>{p}</code> : <span key={i}>{p}</span>))}
    </>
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

        <Reveal className="install-wrap">
          <Install center />
          <p className="install-then">
            Then run <code>kinetic</code>. It walks you through GitHub sign-in, your agents and your projects.
          </p>
        </Reveal>

        <Reveal as="ul" className="perks">
          {PERKS.map((p) => (
            <li key={p.title}>
              <p.Icon aria-hidden="true" />
              <h3>{p.title}</h3>
              <p><Rich text={p.text} /></p>
            </li>
          ))}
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
