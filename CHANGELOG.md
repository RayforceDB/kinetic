# Changelog

Each release's section becomes its GitHub release notes. Keep the heading
format `## X.Y.Z` (or `## Unreleased` until tagging).

## Unreleased

Kinetic becomes volunteer computing for open source. Contributors donate their
own coding agent to review public pull requests and are credited on GitHub.

### Contributors (node)

- Nodes use the public hub at `https://hub.rayforcedb.com`.
  `kinetic.rayforcedb.com` is now the project site.
- Guided first run. `kinetic` walks you through checking Claude Code,
  signing in with GitHub, opting in, limits and the background service, in
  plain language. Any step can be skipped, and the next run picks up where it
  stopped. `kinetic setup` walks through it again; `kinetic dashboard` skips
  it. Without a terminal, `kinetic` lists what is left and exits.
- Background service: `kinetic service install|uninstall|status|start|stop`
  sets up a systemd user service on Linux or a LaunchAgent on macOS. It runs
  the new headless `kinetic run` and restarts it after failures.
  `kinetic logs` follows its log.
- Only one Kinetic works at a time. While the service runs, `kinetic` opens a
  read-only dashboard; while a dashboard is open, the service waits for it.
- The installer ends with the next step and, when `~/.local/bin` is not on
  `PATH`, the exact line to add for your shell.
- Pair by signing in with GitHub. `kinetic status` shows the account.
- `kinetic projects` chooses which projects to give capacity to: all, or a
  list.
- Several tasks run at once up to your limit. Polling continues while tasks
  run.
- A crash or failed task no longer holds its slot forever. Only one node
  process runs per user.
- Clear connection states (offline, clock skew, rate limited, revoked, and
  others) with backoff. A revoked node can pair again.
- Contributor limits: active hours (`kinetic limits hours 22:00-07:00`) and
  a daily task cap (`kinetic limits daily 20`). Outside them the node
  declines new work and advertises no capacity.
- Rich dashboard. The header shows your GitHub login, the connection state
  and your limits. Jobs show repo#PR, role and elapsed time. It also shows
  your contribution today, over 7 days and in total, a persistent activity
  log, an inline project chooser (`J`) and help (`?`). It adapts to the
  terminal size.
- Join any hub with `KINETIC_HUB`. The node pins it to its
  key.
- New commands: `reset`, `resume`, `projects`, `limits`, `version`. Unknown
  commands print usage.

### Hubs

- New server (`kinetic-hub`) for pairing, the node channel, a
  health check, a public read-only REST API and a public site with a
  contributor leaderboard and profiles. It runs behind a
  TLS-terminating proxy or terminates TLS itself, and has rate limits,
  request size limits and JSON logs.
- Contributor sign-in through GitHub's device flow, with an account-age
  policy and an optional allowlist.
- Projects register by installing the Kinetic GitHub App. Pull requests
  labelled `kinetic` are queued for review automatically.
- Open work queue. Nobody works on their own PR. Failed attempts go to
  someone else, up to three tries.
- Finished reviews are posted to the pull request, crediting the contributor
  by GitHub login. They never approve or block a merge.
- Any public repository can take part. The RayforceDB-only restriction is
  removed.
- `/node/v1` reports distinct errors, and refuses oversized bodies before
  parsing them.
- Operator pairing shows the device name and key fingerprint before
  approval.
- `kinetic-hub` release binary for Linux x64 and arm64, with the public site
  embedded. Commands: `serve`, `init` (asks the origin and GitHub App IDs,
  generates the operator password, writes a mode 600 env file), `check`
  (validates settings, key, database and the GitHub App with GitHub),
  `backup FILE` (consistent copy of the live database) and `health`.
- Configuration from `KINETIC_HUB_*` environment variables or an env file
  (`--config`), with flags taking precedence. The operator verifier can come
  from `KINETIC_HUB_OPERATOR_VERIFIER` or a file; reading it on stdin still
  works.
- A systemd unit with a dedicated user and sandboxing, and a Dockerfile and
  Docker Compose setup with Caddy for automatic TLS (`packaging/hub/`).
- Versioned database schema. A hub migrates its database at start, after
  backing it up, and refuses a database from a newer version. Databases from
  earlier hubs are adopted in place.
- Hourly cleanup of expired replay nonces and pairing requests, and of intake
  markers older than 90 days.
- HUB.md is now a step-by-step deployment guide.

### Project

- MIT license.
- Sources reorganized into `src/node`, `src/hub` and `src/shared`.
  Experimental modules are removed.
- CI typechecks and runs on pushes to main. Releases are built by CI with
  signed build provenance.
- `KINETIC_VERSION=X.Y.Z` installs a specific release.
