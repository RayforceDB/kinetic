# Running a coordinator

The coordinator pairs nodes and hands them work over the signed `/node/v1`
channel. One process serves pairing, the node channel and a health check from
a single SQLite database.

## Operator password

Generate a random 64-character hex password and keep it in a password manager.
The server only receives its SHA-256 verifier:

```sh
openssl rand -hex 32                      # the password; store it
printf %s "$PASSWORD" | sha256sum | cut -d' ' -f1 > verifier
```

The operator signs in to `/pair` as `kinetic` with that password (HTTP Basic).
Do not use a human-chosen password; the verifier is not a password hash.

## Start

Behind a reverse proxy that terminates TLS (recommended):

```sh
bun src/coordinator/server.ts --db=/var/lib/kinetic/coordinator.db \
  --origin=https://kinetic.example.org --listen=127.0.0.1:8080 --trust-proxy < verifier
```

`--origin` is the public HTTPS origin nodes and browsers use. The server builds
request URLs from it, never from the `Host` header. Pass `--trust-proxy` only
when the proxy is the sole route to the listener. The server then rate limits
by the last `X-Forwarded-For` entry, the address the proxy appends.

Caddy example:

```
kinetic.example.org {
	reverse_proxy 127.0.0.1:8080
}
```

To terminate TLS in Bun instead, add `--tls-cert=FILE --tls-key=FILE` and
listen on a public address. Drop `--trust-proxy` in that case.

Nodes use `https://kinetic.rayforcedb.com` by default. Contributors join your
coordinator by pairing with `KINETIC_COORDINATOR=https://kinetic.example.org kinetic`.
The node records the coordinator with its key.

## Contributor sign-in with GitHub

Every contributor is a GitHub account. Kinetic records which account each
node belongs to, so its work can be credited to that person on GitHub. With a
GitHub App client ID, nodes pair by signing in to GitHub; no operator approval
is needed.

1. In the organization's settings, open Developer settings > GitHub Apps and
   create an app. Turn off the webhook. Under "Where can this GitHub App be
   installed?" choose any account, so open source projects can add it later.
2. Check "Enable Device Flow". Sign-in needs no repository permissions.
3. Copy the client ID (it starts with `Iv`). No client secret is used.
4. Start the server with it:

```sh
bun src/coordinator/server.ts --db=... --origin=... \
  --github-client-id=Iv23liEXAMPLE [--github-min-age-days=30] [--github-allow=alice,bob]
```

The node shows a code and opens `https://github.com/login/device`. Nodes open
only that exact page, whatever a coordinator sends. Once the contributor signs
in, the coordinator reads their account ID and login, binds the node's key to
it, and discards the token. GitHub's device code and token are never stored.

Policy:

- Only user accounts can pair, not organizations or bots.
- `--github-min-age-days` (default 30) refuses newer accounts, which makes
  throwaway accounts less useful. Use 0 to accept any age.
- `--github-allow` limits sign-in to the listed logins.

A refused account sees the reason on its node, and nothing is paired. One
account can pair several computers.

Without `--github-client-id`, the operator approves each node at `/pair` as
described below.

## Projects join through the GitHub App

A project joins Kinetic by installing the same GitHub App. The installation is
the maintainers' consent: the coordinator only takes in pull requests from
repositories the app is installed on, and only from public, unarchived ones.

1. In the app's settings, under Permissions > Repository permissions, grant
   read access to Metadata, Contents and Issues, and read and write access to
   Pull requests, which is used only to post reviews. Nothing else. Subscribe
   to no events.
2. Under "Private keys", generate a private key and save the downloaded
   `.pem` file where only the coordinator's user can read it
   (`chmod 600`). Note the numeric App ID at the top of the settings page; it
   is not the client ID.
3. Start the server with both, alongside `--github-client-id`:

```sh
bun src/coordinator/server.ts --db=... --origin=... --github-client-id=Iv23liEXAMPLE \
  --github-app-id=123456 --github-app-key=/etc/kinetic/github-app.pem < verifier
```

`--github-app-id` and `--github-app-key` go together. The server will not start
if the key file is unreadable or is not an RSA private key.

With the app configured, the coordinator:

