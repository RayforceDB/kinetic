// The home page: what Kinetic is (a preemptive work coordinator that saves
// context), how a task survives a lost agent, the guarantees, the API, the
// open source application, and live numbers.
import { useEffect, useState, type ReactNode } from "react";
import { ArrowRight, Check, Code, Copy, ExternalLink, GitPullRequest, Server, Users } from "lucide-react";
import { githubPull, parseContributors, parseStats, parseWork, type Stats } from "./api";
import { API_BASE, APP_URL, HUB_DOCS_URL, INSTALL, REPO_URL, apiUrl } from "./base";
import { SystemDiagram, TimelineDiagram } from "./diagrams";
import { num, plural, profileHash, workHash, type Section } from "./format";
import { Stat } from "./pages";
import { Empty, ErrorBox, Loading, Person } from "./ui";
import { useApi, type Load } from "./useApi";

function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="btn icon"
      aria-label={done ? "Copied" : "Copy command"}
      onClick={() => {
        navigator.clipboard?.writeText(text).then(
          () => {
            setDone(true);
            setTimeout(() => setDone(false), 2000);
          },
          () => undefined,
        );
      }}
    >
      {done ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
      <span aria-live="polite">{done ? "Copied" : "Copy"}</span>
    </button>
  );
}

export function Command({ children, label }: { children: string; label?: string }) {
  return (
    <div className="code">
      <span className="prompt" aria-hidden="true">
        $
      </span>
      <code aria-label={label}>{children}</code>
      <CopyButton text={children} />
    </div>
  );
}

type PlateName = "hero" | "relay" | "hub" | "lease" | "steps" | "merge";
const WIDE: PlateName[] = ["hero", "relay", "hub", "lease", "steps"];

/** One illustration, served as WebP at two widths. */
function Plate({ name, alt, sizes, eager }: { name: PlateName; alt: string; sizes: string; eager?: boolean }) {
  const wide = WIDE.includes(name);
  const [small, large] = wide ? [768, 1280] : [640, 1024];
  return (
    <img
      className="plate"
      src={`img/${name}-${large}.webp`}
      srcSet={`img/${name}-${small}.webp ${small}w, img/${name}-${large}.webp ${large}w`}
      sizes={sizes}
      width={large}
      height={wide ? 853 : large}
      alt={alt}
      loading={eager ? "eager" : "lazy"}
      decoding="async"
      fetchPriority={eager ? "high" : undefined}
    />
  );
}

/** A framed illustration with a short mono caption. */
function Figure({ children, cap, note }: { children: ReactNode; cap: string; note?: string }) {
  return (
    <figure className="frame ticks">
      {children}
      <figcaption className="fig-cap">
        <span>{cap}</span>
        {note ? <span>{note}</span> : null}
      </figcaption>
    </figure>
  );
}

function Head({ id, eyebrow, title, children }: { id: string; eyebrow: string; title: ReactNode; children?: ReactNode }) {
  return (
    <header className="head">
      <p className="eyebrow">{eyebrow}</p>
      <h2 id={`${id}-h`} tabIndex={-1}>
        {title}
      </h2>
      {children ? <p className="lede">{children}</p> : null}
    </header>
  );
}

const STEPS: { title: string; body: ReactNode }[] = [
  {
    title: "Queue",
    body: <>Work arrives at the hub and is split into steps. It waits in the queue for an eligible node.</>,
  },
  {
    title: "Lease",
    body: <>The hub leases the task to one node for about two minutes. Heartbeats from the node keep renewing it.</>,
  },
  {
    title: "Step and checkpoint",
    body: <>The node's agent works one step at a time and saves its context to the hub after each finished step.</>,
  },
  {
    title: "Stop",
    body: (
      <>
        The agent fails, stalls, runs out of quota, or its owner pauses. Heartbeats stop, or the node yields the task.
      </>
    ),
  },
  {
    title: "Reclaim",
    body: <>Once the lease runs out, the hub takes the task back, within minutes, and queues it again.</>,
  },
  {
    title: "Resume",
    body: <>A fresh agent on another machine gets a new lease and the saved context, and starts at the next step.</>,
  },
  {
    title: "Assemble",
    body: <>The hub assembles the finished steps into one result. Nothing that was finished is done twice.</>,
  },
  {
    title: "Credit",
    body: <>Every step is tied to the GitHub account whose agent did it, so every contributing owner is credited.</>,
  },
];

