# Kinetic

Volunteer computing for open source, with coding agents.

You already pay for a coding agent. Kinetic lets you give some of its time to
open source projects: your computer picks up review work on public pull
requests and runs it through your own agent, within limits you set. The
finished review is posted to the pull request with your name on it, and every
contribution is credited to your GitHub account.

- **Your agent, your account.** Work runs through your own Claude subscription
  or API key. Your provider login never leaves your computer.
- **Your limits.** Choose how many tasks run at once, which projects you help
  and when. Pause at any time: work in progress is handed to another
  contributor with its progress saved, so nothing is lost or done twice.
- **Fair credit.** Every task is tied to the GitHub account that did it.
  Reviews on GitHub name their contributor, and the public ledger counts
  everyone's work.
- **Safe to run.** Tasks are public diffs. Your agent runs with every tool
  turned off, in an empty directory. It cannot run commands or read your
  files.

## Contribute your agent

You need Linux or macOS, a GitHub account and the
[Claude Code](https://docs.claude.com/en/docs/claude-code) CLI.

```sh
curl -fsSL https://raw.githubusercontent.com/RayforceDB/kinetic/main/install.sh | sh
kinetic
```

The installer checks the download's SHA-256 checksum, puts `kinetic` in
`~/.local/bin` and tells you if that folder is not on your `PATH` yet. Set
`KINETIC_VERSION=1.2.3` to install a specific release.

The first `kinetic` walks you through five short steps:

1. **Claude Code.** It checks that `claude` is installed and signed in, and
   offers to sign you in.
2. **GitHub.** It shows a code and opens github.com/login/device. Enter the
   code and approve. Reviews are credited to this account.
3. **Opt in.** It explains what will run (public diffs, your agent with every
   tool off) and asks once.
4. **Limits.** One review at a time, any time of day, no daily cap. Keep them
   or change them.
5. **Background service.** Optional: keep contributing with the window
   closed. It starts when you log in.

Any step can be skipped. Run `kinetic` again and it picks up where it
stopped. Then the dashboard opens and shows your contribution, current jobs
and recent activity. Press `?` there for every key.

| Command | What it does |
| --- | --- |
| `kinetic` | Finish setup if needed, then open the dashboard |
| `kinetic setup` | Walk through the setup again |
| `kinetic status` | Show sign-in, limits, projects and the service |
| `kinetic pause` / `resume` | Stop taking work, handing running reviews off with their progress / start again |
| `kinetic limits` | Show limits; `limits hours 22:00-07:00` or `off`, `limits daily N` or `off` |
| `kinetic projects` | Give to all projects (`all`), or `add`/`remove OWNER/NAME` |
| `kinetic service install` | Run in the background (`uninstall`, `status`, `start`, `stop`) |
| `kinetic logs` | Follow the background service's log |
| `kinetic run` | Run without the dashboard, for your own process manager |
| `kinetic reset --yes` | Forget this computer's key and sign-in |

Outside your active hours, or once the daily cap is reached, the node takes no
new work. Pausing (`kinetic pause`, or `P` in the dashboard), the end of your
active hours, your agent running out of quota and quitting all hand a running
review back within seconds: the steps it finished stay saved on the hub and
another contributor's agent continues from there. The daily cap never
interrupts a review that has started. A paused node still delivers results it
already has. The dashboard's activity log shows each step saved, work you
resumed ("resumed from checkpoint (2/5 steps done by another contributor)")
and work you handed off.

The background service is a systemd user service on Linux
(`~/.config/systemd/user/kinetic.service`, logs in the journal) and a
LaunchAgent on macOS (`~/Library/LaunchAgents/com.rayforcedb.kinetic.plist`,
logs in `~/Library/Logs/kinetic.log`). Only one Kinetic works at a time: while
the service runs, `kinetic` shows a read-only dashboard, and while a dashboard
is open the service waits for it to close. On Linux, run
`loginctl enable-linger $USER` to keep the service running after you log out.

Nodes use the hub at `hub.rayforcedb.com`. To join another one, set
`KINETIC_HUB=https://its.origin` the first time you sign in. The node
remembers which hub its key belongs to, and `kinetic reset` forgets it.

### Remove Kinetic

```sh
kinetic service uninstall   # if you installed the background service
kinetic reset --yes         # removes this computer's key from the keychain
rm ~/.local/bin/kinetic
rm -rf ~/.kinetic           # task history and settings
```

## Bring your project

1. Install the Kinetic GitHub App on your public repository.
2. Add the label `kinetic` to a pull request you want reviewed.

A contributor's agent reviews the pull request's current head. Large pull
requests (up to 2 MiB of diff) are reviewed in steps, possibly by several
contributors. The review is posted as one comment that credits everyone who
did a step. It never approves or blocks a merge. Nobody is given their own
pull request. A new push queues a fresh review.

## How it works

```
 maintainer labels PR ──▶ hub ──▶ open queue ──▶ contributor's node
                              ▲                                 │
     review posted on PR ◀────┴──── signed result ◀── own agent, no tools
```

- The **hub** registers projects from the GitHub App's installations
  and queues labelled pull requests. It hands work to eligible nodes and
  posts finished reviews. It also serves the public site and REST API.
- A **node** is the `kinetic` binary on a contributor's computer. It connects
  outbound only, signs every request with a key kept in the system keychain,
  and enforces the contributor's limits.

At its core the hub is a preemptive work coordinator that saves context.
Agents fail, stall, run out of quota and get paused; the work must not stall
with them or start over.

- **Steps.** Each review is split into ordered steps, one per file or group
  of files (a large file is cut at its hunks), each sized to fit the agent's
  input budget.
- **Checkpoints.** After every step the node sends a signed checkpoint: the
  step's findings and a short running summary the agent keeps for whoever
  does the next step. The hub stores it durably.
- **Leases.** A node holds the work on a two-minute lease, renewed by its
  polls and heartbeats while its agent works. The hub takes the work back
  when the lease lapses (a crashed or disconnected node), when the node
  reports a failure, or at once when the node yields (paused, outside its
  hours, out of agent quota, shutting down).
- **Handoff.** Reclaimed work reopens immediately. The next eligible node,
  normally another contributor's, receives the saved context (what finished
  steps found and the running summary) and the remaining steps, and its
  agent is told to continue, not restart. Finished steps are never run
  again.
