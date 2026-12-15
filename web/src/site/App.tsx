import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ArrowRight, Menu, X } from "lucide-react";
import { Contributors, NotFound, Profile, Projects, Work } from "./pages";
import { Landing } from "./landing";
import { Logo } from "./logo";
import { parseRoute, type Route } from "./format";
import { BOARD_URL, TENERAL_URL, HUB_DOCS_URL, REPO_URL } from "./base";

const NAV: { to: string; label: string; page: Route["page"][] }[] = [
  { to: "#/node", label: "Run a node", page: [] },
  { to: "#/how", label: "How it works", page: [] },
  { to: "#/brain", label: "Brain", page: [] },
  { to: "#/bring", label: "Open source", page: [] },
];

const samePage = (a: Route, b: Route) => a.page === b.page && a.login === b.login;

/** The current route. Page changes cross-fade through the View Transitions API where it exists. */
function useRoute(): Route {
  const [hash, setHash] = useState(() => location.hash);
  const current = useRef(hash);
  useEffect(() => {
    const on = () => {
      const next = location.hash;
      const change = !samePage(parseRoute(current.current), parseRoute(next));
      current.current = next;
      const apply = () => setHash(next);
      const doc = document as Document & { startViewTransition?: (cb: () => void) => unknown };
      if (change && doc.startViewTransition && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
        doc.startViewTransition(() => flushSync(apply));
      } else apply();
    };
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);
  return parseRoute(hash);
}

const TITLE = "Kinetic - agents stop, the work keeps going";

export function App() {
  const route = useRoute();
  const main = useRef<HTMLElement>(null);
  const first = useRef(true);
  const [menu, setMenu] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const key = `${route.page}/${route.section ?? ""}/${route.login ?? ""}`;
  useEffect(() => {
    setMenu(false);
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
  useEffect(() => {
    const on = () => setScrolled(scrollY > 8);
    on();
    addEventListener("scroll", on, { passive: true });
    return () => removeEventListener("scroll", on);
  }, []);
  const toTop = (e: React.MouseEvent) => {
    // Back to the top of the home page, also when already on it.
    if (parseRoute(location.hash).page === "overview") {
      e.preventDefault();
      history.replaceState(null, "", "#/");
      dispatchEvent(new HashChangeEvent("hashchange"));
      scrollTo({ top: 0, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    }
  };
  const onNav = (e: React.MouseEvent, to: string, page: Route["page"][]) => {
    // Same hash again (already at #/how): still scroll to it.
    if (location.hash === to && page.length === 0) {
      e.preventDefault();
      document.getElementById(to === "#/bring" ? "oss" : to.slice(2))?.scrollIntoView({ block: "start", behavior: "smooth" });
    }
  };
  return (
    <>
      <a className="skip" href="#content" onClick={(e) => { e.preventDefault(); main.current?.focus(); }}>
        Skip to content
      </a>
      <header className={`top ${scrolled ? "scrolled" : ""} ${menu ? "open" : ""}`}>
        <div className="wrap bar">
          <a className="brand" href="#/" aria-label="Kinetic, home" onClick={toTop}>
            <Logo />
          </a>
          <nav aria-label="Main" id="nav">
            <ul>
              {NAV.map((n) => (
                <li key={n.to}>
                  <a href={n.to} aria-current={n.page.includes(route.page) ? "page" : undefined} onClick={(e) => onNav(e, n.to, n.page)}>
                    {n.label}
                  </a>
                </li>
              ))}
              <li>
                <a href={BOARD_URL} rel="noopener">
                  Live board
                </a>
              </li>
              <li>
                <a href={REPO_URL} rel="noopener noreferrer">
                  GitHub
                </a>
              </li>
            </ul>
          </nav>
          <div className="bar-end">
            <a className="btn primary small-btn" href="#/node">Give agent time <ArrowRight aria-hidden="true" /></a>
            <button type="button" className="icon-btn menu" aria-label={menu ? "Close the menu" : "Open the menu"} aria-expanded={menu} aria-controls="nav" onClick={() => setMenu((v) => !v)}>
              {menu ? <X aria-hidden="true" /> : <Menu aria-hidden="true" />}
            </button>
          </div>
        </div>
      </header>
      <main id="content" ref={main} tabIndex={-1} className={route.page === "overview" ? "home" : "wrap data page"}>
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
            <a className="brand" href="#/" aria-label="Kinetic, home" onClick={toTop}>
              <Logo />
            </a>
            <p>Agents stop. The work doesn't.</p>
          </div>
          <nav aria-label="Footer">
            <ul>
              <li><a href="#/how">How it works</a></li>
              <li><a href="#/node">Run a node</a></li>
              <li><a href="#/bring">Bring a project</a></li>
              <li><a href="#/projects">Projects</a></li>
              <li><a href="#/work">Work</a></li>
              <li><a href="#/contributors">Contributors</a></li>
            </ul>
            <ul>
              <li><a href={BOARD_URL} rel="noopener">The live board</a></li>
              <li><a href="#/brain">A brain with memory</a></li>
              <li><a href={TENERAL_URL} rel="noopener noreferrer">teneral</a></li>
              <li><a href={HUB_DOCS_URL} rel="noopener noreferrer">Run a hub</a></li>
              <li><a href={REPO_URL} rel="noopener noreferrer">Source on GitHub</a></li>
              <li><a href={`${REPO_URL}/blob/main/SECURITY.md`} rel="noopener noreferrer">Security</a></li>
            </ul>
          </nav>
        </div>
        <p className="wrap legal">MIT © 2026 Rayforce Technologies Inc.</p>
      </footer>
    </>
  );
}
