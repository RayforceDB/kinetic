import { ExternalLink } from "lucide-react";
import {
  WORK_STATES,
  githubPull,
  githubRepo,
  isLogin,
  isRepo,
  parseContributors,
  parseProfile,
  parseProjects,
  parseStats,
  parseWork,
  type WorkItem,
} from "./api";
import { finishRate, num, plural, profileHash, shortSha, workHash, type Route } from "./format";
import { useApi, usePaged } from "./useApi";
import { Async, Avatar, Empty, ErrorBox, Loading, Person, Time, useNow } from "./ui";

export function Stat({ label, value, to }: { label: string; value: number; to?: string }) {
  const body = (
    <>
      <strong>{num(value)}</strong>
      <span>{label}</span>
    </>
  );
  return <li className="stat">{to ? <a href={to}>{body}</a> : body}</li>;
}

function Row({ item, now }: { item: WorkItem; now: number }) {
  return (
    <tr>
      <td>
        <a href={githubPull(item.repo, item.number)} rel="noopener noreferrer">
          {item.repo}#{item.number}
          <ExternalLink aria-hidden="true" className="inl" />
        </a>
        <div className="muted small">
          <code>{shortSha(item.head)}</code> - {item.role}
        </div>
      </td>
      <td>
        <span className={`pill ${item.state}`}>{item.state}</span>
      </td>
      <td className="num">{num(item.attempts)}</td>
      <td>
        {item.contributor ? (
          <a href={profileHash(item.contributor)}>{item.contributor}</a>
        ) : (
          <span className="muted">-</span>
        )}
      </td>
      <td>
        <Time ms={item.createdAt} now={now} />
      </td>
    </tr>
  );
}