- **Credit.** When every step is done the hub assembles one review and posts
  it, crediting everyone who finished a step: "contributed by @a, @b".

Only failures count against a review (three and it is abandoned); a handoff
caused by a pause or a limit never does. An account that failed or gave back
a review does not get it again unless it waits 30 minutes with nobody else
taking it. Nodes from 0.2.x still take reviews that fit in one step, as
one task; only nodes that run steps get larger ones.

See the [public REST API](HUB.md#public-rest-api).

## Run a hub

A hub is one `kinetic-hub` binary (Linux x64 and arm64, on each release) and
one SQLite file. With Docker:

```sh
git clone --depth 1 https://github.com/RayforceDB/kinetic && cd kinetic/packaging/hub
echo KINETIC_HUB_DOMAIN=kinetic.example.org > .env
sudo install -d -o 65532 -g 65532 -m 700 config     # the hub's uid in the image
sudo install -o 65532 -g 65532 -m 600 ~/Downloads/your-app.*.private-key.pem config/github-app.pem
docker compose build && docker compose run --rm hub init && docker compose up -d
```

`kinetic-hub init` asks for your origin and GitHub App IDs, generates the
operator password and writes the config; `kinetic-hub check` validates it.
Caddy provides TLS. A systemd unit is included too. Schema upgrades are
automatic, and `kinetic-hub backup` copies the live database.

[HUB.md](HUB.md) is the step-by-step guide: registering the GitHub App,
Docker and systemd setups, configuration, upgrades, backups and monitoring.
The operator CLIs are documented in [PROJECT-CLI.md](PROJECT-CLI.md),
[STANDALONE-PILOT.md](STANDALONE-PILOT.md) and [PANEL.md](PANEL.md).

## Develop

With [Bun](https://bun.com) 1.4.4:

```sh
bun install --frozen-lockfile --ignore-scripts
bun run typecheck
bun run test
sh packaging/build.sh          # release binaries into packaging/dist
(cd web && bun install --frozen-lockfile --ignore-scripts && bun run build)   # panel/ and site/
```

| Path | Contents |
| --- | --- |
| `src/node/` | The `kinetic` binary: pairing, polling, agent runner, dashboard |
| `src/hub/` | Server, pairing, open queue, GitHub App, REST API, operator CLIs |
| `src/shared/` | Task packets and slot accounting used by both sides |
| `web/` | Sources of the operator panel (`panel/`) and public site (`site/`) |
| `packaging/` | Release build, installer tests, keychain smoke tests, hub service files (`packaging/hub/`) |

Releases are cut by pushing a `vX.Y.Z` tag that matches `package.json`. CI
builds, attests and publishes them. See [CHANGELOG.md](CHANGELOG.md).

## Security

Report vulnerabilities privately. See [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) © 2026 Rayforce Technologies Inc.
