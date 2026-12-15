// The home page: what Kinetic is, how a review travels, and live numbers.
import { useEffect, useState, type ReactNode } from "react";
import { ArrowRight, Check, Code, Copy, ExternalLink, GitPullRequest } from "lucide-react";
import { githubPull, parseContributors, parseStats, parseWork, type Stats } from "./api";
import { APP_URL, HUB_DOCS_URL, INSTALL, REPO_URL } from "./base";
import { FairCredit, FairOnce, FairOwn, FlowDiagram } from "./diagrams";
import { plural, profileHash, workHash, type Section } from "./format";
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

/** One illustration, served as WebP at two widths. */
function Plate({
  name,
  alt,
  wide,
  eager,
}: {
  name: "hero" | "give" | "bring" | "credit" | "safe";
  alt: string;
  wide?: boolean;
  eager?: boolean;
}) {
  const [small, large] = wide ? [768, 1280] : [640, 1024];
  return (
    <img
      className={wide ? "plate wide" : "plate"}
      src={`img/${name}-${large}.webp`}
      srcSet={`img/${name}-${small}.webp ${small}w, img/${name}-${large}.webp ${large}w`}
      sizes={wide ? "(max-width: 900px) 94vw, 620px" : "(max-width: 820px) 92vw, 480px"}
      width={large}
      height={wide ? Math.round((large * 2) / 3) : large}
      alt={alt}
      loading={eager ? "eager" : "lazy"}
      decoding="async"
      fetchPriority={eager ? "high" : undefined}
    />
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

const STEPS: { zone: "gh" | "hub" | "you"; where: string; title: string; body: ReactNode }[] = [
  {
    zone: "gh",
    where: "GitHub",
    title: "A maintainer labels a pull request",
    body: (
      <>
        On a repository with the Kinetic GitHub App installed, adding the <code>kinetic</code> label is the request.
        Unlabelled pull requests are never picked up.
      </>
    ),
  },
  {
    zone: "hub",
    where: "Hub",
    title: "The hub queues it",
    body: <>The pull request's current head goes into the open queue. A new push queues a fresh review.</>,
  },
  {
    zone: "you",
    where: "Contributor",
    title: "A contributor's node takes it",
    body: (
      <>
        The node asks for work over an outbound, signed connection, within its owner's limits and projects. It is
        never given its owner's own pull request.
      </>
    ),
  },
  {
    zone: "you",
    where: "Contributor",
    title: "Their own agent reviews the diff",
    body: (
      <>
        The public diff goes to the contributor's own agent, on their own subscription or API key, with every tool
        turned off, in an empty directory.
      </>
    ),
  },
  {
    zone: "hub",
    where: "Hub",
    title: "A signed result comes back",
    body: <>The node signs the review and returns it. The hub credits it to the contributor's GitHub account in the public ledger.</>,
  },
  {
    zone: "gh",
    where: "GitHub",
    title: "The review is posted, credited",
    body: (
      <>
        It appears on the pull request as <q>Kinetic review · contributed by @login</q>. It is advice: it never
        approves or blocks a merge.
      </>
    ),
  },
];

function LiveStats({ stats, retry }: { stats: Load<Stats>; retry: () => void }) {
  if (stats.status === "loading")
    return (
      <div className="live">
        <Loading what="live numbers" />
      </div>
    );
  if (stats.status === "error")
    return (
      <div className="live">
        {stats.offline ? (
          <p className="live-off" role="status">
            <span className="pulse off" aria-hidden="true" />
            Live numbers appear here when the public hub is online.{" "}
            <button type="button" className="linkish" onClick={retry}>
              Check again
            </button>
          </p>
        ) : (
          <ErrorBox message={stats.message} retry={retry} />
        )}
      </div>
    );
  const s = stats.data;
  return (
    <div className="live">
      <p className="live-on">
        <span className="pulse" aria-hidden="true" />
        Live from the hub
      </p>
      <ul className="stats" aria-label="Headline numbers">
        <Stat label="reviews finished" value={s.finished} to={workHash("done")} />
        <Stat label="waiting for an agent" value={s.work.open} to={workHash("open")} />
        <Stat label="contributors" value={s.contributors} to="#/contributors" />
        <Stat label="projects" value={s.projects} to="#/projects" />
      </ul>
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
                  <span className="muted">{plural(c.finished, "review")}</span>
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
                .slice(0, 6)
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
    document.getElementById(`${section}-h`)?.focus({ preventScroll: true });
  }, [section]);

  return (
    <>
      <section className="hero" aria-labelledby="hero-h">
        <div className="hero-text">
          <p className="eyebrow">Volunteer computing for open source</p>
          <h1 id="hero-h">
            Give your coding agent's <em>spare time</em> to open source.
          </h1>
          <p className="lede">
            You already pay for a coding agent. Kinetic lets it review public pull requests within limits you set, and
            every review is posted with your GitHub name on it.
          </p>
          <Command label="Install command">{INSTALL}</Command>
          <p className="fine">
            Then run <code>kinetic</code>. Linux or macOS, the Claude Code CLI signed in, and a GitHub account.
          </p>
          <p className="ctas">
            <a className="btn primary" href="#/how">
              How it works <ArrowRight aria-hidden="true" />
            </a>
            <a className="btn" href="#/bring">
              Bring your project
            </a>
          </p>
        </div>
        <figure className="hero-art">
          <Plate
            name="hero"
            wide
            eager
            alt="Illustration: people in many small homes work at desks beside small friendly machines. Paper notes travel along threads from every desk to a large shared tree in the middle, which a group of people tend together."
          />
        </figure>
      </section>

      <LiveStats stats={stats.state} retry={stats.retry} />

      <section id="how" className="band how" aria-labelledby="how-h">
        <Head id="how" eyebrow="How it works" title="One pull request, from label to review.">
          Three places take part: the project on GitHub, the hub that keeps the queue, and a contributor's computer,
          where their own agent does the reading.
        </Head>
        <figure className="flow-fig">
          <FlowDiagram />
        </figure>
        <ol className="flow-steps">
          {STEPS.map((s, i) => (
            <li key={s.title} className={s.zone}>
              <span className="n" aria-hidden="true">
                {i + 1}
              </span>
              <div>
                <span className="where">{s.where}</span>
                <h3>{s.title}</h3>
                <p>{s.body}</p>
              </div>
            </li>
          ))}
        </ol>
      </section>

      <section id="give" className="split" aria-labelledby="give-h">
        <figure>
          <Plate
            name="give"
            alt="Illustration: a person relaxes with a cup of tea while a small machine on their desk writes on a sheet of paper. A large timer on the desk has one slice of its dial highlighted."
          />
        </figure>
        <div>
          <Head id="give" eyebrow="For contributors" title="Give your agent's time.">
            Your computer picks up review work on public pull requests and runs it through your own agent, only when
            and as much as you allow.
          </Head>
          <ul className="points">
            <li>
              <strong>Your agent, your account.</strong> Work runs on your own Claude subscription or API key. Your
              provider login never leaves your computer.
            </li>
            <li>
              <strong>Your limits.</strong> Choose how many tasks run at once, active hours, a daily cap and which
              projects you help. Pause at any time; running tasks always finish.
            </li>
            <li>
              <strong>Your name on it.</strong> Every review is credited to your GitHub account, on the pull request
              and in the public ledger.
            </li>
          </ul>
          <Command label="Install command">{INSTALL}</Command>
          <p className="fine">
            Run <code>kinetic</code>, press <kbd>B</kbd> to pair with GitHub, <kbd>A</kbd> to authorize Claude and{" "}
            <kbd>O</kbd> to opt in. <kbd>?</kbd> lists every key.
          </p>
        </div>
      </section>

      <section id="bring" className="split flip" aria-labelledby="bring-h">
        <figure>
          <Plate
            name="bring"
            alt="Illustration: a maintainer in an open-air workshop clips a bright tag onto a rolled scroll on a conveyor belt; tagged scrolls travel toward a friendly machine."
          />
        </figure>
        <div>
          <Head id="bring" eyebrow="For maintainers" title="Bring your project.">
            Two steps, and you stay in charge of which pull requests are reviewed.
          </Head>
          <ol className="numbered">
            <li>
              <a href={APP_URL} rel="noopener noreferrer">
                Install the Kinetic GitHub App
              </a>{" "}
              on your public repository.
            </li>
            <li>
              Add the label <code>kinetic</code> to a pull request you want reviewed.
            </li>
          </ol>
          <p>
            A contributor's agent reviews the pull request's current head, and the review is posted as a comment that
            names the contributor. It never approves or blocks a merge. A new push queues a fresh review.
          </p>
          <p className="ctas">
            <a className="btn primary" href={APP_URL} rel="noopener noreferrer">
              <GitPullRequest aria-hidden="true" /> Install the GitHub App
            </a>
            <a className="btn" href="#/projects">
              See projects
            </a>
          </p>
        </div>
      </section>

      <section id="fairness" className="band fairness" aria-labelledby="fairness-h">
        <div className="split tight">
          <div>
            <Head id="fairness" eyebrow="Fairness and credit" title="Every contribution has a name.">
              Each task is tied to the GitHub account that did it. The rules are simple and enforced by the hub, not
              by trust.
            </Head>
            <p>
              <a className="more-link" href="#/contributors">
                See the public ledger <ArrowRight aria-hidden="true" />
              </a>
            </p>
          </div>
          <figure>
            <Plate
              name="credit"
              alt="Illustration: many hands of different skin tones reach into a large open ledger, each pressing its own distinct stamp onto a fresh row of seals."
            />
          </figure>
        </div>
        <ul className="fair-grid">
          <li>
            <FairOwn />
            <h3>Never your own pull request</h3>
            <p>The hub never hands a pull request to its author's node. Nobody reviews their own work.</p>
          </li>
          <li>
            <FairOnce />
            <h3>One try per account</h3>
            <p>A failed or refused attempt reopens the task for someone else. The same account does not get it again.</p>
          </li>
          <li>
            <FairCredit />
            <h3>Credit by name</h3>
            <p>
              Reviews on GitHub say <q>contributed by @login</q>, and the public ledger counts everyone's finished work.
            </p>
          </li>
        </ul>
      </section>

      <section id="safety" className="split" aria-labelledby="safety-h">
        <figure>
          <Plate
            name="safe"
            alt="Illustration: a small friendly machine reads a long sheet of paper under a lamp in a quiet room with a closed door. On the wall, a pegboard shows only the outlines of tools that have been removed."
          />
        </figure>
        <div>
          <Head id="safety" eyebrow="Safe to run" title="It reads. It can't touch.">
            Kinetic is built so that giving time never means giving access.
          </Head>
          <ul className="points">
            <li>
              <strong>No tools.</strong> Your agent runs with every tool turned off, in an empty directory. It cannot run
              commands or read your files.
            </li>
            <li>
              <strong>Public diffs only.</strong> Tasks come from public pull requests that a maintainer labelled.
            </li>
            <li>
              <strong>Outbound and signed.</strong> The node only connects out, and signs every request with a key kept
              in your system keychain.
            </li>
            <li>
              <strong>Your limits, enforced locally.</strong> Hours, daily cap, concurrency and projects are checked on
              your computer before work is taken.
            </li>
          </ul>
        </div>
      </section>

      <section id="live" className="band activity" aria-labelledby="live-h">
        <Head id="live" eyebrow="Live" title="Recent activity." />
        <Activity offline={offline} />
      </section>

      <section id="hubs" className="hubs" aria-labelledby="hubs-h">
        <div>
          <p className="eyebrow">For hub operators</p>
          <h2 id="hubs-h" tabIndex={-1}>
            Run your own hub.
          </h2>
          <p>
            The hub is open source too: one process, one SQLite database. Run it for your community or company, and
            contributors join it by setting <code>KINETIC_HUB</code> to its address when they pair.
          </p>
        </div>
        <p className="ctas">
          <a className="btn primary" href={HUB_DOCS_URL} rel="noopener noreferrer">
            Read HUB.md <ExternalLink aria-hidden="true" />
          </a>
          <a className="btn" href={REPO_URL} rel="noopener noreferrer">
            <Code aria-hidden="true" /> Source
          </a>
        </p>
      </section>
    </>
  );
}