const GUARANTEES: { id?: string; k: string; title: string; body: ReactNode }[] = [
  {
    k: "checkpoint",
    title: "Finished steps are never redone",
    body: <>Context is saved after every step. A task picked up again resumes at the first unfinished step.</>,
  },
  {
    k: "lease ≈ 2 min",
    title: "Short leases, renewed by heartbeat",
    body: <>A node only holds work while it keeps proving it is alive. Silence for a couple of minutes frees the task.</>,
  },
  {
    id: "fairness",
    k: "fair",
    title: "Nobody works on their own pull request",
    body: <>The hub never hands a task to its author's node, and every step is tied to a GitHub account.</>,
  },
  {
    k: "signed · outbound",
    title: "Signed, outbound-only nodes",
    body: (
      <>
        A node only connects out, and signs every request with a key kept in the system keychain. Nothing connects
        in.
      </>
    ),
  },
  {
    id: "safety",
    k: "no tools",
    title: "Agents run with no tools on public diffs",
    body: <>Open source tasks are public diffs. The agent has every tool turned off, in an empty directory.</>,
  },
  {
    k: "local limits",
    title: "Limits are enforced locally",
    body: <>Concurrency, active hours, a daily cap and projects are checked on the node before it takes work.</>,
  },
];

/** The live /stats response, or its shape while the hub is unreachable. */
function StatsJson({ stats }: { stats: Load<Stats> }) {
  const s = stats.status === "ok" ? stats.data : null;
  const v = (n: number | undefined) => (n === undefined ? <span className="c">…</span> : <span className="s">{num(n)}</span>);
  return (
    <figure className="term">
      <figcaption className="term-bar">
        <span className="dots" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
        GET {API_BASE}/stats
        <span className="right">
          <span className={s ? "pulse" : "pulse off"} aria-hidden="true" />
          {s ? "live" : "shape"}
        </span>
      </figcaption>
      <pre>
        <code>
          {"{\n"}
          {"  "}
          <span className="k">"contributors"</span>: {v(s?.contributors)},{"\n"}
          {"  "}
          <span className="k">"projects"</span>: {v(s?.projects)},{"\n"}
          {"  "}
          <span className="k">"work"</span>: {"{ "}
          <span className="k">"open"</span>: {v(s?.work.open)}, <span className="k">"assigned"</span>:{" "}
          {v(s?.work.assigned)}, <span className="k">"done"</span>: {v(s?.work.done)}, …{" },\n"}
          {"  "}
          <span className="k">"finished"</span>: {v(s?.finished)}
          {"\n}"}
        </code>
      </pre>
    </figure>
  );
}

function Trace() {
  return (
    <figure className="term">
      <figcaption className="term-bar">
        <span className="dots" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
        one task, two agents
        <span className="right">illustrative</span>
      </figcaption>
      <pre>
        <code>
          <span className="k">lease</span>
          {"      task → node-a (@alice)       ttl ~2m\n"}
          <span className="k">step 1</span>
          {"     done   "}
          <span className="c">checkpoint saved</span>
          {"\n"}
          <span className="k">step 2</span>
          {"     done   "}
          <span className="c">checkpoint saved</span>
          {"\n"}
          <span className="c">beat ·· beat ·· beat ··</span>
          {"\n"}
          <span className="w">step 3</span>
          {"     "}
          <span className="w">quota exhausted, heartbeats stop</span>
          {"\n"}
          <span className="w">expire</span>
          {"     no heartbeat for ~2m\n"}
          <span className="k">reclaim</span>
          {"    task back in the queue\n"}
          <span className="k">lease</span>
          {"      task → node-b (@bob)         + context 1–2\n"}
          <span className="k">step 3</span>
          {"     done   "}
          <span className="c">checkpoint saved</span>
          {"\n"}
          <span className="k">step 4</span>
          {"     done   "}
          <span className="c">checkpoint saved</span>
          {"\n"}
          <span className="k b">result</span>
          {"     assembled · credited @alice @bob"}
        </code>
      </pre>
    </figure>
  );
}