- syncs the projects registry at startup and every 10 minutes. It lists the
  app's installations and their repositories. A repository the app can no
  longer reach (removed from the installation, uninstalled, suspended, made
  private or archived) becomes inactive but keeps its row; renames are
  followed by repository ID.
- runs intake every 2 minutes. For each active project it reads the open pull
  requests labelled `kinetic` and queues a review of each head commit as open
  work, credited to the PR's author so nobody is given their own PR. Drafts
  and PRs from deleted or private forks are skipped. A new push replaces open
  work for the old head.

- publishes every 2 minutes. Each finished review is posted to its pull
  request as a comment review on the reviewed commit, headed "Kinetic review ·
  contributed by @login" so the contributor is credited and notified. Kinetic
  never approves or requests changes, so it cannot block a merge. The model's
  summary is quoted with @mentions and #references neutralized. A hidden
  marker prevents duplicate posts after a crash. A failed post is retried up
  to 5 times. Output that is not a valid review is never posted. The
  `work_publication` table records the review URL or the last error.

Each loop run logs one JSON line with its counts (`job: sync`, `job: intake`
or `job: publish`). A failed run logs `level: error` and the loop carries on.
Installation tokens live only in memory and are never logged.

Patches over 64 KiB, and patches the checker cannot verify (binary files,
for example), are not queued. They are recorded once per head in the
`intake_skips` table:

```sh
sqlite3 /var/lib/kinetic/coordinator.db 'SELECT * FROM intake_skips ORDER BY at DESC LIMIT 20'
```

### For maintainers

1. Install the app on your account or organization from its public page
   (`https://github.com/apps/<app-name>`) and choose the public repositories
   Kinetic may review. You can remove a repository or uninstall at any time.
2. Add the label `kinetic` to a pull request you want reviewed. Create the
   label in the repository first if it does not exist. The PR must be open,
   not a draft, and from a public branch or fork.
3. Within a few minutes a contributor's node takes the review. Each new push
   is reviewed again while the label stays on. Removing the label stops new
   reviews; one already queued for the current head still runs.

## Routes

| Route | Who | Purpose |
| --- | --- | --- |
| `GET/POST /pair` | operator | Without GitHub sign-in: enter a device's code, review its name and key fingerprint, approve |
| `POST /pair/request`, `/pair/status` | nodes | Request a pairing code and poll for approval |
| `POST /node/v1` | paired nodes | Signed polls, heartbeats and results |
| `GET /healthz` | monitoring | Liveness |

Errors on `/node/v1`: `401 unknown-device` (not approved or revoked),
`403 clock` (node clock more than 60 s off; the reply carries the coordinator's
time), `403 denied`, `413` (body over 424 KiB), `429` with `Retry-After`, and
`503 unavailable` (storage error; retry).

## Public REST API

Read-only JSON under `/api/v1`, open to any origin (CORS `*`), cached for 15
seconds. Lists take `limit` (1–100, default 50) and `cursor` (from `next`).

| Endpoint | Returns |
| --- | --- |
| `GET /api/v1/stats` | Contributor and project counts, work by state, finished attempts |
| `GET /api/v1/projects` | Active registered projects with open and done work counts |
| `GET /api/v1/work?state=&repo=` | Work items: repo, PR number, head, role, state, attempts, and who finished it |
| `GET /api/v1/contributors` | GitHub accounts ranked by finished work, with device counts |
| `GET /api/v1/contributors/{login}` | One contributor and their 50 most recent attempts |

It never returns device keys or pins, device names, task sources or model
output.

## Limits and logs

- Request bodies: 512 KiB.
- Requests per client address per minute: 5 code requests, 60 status checks,
  60 operator requests, 240 node requests, 240 API requests, 60 for anything else.
- Pairing: one live request per device key, at most 1000 pending overall.
- One JSON line per request on stdout: time, client address, method, path,
  status, duration. Bodies, keys, codes and credentials are never logged.
  Internal errors add a line with `level: error`.

## Queueing work

Use the operator CLIs against the same database:
[PROJECT-CLI.md](PROJECT-CLI.md) for public pull request work,
[STANDALONE-PILOT.md](STANDALONE-PILOT.md) for the fixed review task, and
[PANEL.md](PANEL.md) for the read-only panel.