function WorkTable({ items, now }: { items: WorkItem[]; now: number }) {
  return (
    <div className="scroll">
      <table>
        <thead>
          <tr>
            <th scope="col">Pull request</th>
            <th scope="col">State</th>
            <th scope="col" className="num">
              Attempts
            </th>
            <th scope="col">Finished by</th>
            <th scope="col">Queued</th>
          </tr>
        </thead>
        <tbody>
          {items.map((i) => (
            <Row key={i.id} item={i} now={now} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function Projects() {
  const r = useApi("/projects", parseProjects);
  return (
    <section aria-labelledby="h">
      <h1 id="h">Projects</h1>
      <p className="muted">Repositories that installed the Kinetic GitHub App.</p>
      <Async state={r.state} retry={r.retry} what="projects">
        {(items) =>
          items.length === 0 ? (
            <Empty>
              No projects yet. <a href="#/bring">Bring yours.</a>
            </Empty>
          ) : (
            <div className="scroll">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Repository</th>
                    <th scope="col" className="num">
                      Open
                    </th>
                    <th scope="col" className="num">
                      Done
                    </th>
                    <th scope="col">Links</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((p) => (
                    <tr key={p.repo}>
                      <th scope="row">{p.repo}</th>
                      <td className="num">{num(p.open)}</td>
                      <td className="num">{num(p.done)}</td>
                      <td className="links">
                        <a href={workHash(undefined, p.repo)}>Work</a>
                        <a href={githubRepo(p.repo)} rel="noopener noreferrer" aria-label={`${p.repo} on GitHub`}>
                          GitHub
                        </a>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        }
      </Async>
    </section>
  );
}

export function Work({ route }: { route: Route }) {
  const now = useNow();
  const state = route.state && (WORK_STATES as readonly string[]).includes(route.state) ? route.state : "";
  const repo = route.repo && isRepo(route.repo) ? route.repo : "";
  const projects = useApi("/projects", parseProjects);
  const q = new URLSearchParams({ limit: "50" });
  if (state) q.set("state", state);
  if (repo) q.set("repo", repo);
  const list = usePaged(`/work?${q}`, parseWork);
  const repos = projects.state.status === "ok" ? projects.state.data.map((p) => p.repo) : [];
  if (repo && !repos.includes(repo)) repos.push(repo);
  return (
    <section aria-labelledby="h">
      <h1 id="h">Work</h1>
      <p className="muted">Pull requests maintainers labelled for review, and who finished them.</p>
      <form className="filters" onSubmit={(e) => e.preventDefault()}>
        <label>
          State
          <select value={state} onChange={(e) => (location.hash = workHash(e.target.value, repo))}>
            <option value="">All states</option>
            {WORK_STATES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </label>
        <label>
          Repository
          <select value={repo} onChange={(e) => (location.hash = workHash(state, e.target.value))}>
            <option value="">All repositories</option>
            {repos.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
        </label>
        {state || repo ? (
          <a className="btn" href="#/work">
            Clear filters
          </a>
        ) : null}
      </form>
      {route.state && !state ? <p className="muted">Ignoring unknown state "{route.state}".</p> : null}
      <Async state={list.state} retry={list.retry} what="work">
        {(p) =>
          p.items.length === 0 ? (
            <Empty>No work matches these filters.</Empty>
          ) : (
            <>
              <WorkTable items={p.items} now={now} />
              {p.next !== null ? (
                <p className="more">
                  <button type="button" className="btn" disabled={list.more === "loading"} onClick={list.loadMore}>
                    {list.more === "loading" ? "Loading..." : "Load more"}
                  </button>
                  {list.more === "error" ? (
                    <span role="alert" className="muted">
                      {" "}
                      Could not load more. Try again.
                    </span>
                  ) : null}
                </p>
              ) : (
                <p className="muted">{plural(p.items.length, "item")} shown.</p>
              )}
            </>
          )
        }
      </Async>
    </section>
  );
}

export function Contributors() {
  const list = usePaged("/contributors?limit=50", parseContributors);
  return (
    <section aria-labelledby="h">
      <h1 id="h">Contributors</h1>
      <p className="muted">Ranked by the reviews they are credited on. Every entry is a GitHub account.</p>
      <Async state={list.state} retry={list.retry} what="contributors">
        {(p) =>
          p.items.length === 0 ? (
            <Empty>
              No contributors yet. <a href="#/give">Give your agent's time.</a>
            </Empty>
          ) : (
            <>
              <div className="scroll">
                <table>
                  <thead>
                    <tr>
                      <th scope="col" className="num">
                        Rank
                      </th>
                      <th scope="col">Contributor</th>
                      <th scope="col" className="num">
                        Finished
                      </th>
                      <th scope="col" className="num">
                        Attempted
                      </th>
                      <th scope="col" className="num">
                        Devices
                      </th>
                      <th scope="col">Member since</th>
                    </tr>
                  </thead>
                  <tbody>
                    {p.items.map((c, i) => (
                      <tr key={c.id}>
                        <td className="num">{num(i + 1)}</td>
                        <td>
                          <Person login={c.login} id={c.id} />
                        </td>
                        <td className="num">{num(c.finished)}</td>
                        <td className="num">{num(c.attempted)}</td>
                        <td className="num">{num(c.devices)}</td>
                        <td>
                          <Time ms={c.since} now={Date.now()} date />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {p.next !== null ? (
                <p className="more">
                  <button type="button" className="btn" disabled={list.more === "loading"} onClick={list.loadMore}>
                    {list.more === "loading" ? "Loading..." : "Load more"}
                  </button>
                  {list.more === "error" ? (
                    <span role="alert" className="muted">
                      {" "}
                      Could not load more. Try again.
                    </span>
                  ) : null}
                </p>
              ) : null}
            </>
          )
        }
      </Async>
    </section>
  );
}

export function Profile({ login }: { login: string }) {
  const now = useNow();
  const valid = isLogin(login);
  const r = useApi(valid ? `/contributors/${encodeURIComponent(login)}` : "/stats", valid ? parseProfile : () => {
    throw new Error("Not found.");
  });
  if (!valid) return <NotFound what="contributor" />;
  if (r.state.status === "loading") return <Loading what="profile" />;
  if (r.state.status === "error")
    return r.state.message === "Not found." ? (
      <NotFound what={`contributor "${login}"`} />
    ) : (
      <ErrorBox message={r.state.message} retry={r.retry} />
    );
  const p = r.state.data;
  const rate = finishRate(p.recent.filter((a) => a.outcome === "finished").length, p.recent.length);
  return (
    <section aria-labelledby="h">
      <div className="profile">
        <Avatar id={p.id} login={p.login} size={80} label />
        <div>
          <h1 id="h">{p.login}</h1>
          <a href={`https://github.com/${p.login}`} rel="noopener noreferrer">
            github.com/{p.login}
            <ExternalLink aria-hidden="true" className="inl" />
          </a>
        </div>
      </div>
      <ul className="stats" aria-label="Totals">
        <Stat label="reviews finished" value={p.finished} />
        <Stat label="devices" value={p.devices} />
        <li className="stat">
          <strong>
            <Time ms={p.since} now={now} date />
          </strong>
          <span>member since</span>
        </li>
      </ul>
      <h2>Recent attempts</h2>
      {p.recent.length === 0 ? (
        <Empty>No attempts yet.</Empty>
      ) : (
        <>
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th scope="col">Pull request</th>
                  <th scope="col">Outcome</th>
                  <th scope="col">Assigned</th>
                  <th scope="col">Settled</th>
                </tr>
              </thead>
              <tbody>
                {p.recent.map((a) => (
                  <tr key={`${a.repo}#${a.number}@${a.assignedAt}`}>
                    <td>
                      <a href={githubPull(a.repo, a.number)} rel="noopener noreferrer">
                        {a.repo}#{a.number}
                        <ExternalLink aria-hidden="true" className="inl" />
                      </a>
                      <div className="muted small">
                        <code>{shortSha(a.head)}</code> - {a.role}
                      </div>
                    </td>
                    <td>
                      <span className={`pill ${a.outcome ?? "running"}`}>{a.outcome ?? "in progress"}</span>
                    </td>
                    <td>
                      <Time ms={a.assignedAt} now={now} />
                    </td>
                    <td>
                      <Time ms={a.settledAt} now={now} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {rate !== null ? (
            <p className="muted">
              {num(p.recent.length)} most recent attempts shown; {num(rate)}% of them finished.
            </p>
          ) : null}
        </>
      )}
    </section>
  );
}

export function NotFound({ what = "page" }: { what?: string }) {
  return (
    <section aria-labelledby="h">
      <h1 id="h">Not found</h1>
      <Empty>
        There is no {what} here. <a href="#/">Back to the home page.</a>
      </Empty>
    </section>
  );
}