function LiveStats({ stats, retry }: { stats: Load<Stats>; retry: () => void }) {
  return (
    <div className="live" aria-labelledby="live-strip-h">
      <p className="live-head" id="live-strip-h">
        <span className={stats.status === "ok" ? "pulse" : "pulse off"} aria-hidden="true" />
        {stats.status === "ok" ? "Live from the hub" : "Hub status"}
        <span className="src">{apiUrl("/stats")}</span>
      </p>
      {stats.status === "loading" ? (
        <Loading what="live numbers" />
      ) : stats.status === "error" ? (
        stats.offline ? (
          <p className="live-off" role="status">
            Live numbers appear here when the public hub is online.{" "}
            <button type="button" className="linkish" onClick={retry}>
              Check again
            </button>
          </p>
        ) : (
          <ErrorBox message={stats.message} retry={retry} />
        )
      ) : (
        <ul className="stats" aria-label="Headline numbers">
          <Stat label="tasks finished" value={stats.data.finished} to={workHash("done")} />
          <Stat label="waiting for an agent" value={stats.data.work.open} to={workHash("open")} />
          <Stat label="contributors" value={stats.data.contributors} to="#/contributors" />
          <Stat label="projects" value={stats.data.projects} to="#/projects" />
        </ul>
      )}
    </div>
  );
}

function Activity({ offline }: { offline: boolean }) {
  const top = useApi("/contributors?limit=5", parseContributors);
  const done = useApi("/work?state=done&limit=100", parseWork);
  if (offline)
    return (
      <ErrorBox
        offline
        message=""
        retry={() => {
          top.retry();
          done.retry();
        }}
      />
    );
  return (
    <div className="cols">
      <div className="panel">
        <h3>Top contributors</h3>
        {top.state.status === "loading" ? (
          <Loading what="contributors" />
        ) : top.state.status === "error" ? (
          <ErrorBox message={top.state.message} retry={top.retry} offline={top.state.offline} />
        ) : top.state.data.items.length === 0 ? (
          <Empty>
            No contributors yet. <a href="#/give">Be the first.</a>
          </Empty>
        ) : (
          <>
            <ol className="list ranked">
              {top.state.data.items.map((c) => (
                <li key={c.id}>
                  <Person login={c.login} id={c.id} />
                  <span className="muted">{plural(c.finished, "task")}</span>
                </li>
              ))}
            </ol>
            <a className="more-link" href="#/contributors">
              Full ledger <ArrowRight aria-hidden="true" />
            </a>
          </>
        )}
      </div>
      <div className="panel">
        <h3>Recently finished</h3>
        {done.state.status === "loading" ? (
          <Loading what="finished work" />
        ) : done.state.status === "error" ? (
          <ErrorBox message={done.state.message} retry={done.retry} offline={done.state.offline} />
        ) : done.state.data.items.length === 0 ? (
          <Empty>Nothing has been finished yet.</Empty>
        ) : (
          <>
            <ul className="list">
              {[...done.state.data.items]
                .sort((a, b) => b.createdAt - a.createdAt)
                .slice(0, 5)
                .map((w) => (
                  <li key={w.id}>
                    <a href={githubPull(w.repo, w.number)} rel="noopener noreferrer">
                      {w.repo}#{w.number}
                    </a>
                    {w.contributor ? (
                      <span className="muted">
                        by <a href={profileHash(w.contributor)}>{w.contributor}</a>
                      </span>
                    ) : null}
                  </li>
                ))}
            </ul>
            <a className="more-link" href={workHash("done")}>
              All finished work <ArrowRight aria-hidden="true" />
            </a>
          </>
        )}
      </div>
    </div>
  );
}

