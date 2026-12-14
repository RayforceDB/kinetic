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
  and when. Pause at any time.
- **Fair credit.** Every task is tied to the GitHub account that did it.
  Reviews on GitHub name their contributor, and the public ledger counts
  everyone's work.
- **Safe to run.** Tasks are public diffs. Your agent runs with every tool
  turned off, in an empty directory. It cannot run commands or read your
  files.

## Contribute your agent

Requirements: Linux or macOS, the [Claude Code](https://docs.claude.com/en/docs/claude-code) CLI signed in (`claude auth status`), and a GitHub account.

```sh
curl -fsSL https://raw.githubusercontent.com/RayforceDB/kinetic/main/install.sh | sh
kinetic
```

The installer verifies the binary's SHA-256 checksum and installs to
`~/.local/bin`. Set `KINETIC_VERSION=1.2.3` to install a specific release.

Nodes use the coordinator at `kinetic.rayforcedb.com`. To join another one,
set `KINETIC_COORDINATOR=https://its.origin` the first time you pair. The
node remembers which coordinator its key belongs to, and `kinetic reset`
forgets it.

`kinetic` opens the dashboard. Press `B` to pair: sign in with GitHub at the
page it opens. Press `A` to authorize Claude, then `O` to opt in to reviews.
`J` chooses projects, and `?` lists every key. The dashboard shows your
contribution today and in total, and a log of recent activity.

| Command | What it does |
| --- | --- |
| `kinetic` | Pair if needed, then run the dashboard |
| `kinetic status` | Show pairing, limits and projects |
| `kinetic projects` | Give to all projects (`all`), or `add`/`remove OWNER/NAME` |
| `kinetic limits` | Show limits; `limits hours 22:00-07:00` or `off`, `limits daily N` or `off` |
| `kinetic pause` / `resume` | Stop taking new work / start again |
| `kinetic reset --yes` | Forget this computer's key and pairing |
| `kinetic version` | Print the version |

Outside your active hours, or once the daily cap is reached, the node takes no
new work. Running tasks always finish, and a paused node still delivers
results it already has.

## Bring your project

1. Install the Kinetic GitHub App on your public repository.
2. Add the label `kinetic` to a pull request you want reviewed.

A contributor's agent reviews the pull request's current head. The review is
posted as a comment that credits the contributor. It never approves or blocks
a merge. Nobody is given their own pull request. A new push queues a fresh
review.

## How it works

```
 maintainer labels PR ──▶ coordinator ──▶ open queue ──▶ contributor's node
                              ▲                                 │
     review posted on PR ◀────┴──── signed result ◀── own agent, no tools
```

- The **coordinator** registers projects from the GitHub App's installations
  and queues labelled pull requests. It hands work to eligible nodes and
  posts finished reviews. It also serves the public site and REST API.
- A **node** is the `kinetic` binary on a contributor's computer. It connects
  outbound only, signs every request with a key kept in the system keychain,
  and enforces the contributor's limits.

See the [public REST API](COORDINATOR.md#public-rest-api).

## Run a coordinator

See [COORDINATOR.md](COORDINATOR.md). The operator CLIs are documented in
[PROJECT-CLI.md](PROJECT-CLI.md), [STANDALONE-PILOT.md](STANDALONE-PILOT.md)
and [PANEL.md](PANEL.md).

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
| `src/coordinator/` | Server, pairing, open queue, GitHub App, REST API, operator CLIs |
| `src/shared/` | Task packets and slot accounting used by both sides |
| `web/` | Sources of the operator panel (`panel/`) and public site (`site/`) |
| `packaging/` | Release build, installer tests and keychain smoke tests |

Releases are cut by pushing a `vX.Y.Z` tag that matches `package.json`. CI
builds, attests and publishes them. See [CHANGELOG.md](CHANGELOG.md).

## Security

Report vulnerabilities privately. See [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) © 2026 Rayforce Technologies Inc.
