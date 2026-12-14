import { useEffect, useRef, useState } from "react";
import { Contributors, NotFound, Overview, Profile, Projects, Work } from "./pages";
import { parseRoute, type Route } from "./format";

const NAV: { to: string; label: string; page: Route["page"][] }[] = [
  { to: "#/", label: "Overview", page: ["overview"] },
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

export function App() {
  const route = useRoute();
  const main = useRef<HTMLElement>(null);
  const first = useRef(true);
  // Move focus to the content when the page changes, as a full page load would.
  const key = `${route.page}/${route.login ?? ""}`;
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    scrollTo(0, 0);
    main.current?.focus({ preventScroll: true });
  }, [key]);
  useEffect(() => {
    const names = { overview: "Overview", projects: "Projects", work: "Work", contributors: "Contributors", profile: route.login ?? "Profile", missing: "Not found" };
    document.title = `${names[route.page]} - Kinetic`;
  }, [route.page, route.login]);
  return (
    <>
      <a className="skip" href="#content" onClick={(e) => { e.preventDefault(); main.current?.focus(); }}>
        Skip to content
      </a>
      <header className="top">
        <div className="wrap bar">
          <a className="brand" href="#/" aria-label="Kinetic home">
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <rect width="24" height="24" rx="6.5" className="logo-bg" />
              <path d="M7.5 6v12M16.5 6 10.5 12" stroke="#fff" strokeWidth="2.4" strokeLinecap="round" fill="none" />
              <path d="M10.5 12 17 18" stroke="#6fb3e6" strokeWidth="2.4" strokeLinecap="round" />
            </svg>
            Kinetic
          </a>
          <nav aria-label="Main">
            <ul>
              {NAV.map((n) => (
                <li key={n.to}>
                  <a href={n.to} aria-current={n.page.includes(route.page) ? "page" : undefined}>
                    {n.label}
                  </a>
                </li>
              ))}
            </ul>
          </nav>
        </div>
      </header>
      <main id="content" ref={main} tabIndex={-1} className="wrap">
        {route.page === "overview" && <Overview />}
        {route.page === "projects" && <Projects />}
        {route.page === "work" && <Work route={route} />}
        {route.page === "contributors" && <Contributors />}
        {route.page === "profile" && <Profile key={route.login} login={route.login ?? ""} />}
        {route.page === "missing" && <NotFound />}
      </main>
      <footer className="wrap">
        <p>
          Kinetic is open source (MIT).{" "}
          <a href="https://github.com/RayforceDB/kinetic" rel="noopener noreferrer">
            Source on GitHub
          </a>
          . Data comes from the public <code>/api/v1</code> API.
        </p>
      </footer>
    </>
  );
}