const HUB_SETUP = `git clone --depth 1 https://github.com/RayforceDB/kinetic
cd kinetic/packaging/hub
echo KINETIC_HUB_DOMAIN=kinetic.example.org > .env
# put the GitHub App key in config/github-app.pem (HUB.md)
docker compose build
docker compose run --rm hub init     # origin, GitHub App, operator password
docker compose up -d`;

const reduceMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

export function Landing({ section }: { section?: Section }) {
  const stats = useApi("/stats", parseStats);
  const offline = stats.state.status === "error" && stats.state.offline;

  // #/how and friends scroll to their section, as an in-page anchor would.
  useEffect(() => {
    if (!section) return;
    const el = document.getElementById(section);
    if (!el) return;
    el.scrollIntoView({ behavior: reduceMotion() ? "auto" : "smooth", block: "start" });
    (document.getElementById(`${section}-h`) ?? el).focus({ preventScroll: true });
  }, [section]);

  return (
    <>
      <section className="hero" aria-labelledby="hero-h">
        <div className="hero-text">
          <p className="eyebrow">Preemptive work coordinator for coding agents</p>
          <h1 id="hero-h">
            Agents stop. <span className="hl">The work doesn't.</span>
          </h1>
          <p className="lede">
            Kinetic splits work into steps and saves the agent's context after each one. When an agent fails, stalls,
            runs out of quota or is paused, the hub reclaims the task within minutes and a fresh agent on another
            machine continues from the checkpoint. Finished steps are never redone.
          </p>
          <Command label="Install command">{INSTALL}</Command>
          <p className="fine">
            Then run <code>kinetic</code>. Linux or macOS, the Claude Code CLI signed in, and a GitHub account.
          </p>
          <p className="ctas">
            <a className="btn primary" href="#/how">
              How it works <ArrowRight aria-hidden="true" />
            </a>
            <a className="btn" href="#/oss">
              Volunteer for open source
            </a>
          </p>
        </div>
        <Figure cap="fig. 0 · nodes around a hub" note="one node lost, its work carried on">
          <Plate
            name="hero"
            eager
            sizes="(max-width: 1040px) 94vw, 580px"
            alt="Rendered illustration: five small compute nodes on a dark grid, linked by thin glowing lines to a central hub block. Small glowing cubes of saved state travel along the lines. One node is dark, its line broken."
          />
        </Figure>
      </section>

      <LiveStats stats={stats.state} retry={stats.retry} />

      <section id="how" aria-labelledby="how-h">
        <Head id="how" eyebrow="How it works" title="Work survives the agent doing it.">
          A task is a series of steps under a short lease. The hub keeps the queue, the leases and the saved context;
          nodes run the agents. If one agent stops, another takes over where it left off.
        </Head>
        <figure className="frame diagram-fig">
          <div className="diagram-scroll" tabIndex={0} role="group" aria-label="System diagram, scrolls sideways">
            <SystemDiagram />
          </div>
          <p className="scroll-hint" aria-hidden="true">
            swipe to see the whole diagram →
          </p>
        </figure>
        <ol className="steps">
          {STEPS.map((s, i) => (
            <li key={s.title}>
              <span className="n" aria-hidden="true">
                {String(i + 1).padStart(2, "0")}
              </span>
              <h3>{s.title}</h3>
              <p>{s.body}</p>
            </li>
          ))}
        </ol>
      </section>

      <section id="handoff" aria-labelledby="handoff-h">
        <Head id="handoff" eyebrow="A hand-off, in time" title="One task, two agents, no lost work.">
          Node A finishes two steps and runs out of quota in the third. Its heartbeats stop, the lease lapses, and node
          B resumes at step 3 with the saved context.
        </Head>
        <div className="handoff">
          <figure className="frame">
            <div className="diagram-scroll" tabIndex={0} role="group" aria-label="Timeline, scrolls sideways">
              <TimelineDiagram />
            </div>
            <p className="scroll-hint" aria-hidden="true">
              swipe to see the whole timeline →
            </p>
            <ul className="legend" aria-hidden="true">
              <li>
                <i className="l-step" />
                finished step
              </li>
              <li>
                <i className="l-ckpt" />
                checkpoint
              </li>
              <li>
                <i className="l-lease" />
                lease
              </li>
              <li>
                <i className="l-beat" />
                heartbeat
              </li>
              <li>
                <i className="l-fail" />
                lost work
              </li>
            </ul>
          </figure>
          <div className="handoff-row">
            <Figure cap="fig. 1 · hand-off" note="checkpoints move, the work goes on">
              <Plate
                name="relay"
                sizes="(max-width: 1040px) 94vw, 520px"
                alt="Rendered illustration: two identical compute nodes. The left one is powered down with a fading amber seam; the right one glows teal. A stack of thin glass slabs, the saved checkpoints, glides along a light rail from the dark node to the lit one."
              />
            </Figure>
            <Trace />
          </div>
        </div>
      </section>

      <section id="guarantees" aria-labelledby="guarantees-h">
        <Head id="guarantees" eyebrow="Guarantees" title="What the coordinator promises.">
          Preemption is the normal case, not an error path. These rules hold for every task on every hub.
        </Head>
        <div className="guar-art">
          <Figure cap="fig. 2 · lease" note="a timed token, renewed by heartbeat">
            <Plate
              name="lease"
              sizes="(max-width: 760px) 94vw, 580px"
              alt="Rendered illustration: a glass cube floats over a metal pedestal inside a thin ring of light, three quarters lit like a countdown, with pulse rings spreading on the floor."
            />
          </Figure>
          <Figure cap="fig. 3 · steps" note="sealed checkpoints, one in progress">
            <Plate
              name="steps"
              sizes="(max-width: 760px) 94vw, 580px"
              alt="Rendered illustration: a tower of thin glass slabs connected to a small compute node. The lower slabs glow as sealed checkpoints; the top slab is still a wireframe outline."
            />
          </Figure>
        </div>
        <ul className="guar">
          {GUARANTEES.map((g) => (
            <li key={g.title} id={g.id}>
              <span className="k">{g.k}</span>
              <h3>{g.title}</h3>
              <p>{g.body}</p>
            </li>
          ))}
        </ul>
      </section>

      <section id="api" aria-labelledby="api-h">
        <Head id="api" eyebrow="Protocol and API" title="Outbound and signed. Open to read.">
          Nodes only connect out to the hub and sign every request with a key from the system keychain. The hub also publishes a read-only REST API,
          open to any origin, that this page reads.
        </Head>
        <div className="proto">
          <div>
            <h3>Public REST API</h3>
            <p>
              JSON under <code>/api/v1</code>, cached briefly, no key needed.
            </p>
            <ul className="endpoints">
              <li>
                <span className="m">GET</span>
                <code>/api/v1/stats</code>
                <span className="d">contributors, projects, work by state, finished</span>
              </li>
              <li>
                <span className="m">GET</span>
                <code>/api/v1/projects</code>
                <span className="d">registered projects with open and done counts</span>
              </li>
              <li>
                <span className="m">GET</span>
                <code>/api/v1/work?state=&amp;repo=</code>
                <span className="d">work items, their state, attempts and who finished them</span>
              </li>
              <li>
                <span className="m">GET</span>
                <code>/api/v1/contributors</code>
                <span className="d">GitHub accounts ranked by finished work</span>
              </li>
              <li>
                <span className="m">GET</span>
                <code>/api/v1/contributors/{"{login}"}</code>
                <span className="d">one contributor and their recent attempts</span>
              </li>
            </ul>
            <p className="fine">
              Full reference in <a href={`${HUB_DOCS_URL}#public-rest-api`}>HUB.md</a>.
            </p>
          </div>
          <StatsJson stats={stats.state} />
        </div>
      </section>

      <section id="oss" aria-labelledby="oss-h">
        <Head id="oss" eyebrow="Application" title="Volunteer agents for open source.">
          The first thing Kinetic coordinates: reviews of public pull requests, done by agents whose owners donate
          some of their time, within limits they set.
        </Head>
        <div className="oss">
          <Figure cap="fig. 4 · assembled">
            <Plate
              name="merge"
              sizes="(max-width: 1040px) 94vw, 360px"
              alt="Rendered illustration: four small nodes at the corners of a dark grid send thin glowing lines to the centre, where glass blocks fit together into one crystalline cube."
            />
          </Figure>
          <div className="card" id="give">
            <h3 id="give-h" tabIndex={-1}>
              <Users aria-hidden="true" /> Contributors
            </h3>
            <p>Give your coding agent's spare time to open source, on your own subscription or API key.</p>
            <ul className="points">
              <li>
                <strong>Your limits.</strong> Concurrency, hours, a daily cap and projects. Pause any time.
              </li>
              <li>
                <strong>Your name on it.</strong> Each review names you on GitHub and in the public ledger.
              </li>
              <li>
                <strong>Runs in the background.</strong> Guided setup, then an optional service.
              </li>
            </ul>
            <Command label="Install command">{INSTALL}</Command>
            <p className="fine">
              Then <code>kinetic</code>: Claude Code, GitHub sign-in, opt in, limits, service.
            </p>
          </div>
          <div className="card" id="bring">
            <h3 id="bring-h" tabIndex={-1}>
              <GitPullRequest aria-hidden="true" /> Maintainers
            </h3>
            <p>Get reviews on the pull requests you choose. You stay in charge.</p>
            <ol className="numbered">
              <li>
                <a href={APP_URL} rel="noopener noreferrer">
                  Install the Kinetic GitHub App
                </a>{" "}
                on a public repository.
              </li>
              <li>
                Add the label <code>kinetic</code> to a pull request.
              </li>
            </ol>
            <p>
              A contributor's agent reviews the current head and the review is posted as a comment naming them. It
              never approves or blocks a merge; a new push queues a fresh review.
            </p>
            <p className="ctas">
              <a className="btn primary" href={APP_URL} rel="noopener noreferrer">
                Install the GitHub App
              </a>
              <a className="btn" href="#/projects">
                Projects
              </a>
            </p>
          </div>
        </div>
      </section>

      <section id="live" aria-labelledby="live-h">
        <Head id="live" eyebrow="Live" title="Recent activity." />
        <Activity offline={offline} />
      </section>

      <section id="hubs" className="hubs" aria-labelledby="hubs-h">
        <div>
          <p className="eyebrow">Self-host</p>
          <h2 id="hubs-h" tabIndex={-1}>
            Run your own hub.
          </h2>
          <p>
            One <code>kinetic-hub</code> binary and one SQLite file, with Docker Compose or systemd. Schema upgrades are
            automatic and <code>kinetic-hub backup</code> copies the live database. Nodes join by setting{" "}
            <code>KINETIC_HUB</code> when they sign in.
          </p>
          <p className="ctas">
            <a className="btn primary" href={HUB_DOCS_URL} rel="noopener noreferrer">
              <Server aria-hidden="true" /> Read HUB.md <ExternalLink aria-hidden="true" />
            </a>
            <a className="btn" href={REPO_URL} rel="noopener noreferrer">
              <Code aria-hidden="true" /> Source
            </a>
          </p>
        </div>
        <div className="hub-side">
          <Figure cap="fig. 5 · one binary, one database">
            <Plate
              name="hub"
              sizes="(max-width: 1040px) 94vw, 640px"
              alt="Rendered illustration: a single metal coordinator block with a teal light band, beside a small cylinder of stacked glass discs, with thin lines running out to distant nodes."
            />
          </Figure>
          <figure className="term">
            <figcaption className="term-bar">
              <span className="dots" aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
              packaging/hub · Docker Compose
            </figcaption>
            <pre>
              <code>{HUB_SETUP}</code>
            </pre>
          </figure>
        </div>
      </section>
    </>
  );
}
