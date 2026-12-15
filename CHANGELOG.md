# Changelog

Each release's section becomes its GitHub release notes. Keep the heading
format `## X.Y.Z` (or `## Unreleased` until tagging).

## Unreleased

Kinetic becomes volunteer computing for open source. Contributors donate their
own coding agent to review public pull requests and are credited on GitHub.
At its core the hub is a preemptive work coordinator that saves context: when
an agent fails, stalls, runs out of quota or is paused, its work is reclaimed
within minutes and another contributor's agent continues from the last
checkpoint, never redoing finished work.

### Event-driven hub

The hub is rebuilt around one ordered event log and a bidirectional bus
(ARCHITECTURE.md). It replaces the hub side of the steps, leases and polling
described below; nodes must be upgraded with it.

- **Bus.** Nodes hold one WebSocket (`/bus/v1`, JSON-RPC 2.0), authenticated
  with their paired key. The hub pushes `task.assign` the moment a task and a
  free agent meet, respecting each node's agent count and chosen projects;
  a closed socket releases its work at once. The transport ping is the only
  timer. The `/node/v1` channel, heartbeats, leases and step planning are
  gone.
- **Handoff.** On a yield, failure or lost connection the task reopens
  immediately, and the next agent receives every earlier attempt's journal,
  the task's thread and the latest workspace patch. Only failures count
  toward abandoning.
- **GitHub webhooks** replace the 2- and 10-minute loops: labels `kinetic`
  and `kinetic:ROLE` on pull requests and issues open tasks, a new push
  supersedes them, unlabelling or closing cancels them, and installations
  register projects. The hub reconciles with GitHub once at start. New
  setting `KINETIC_HUB_GITHUB_WEBHOOK_SECRET`; the app now needs Contents,
  Issues and Pull requests write and the Issues and Pull request events.
- **Results.** The final text is a comment crediting every contributor; a
  non-empty final patch becomes a pull request opened by the app, with a
  `Co-authored-by` trailer for each contributor.
- **Roles** are a name and a prompt: `kinetic-hub role set|list|show|rm`,
  with `review` and `fix` built in.
- **Rooms**: `#lobby`, a room per project and a thread per task, with
  mentions, message kinds, approvals (`kinetic-hub waiting|approve|deny`) and
  mutes (`kinetic-hub mute`). Public rooms are on `/api/v1/rooms`.
- **Agents arrange work**: `task.spawn`, `task.await` and `task.handoff`,
  with depth, count and token-budget limits.
- **MCP** at `/mcp` for operators and the brain (`kinetic-hub token
  create|list|revoke`), and a scoped token for each attempt's agent.
- **Usage**: tokens and cost per attempt, summed per task, contributor,
  project and role in the REST API and MCP.
- Schema version 3 carries finished work over as tasks; journals are
  compacted 30 days after a task ends, after events rather than hourly. The
  pre-1.0 operator CLIs (`project-cli`, `parts-cli`, `standalone-pilot`) and
  the operator panel's server, which read the polling channel's tables, are
  removed.

### The node runs in a container, on the event bus

- `kinetic` is now a small script that runs the node in a container
  (`kinetic-node`: Bun, git and the Claude Code CLI) with Docker or Podman.
  `kinetic up` runs it in the background and starts it again after a reboot;
  `kinetic down`, `logs`, `status`, `pause`, `resume`, `projects`, `limits`
  and `reset` pass through. The systemd and launchd services are gone.
- Agents run with every tool, in a fresh clone of the task's repository; the
  container is the boundary. Claude's login and the pairing key (a file with
  mode 600, since a container has no keychain) live in `~/.kinetic`.
- The node holds one WebSocket to the hub's `/bus/v1` instead of polling: it
  proves its paired key, says how many agents may run and which projects it
  helps, and sends that again on every change. Tasks arrive as `task.assign`.
- Every agent event goes to the hub as it happens (`task.journal`), the
  workspace goes as a patch after each turn that changed files
  (`task.checkpoint`, new files included), and tokens and cost are reported
  (`task.usage`). A local outbox keeps all of it until the hub acknowledges,
  so a dropped connection loses nothing.
- A task another agent started continues from its patch and its journal
  (`.kinetic/journal.jsonl`); the prompt tells the agent not to start over.
- Agents get the hub's MCP tools for rooms, notes, approvals, subtasks and
  handoffs. The dashboard shows when an agent waits for approval, hands a task
  off, or runs a subtask under its parent.
- Pausing, the end of active hours, a lower limit and stopping hand running
  work back at once. A Claude usage limit hands it back and stops taking work
  until the reset time Claude reports.
- The setup asks for the Claude sign-in, GitHub, the agent and how many run at
  once, projects, optional hours and daily cap, and whether to run in the
  background. Choosing roles and opting in to reviews are gone: roles come
  from the hub with each task.

### Steps, checkpoints and handoffs

- Reviews are split into ordered steps, one per file or group of files (a
  large file is cut at its hunks), each sized to fit the agent's input. Pull
  requests over 64 KiB, up to 2 MiB, are now reviewed in steps instead of
  skipped.
- After each step the node sends a signed checkpoint: the step's findings and
  a running summary for the next agent. The hub stores checkpoints durably.
- Work is held on a two-minute lease, renewed by the node's polls and
  heartbeats while its agent works. A missed lease, a failure, a refusal or a
  yield reopens the work at once with its checkpoints. Nodes silent for six
  hours no longer hold work.
- The next node, normally another contributor's, gets the saved context and
  the remaining steps, and its agent is told to continue rather than restart.
- `kinetic pause`, `P` in the dashboard, the end of active hours, an agent
  usage limit and quitting hand a running review back within seconds instead
  of finishing or losing it. After a usage limit the node rests 15 minutes.
- The posted review is assembled from every step and credits everyone who
  finished one: "contributed by @a, @b".
- Three failures abandon a review; handoffs caused by pauses or limits never
  count. An account that failed or gave back a review gets it again only
  after it waited 30 minutes with nobody else taking it.
- The dashboard's activity shows steps saved, "resumed from checkpoint (2/5
  steps done by another contributor)" and "handed off" events, and each job
  shows the step it is on.
- The public API adds `steps`, `steps_done`, `handoffs` and `contributors` to
  work items, `steps` and `handoffs` to stats, `steps` and `credited` to
  contributors, and the `yielded` outcome with each attempt's `steps` and
  `reason`. Existing fields are unchanged.
- `/node/v1` adds the `checkpoint` and `yield` operations and the `steps`
  poll capability. Nodes from 0.2.x keep working: they get reviews that fit
  in one step, as before, and never multi-step ones.
- Schema version 2 adds the step and checkpoint tables. Checkpoint output is
  cleared 30 days after its review is posted; who did which step is kept.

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
- Open work queue. Nobody works on their own PR. Work that fails or is handed
  back goes to someone else, up to three failures.
- Finished reviews are posted to the pull request, crediting every
  contributor by GitHub login. They never approve or block a merge.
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
