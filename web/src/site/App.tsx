import { useEffect, useRef, useState } from "react";
import { Monitor, Moon, Sun } from "lucide-react";
import { Contributors, NotFound, Profile, Projects, Work } from "./pages";
import { Landing } from "./landing";
import { parseRoute, type Route } from "./format";
import { HUB_DOCS_URL, REPO_URL } from "./base";
import { applyTheme, storedTheme, type Theme } from "./theme";

const NAV: { to: string; label: string; page: Route["page"][] }[] = [
  { to: "#/how", label: "How it works", page: [] },
  { to: "#/oss", label: "Open source", page: [] },
  { to: "#/projects", label: "Projects", page: ["projects"] },
  { to: "#/work", label: "Work", page: ["work"] },
  { to: "#/contributors", label: "Contributors", page: ["contributors", "profile"] },
];

function useRoute(): Route {
  const [hash, setHash] = useState(() => location.hash);
  useEffect(() => {
    const on = () => setHash(location.hash);
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);
  return parseRoute(hash);
}

const TITLE = "Kinetic - preemptive work coordination for coding agents";

const NEXT: Record<Theme, Theme> = { system: "light", light: "dark", dark: "system" };
const THEME_LABEL: Record<Theme, string> = { system: "Theme: system", light: "Theme: light", dark: "Theme: dark" };

function ThemeButton() {
  const [theme, setTheme] = useState<Theme>(storedTheme);
  const Icon = theme === "light" ? Sun : theme === "dark" ? Moon : Monitor;
  return (
    <button
      type="button"
      className="theme"
      aria-label={`${THEME_LABEL[theme]}. Switch to ${NEXT[theme]}.`}
      title={THEME_LABEL[theme]}
      onClick={() => {
        const t = NEXT[theme];
        applyTheme(t);
        setTheme(t);
      }}
    >
      <Icon aria-hidden="true" />
    </button>
  );
}

export function Logo() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="logo">
      <rect width="24" height="24" rx="6.5" className="logo-bg" />
      <path d="M7.5 6v12M16.5 6 10.5 12" className="logo-k" />
      <path d="M10.5 12 17 18" className="logo-leg" />
    </svg>
  );
}

export function App() {
  const route = useRoute();
  const main = useRef<HTMLElement>(null);
  const first = useRef(true);
  // Move focus to the content when the page changes, as a full page load would.
  const key = `${route.page}/${route.section ?? ""}/${route.login ?? ""}`;
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (route.section) return; // the home page scrolls to its section itself
    scrollTo(0, 0);
    main.current?.focus({ preventScroll: true });
  }, [key]);
  useEffect(() => {
    const names = { overview: "", projects: "Projects", work: "Work", contributors: "Contributors", profile: route.login ?? "Profile", missing: "Not found" };
    const name = names[route.page];
    document.title = name ? `${name} - Kinetic` : TITLE;
  }, [route.page, route.login]);
  return (
    <>
      <a className="skip" href="#content" onClick={(e) => { e.preventDefault(); main.current?.focus(); }}>
        Skip to content
      </a>
      <header className="top">
        <div className="wrap bar">
          <a className="brand" href="#/" aria-label="Kinetic home">
            <Logo />
            Kinetic
          </a>
          <nav aria-label="Main">
            <ul>
              {NAV.map((n) => (
                <li key={n.to}>
                  <a
                    href={n.to}
                    aria-current={n.page.includes(route.page) ? "page" : undefined}
                    onClick={(e) => {
                      // Same hash again (already at #/how): still scroll to it.
                      if (location.hash === n.to && n.page.length === 0) {
                        e.preventDefault();
                        document.getElementById(n.to.slice(2))?.scrollIntoView({ block: "start" });
                      }
                    }}
                  >
                    {n.label}
                  </a>
                </li>
              ))}
            </ul>
          </nav>
          <ThemeButton />
        </div>
      </header>
      <main id="content" ref={main} tabIndex={-1} className={route.page === "overview" ? "wrap home" : "wrap data"}>
        {route.page === "overview" && <Landing section={route.section} />}
        {route.page === "projects" && <Projects />}
        {route.page === "work" && <Work route={route} />}
        {route.page === "contributors" && <Contributors />}
        {route.page === "profile" && <Profile key={route.login} login={route.login ?? ""} />}
        {route.page === "missing" && <NotFound />}
      </main>
      <footer className="foot">
        <div className="wrap foot-in">
          <div className="foot-brand">
            <a className="brand" href="#/" aria-label="Kinetic home">
              <Logo />
              Kinetic
            </a>
            <p>A preemptive work coordinator for coding agents, with context saving. Applied first to volunteer reviews for open source.</p>
          </div>
          <nav aria-label="Footer">
            <ul>
              <li><a href="#/how">How it works</a></li>
              <li><a href="#/guarantees">Guarantees</a></li>
              <li><a href="#/api">API</a></li>
              <li><a href="#/give">Contribute</a></li>
              <li><a href="#/bring">Bring a project</a></li>
              <li><a href="#/contributors">Ledger</a></li>
              <li><a href={HUB_DOCS_URL} rel="noopener noreferrer">Run a hub</a></li>
              <li><a href={REPO_URL} rel="noopener noreferrer">Source on GitHub</a></li>
            </ul>
          </nav>
          <p className="legal">
            MIT © 2026 Rayforce Technologies Inc. Live data comes from the hub's public <code>/api/v1</code>.
          </p>
        </div>
      </footer>
    </>
  );
}
