# Changelog

Each release's section becomes its GitHub release notes. Keep the heading
format `## X.Y.Z` (or `## Unreleased` until tagging).

## Unreleased

Kinetic becomes volunteer computing for open source. Contributors donate their
own coding agent to review public pull requests and are credited on GitHub.

### Contributors (node)

- Pair by signing in with GitHub. `kinetic status` shows the account.
- `kinetic projects` chooses which projects to give capacity to: all, or a
  list.
- Several tasks run at once up to your limit. Polling continues while tasks
  run.
- A crash or failed task no longer holds its slot forever. Only one node
  process runs per user.
- Clear connection states (offline, clock skew, rate limited, revoked, and
  others) with backoff. A revoked node can pair again.
- New commands: `reset`, `resume`, `projects`, `version`. Unknown commands
  print usage.

### Coordinators

- New server (`src/coordinator/server.ts`) for pairing, the node channel, a
  health check and a public read-only REST API. It runs behind a
  TLS-terminating proxy or terminates TLS itself, and has rate limits,
  request size limits and JSON logs.
- Contributor sign-in through GitHub's device flow, with an account-age
  policy and an optional allowlist.
- Open work queue. Nobody works on their own PR. Failed attempts go to
  someone else, up to three tries.
- Any public repository can take part. The RayforceDB-only restriction is
  removed.
- `/node/v1` reports distinct errors, and refuses oversized bodies before
  parsing them.
- Operator pairing shows the device name and key fingerprint before
  approval.

### Project

- MIT license.
- Sources reorganized into `src/node`, `src/coordinator` and `src/shared`.
  Experimental modules are removed.
- CI typechecks and runs on pushes to main. Releases are built by CI with
  signed build provenance.
- `KINETIC_VERSION=X.Y.Z` installs a specific release.
