# Running a hub

The hub is Kinetic's server. One `kinetic-hub` process with one SQLite
database pairs contributors' nodes and hands them work over the signed
`/node/v1` channel. It registers projects through a GitHub App, queues their
labelled pull requests and posts finished reviews. It also serves the public
site and the read-only REST API under `/api/v1`. The public hub runs at
`https://hub.rayforcedb.com`. This guide sets up your own.

Setup takes about ten minutes:

1. Pick a DNS name for the hub, such as `kinetic.example.org`, and point it at
   the server. Ports 80 and 443 must be reachable for the TLS certificate.
2. [Register a GitHub App](#register-the-github-app) (5 minutes).
3. Follow [Quick start (Docker)](#quick-start-docker) or
   [Quick start (systemd)](#quick-start-systemd).

## Register the GitHub App

Contributors sign in with this app, and projects join by installing it.

1. Open your organization's (or account's) Settings > Developer settings >
   GitHub Apps > New GitHub App.
2. Name it, and set the homepage URL to your hub's origin
   (`https://kinetic.example.org`). No callback URL is needed.
3. Check **Enable Device Flow**.
4. Under Webhook, uncheck **Active**. Kinetic subscribes to no events.
5. Under Permissions > Repository permissions, grant exactly:
   - Metadata: read
   - Contents: read
   - Issues: read
   - Pull requests: read and write (used only to post reviews)

   Nothing else. No organization or account permissions.
6. Under "Where can this GitHub App be installed?", choose **Any account**,
   so any open source project can install it.
7. Create the app. On its settings page note the **App ID** (a number) and
   the **Client ID** (starts with `Iv`). No client secret is used.
8. Under Private keys, **Generate a private key**. Your browser downloads a
   `.pem` file; you install it on the hub below.

`kinetic-hub check` later confirms the IDs and key work, Device Flow is on and
the permissions match this list.

## Quick start (Docker)

Docker Compose runs the hub behind [Caddy](https://caddyserver.com), which
gets and renews the TLS certificate. Needs Docker with Compose v2.

```sh
git clone --depth 1 https://github.com/RayforceDB/kinetic   # or --branch vX.Y.Z
cd kinetic/packaging/hub
echo KINETIC_HUB_DOMAIN=kinetic.example.org > .env

# The hub runs as uid 65532; its config directory and key belong to it.
sudo install -d -o 65532 -g 65532 -m 700 config
sudo install -o 65532 -g 65532 -m 600 ~/Downloads/your-app.*.private-key.pem config/github-app.pem

docker compose build
docker compose run --rm hub init     # asks the origin and the app IDs; prints the operator password
docker compose run --rm hub check
docker compose up -d
curl https://kinetic.example.org/healthz    # {"ok":true}
```

`init` writes `config/hub.env`. Accept the default key path
(`/etc/kinetic-hub/github-app.pem`, the file you just installed). The database
lives in the `hub-data` volume at `/var/lib/kinetic-hub/hub.db`. The hub
listens only on the Compose network; Caddy is its only route in.

## Quick start (systemd)

For a Linux server (x64 or arm64) with systemd.

1. Install the binary and check it against the release's checksums:

   ```sh
   arch=$(uname -m | sed 's/x86_64/x64/;s/aarch64/arm64/')
   base=https://github.com/RayforceDB/kinetic/releases/latest/download
   curl -fsSLO "$base/kinetic-hub-linux-$arch" -O "$base/SHA256SUMS"
   sha256sum --check --ignore-missing SHA256SUMS
   sudo install -m 755 "kinetic-hub-linux-$arch" /usr/local/bin/kinetic-hub
   ```

   Releases also carry signed build provenance:
   `gh attestation verify kinetic-hub-linux-$arch --repo RayforceDB/kinetic`.

2. Create the service user, the config directory and the key:

   ```sh
   sudo useradd --system --no-create-home --shell /usr/sbin/nologin kinetic-hub
   sudo install -d -o kinetic-hub -g kinetic-hub -m 700 /etc/kinetic-hub
   sudo install -o kinetic-hub -g kinetic-hub -m 600 ~/Downloads/your-app.*.private-key.pem /etc/kinetic-hub/github-app.pem
   ```

3. Configure. `init` asks the origin and the app IDs, generates the operator
   password and writes `/etc/kinetic-hub/hub.env` (mode 600):

   ```sh
   sudo -u kinetic-hub kinetic-hub init
   sudo -u kinetic-hub kinetic-hub check --config=/etc/kinetic-hub/hub.env
   ```

4. Install and start the service:

   ```sh
   sudo curl -fsSL -o /etc/systemd/system/kinetic-hub.service \
     https://raw.githubusercontent.com/RayforceDB/kinetic/main/packaging/hub/kinetic-hub.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now kinetic-hub
   ```

   The unit runs the hub as `kinetic-hub` with a read-only system, no
   capabilities and a syscall filter. Its database is
   `/var/lib/kinetic-hub/hub.db` (systemd's `StateDirectory`).

5. Put a TLS-terminating proxy in front. With Caddy, `/etc/caddy/Caddyfile`:

   ```
   kinetic.example.org {
   	reverse_proxy 127.0.0.1:8080
   }
   ```

   Then `sudo systemctl reload caddy` and
   `curl https://kinetic.example.org/healthz`.

## Operator password

`init` prints a random 64-hex-character operator password once. Store it in a
password manager. The hub keeps only its SHA-256, the "verifier"
(`KINETIC_HUB_OPERATOR_VERIFIER`). Sign in to `/pair` as `kinetic` with it to
approve nodes by hand when GitHub sign-in is off. To change it, run
`kinetic-hub init --force` again and restart; this rewrites the whole env file.

Do not use a human-chosen password: the verifier is a plain hash, not a
password hash. To make one by hand:

```sh
openssl rand -hex 32                                   # the password; store it
printf %s "$PASSWORD" | sha256sum | cut -d' ' -f1      # the verifier
```

## Configuration

Every setting is a flag or an environment variable: `--github-app-id` is
`KINETIC_HUB_GITHUB_APP_ID`, and so on. Flags win over the environment, which
wins over the env file named by `--config` or `KINETIC_HUB_CONFIG`. The env
file holds `KINETIC_HUB_*=value` lines, the format systemd's `EnvironmentFile`
reads. Unknown `KINETIC_HUB_*` names are errors, so typos do not pass
silently.

| Variable | Default | Meaning |
| --- | --- | --- |
| `KINETIC_HUB_CONFIG` | | Env file to read (the Docker image sets `/etc/kinetic-hub/hub.env`) |
| `KINETIC_HUB_ORIGIN` | required | Public `https://` origin. Request URLs are built from it, never from `Host` |
| `KINETIC_HUB_DB` | `$STATE_DIRECTORY/hub.db` | SQLite database path |
| `KINETIC_HUB_LISTEN` | `127.0.0.1:8080` | Listen address |
| `KINETIC_HUB_TRUST_PROXY` | `false` | Rate limit by the last `X-Forwarded-For` entry, the address the proxy appends. Set only when the proxy is the sole route to the listener |
| `KINETIC_HUB_TLS_CERT`, `KINETIC_HUB_TLS_KEY` | | Terminate TLS in the hub instead of a proxy (PEM files); listen publicly and leave trust-proxy off |
| `KINETIC_HUB_GITHUB_CLIENT_ID` | | GitHub App client ID: contributors pair by GitHub sign-in |
| `KINETIC_HUB_GITHUB_MIN_AGE_DAYS` | `30` | Refuse GitHub accounts younger than this; `0` accepts any |
| `KINETIC_HUB_GITHUB_ALLOW` | | Comma-separated logins: only these may sign in |
| `KINETIC_HUB_GITHUB_APP_ID`, `KINETIC_HUB_GITHUB_APP_KEY` | | Numeric App ID and private key path: project registry, intake and publishing |
| `KINETIC_HUB_OPERATOR_VERIFIER` | | SHA-256 hex of the operator password |
| `KINETIC_HUB_OPERATOR_VERIFIER_FILE` | | Or a file holding it (for Docker secrets) |

Without either verifier setting, `kinetic-hub serve` reads the verifier on
stdin, as hubs before 1.0 did:
`kinetic-hub --db=... --origin=... < verifier`. Running from source,
`bun src/hub/kinetic-hub.ts` (or the older `bun src/hub/server.ts`) takes the
same options.

### Commands

| Command | What it does |
| --- | --- |
| `kinetic-hub` or `kinetic-hub serve` | Run the hub |
| `kinetic-hub init [--config=FILE] [--force]` | Write the env file (default `/etc/kinetic-hub/hub.env`) and a new operator password. Flags such as `--origin=` answer questions up front |
| `kinetic-hub check [--offline]` | Validate settings, key, TLS files and database; unless `--offline`, confirm the GitHub App and Device Flow with GitHub. Exits 1 on any `FAIL` |
| `kinetic-hub backup FILE` | Write a consistent copy of the live database |
| `kinetic-hub health` | Exit 0 when the local hub answers `/healthz` (the Docker health check) |
| `kinetic-hub version` | Print the version |

## Upgrades

Install the new release and restart; nothing else is needed.

- systemd: repeat step 1 of the quick start, then
  `sudo systemctl restart kinetic-hub`.
- Docker: `git pull` (or check out the new tag), then
  `docker compose build && docker compose up -d`.

The database schema is versioned (`PRAGMA user_version`). At start the hub
applies any pending migrations, each in one transaction. Before it changes an
existing database it writes a backup to `backups/hub-vN-TIME.db` next to the
database, where N is the old schema version. A database written by a hub
before 1.0 is adopted as version 1 in place.

Schema version 2 (checkpoints) adds `work_step` and `node_release`, adds
failure, step and lease columns to `work` and `work_attempt`, gives every
existing work item one step over its whole patch (a finished one keeps its
review as that step's result) and gives open attempts a fresh lease.

A hub refuses to start on a database from a newer version, so a downgrade
cannot damage it. To go back, restore the backup taken before the upgrade,
then install the older binary.

## Backups

```sh
# systemd
sudo -u kinetic-hub kinetic-hub backup --config=/etc/kinetic-hub/hub.env \
  /var/lib/kinetic-hub/backups/hub-$(date +%F).db
# Docker
docker compose exec hub kinetic-hub backup /var/lib/kinetic-hub/backups/hub-$(date +%F).db
docker compose cp hub:/var/lib/kinetic-hub/backups/hub-$(date +%F).db .
```

`backup` copies the database with SQLite's `VACUUM INTO` while the hub keeps
running. The copy is compact, mode 600, integrity-checked and has no `-wal`
file. It never overwrites an existing file. Copy backups off the server. For
a daily backup, a crontab line for the `kinetic-hub` user (`sudo crontab -u
kinetic-hub -e`):

```
17 3 * * * /usr/local/bin/kinetic-hub backup --config=/etc/kinetic-hub/hub.env /var/lib/kinetic-hub/backups/hub-$(date +\%F).db
```

To restore:

```sh
sudo systemctl stop kinetic-hub
sudo -u kinetic-hub rm -f /var/lib/kinetic-hub/hub.db-wal /var/lib/kinetic-hub/hub.db-shm
sudo install -o kinetic-hub -g kinetic-hub -m 600 hub-2026-12-15.db /var/lib/kinetic-hub/hub.db
sudo systemctl start kinetic-hub
```

With Docker, from `packaging/hub`, with the backup in the current directory:

```sh
docker compose stop hub
docker run --rm --volumes-from "$(docker compose ps -aq hub)" -v "$PWD":/backup busybox \
  sh -c 'rm -f /var/lib/kinetic-hub/hub.db-wal /var/lib/kinetic-hub/hub.db-shm &&
         cp /backup/hub-2026-12-15.db /var/lib/kinetic-hub/hub.db &&
         chown 65532:65532 /var/lib/kinetic-hub/hub.db && chmod 600 /var/lib/kinetic-hub/hub.db'
docker compose start hub
```

The database holds device keys' public halves, GitHub logins and IDs, the
work queue and its results; it holds no secrets. The env file and the app
private key are secrets; back them up separately.

## Monitoring

- `GET /healthz` answers `{"ok":true}` while the process serves requests.
  Point an uptime check at `https://kinetic.example.org/healthz`.
- Logs are one JSON object per line on stdout (`journalctl -u kinetic-hub -f`
  or `docker compose logs -f hub`):
  - each request: time, client address, method, path, status, duration.
    Bodies, keys, codes and credentials are never logged.
  - each GitHub loop run, with counts: `job: sync`, `job: intake`,
    `job: publish`; and hourly `job: retention`.
  - failures carry `level: error`; alert on those. A failed loop run logs and
    carries on.
- The startup line (on stderr) gives the version, schema version, listen
  address and whether GitHub sign-in and the app are configured.

## Retention

Hourly, and at start, the hub deletes what can no longer matter:

| Table | Kept until |
| --- | --- |
| `device_nonce` | its 60-second replay window ends |
| `device_pair_requests`, `github_pair_requests` | the pairing code expires (10 to 15 minutes) |
| `intake_skips`, `intake_queued` | 90 days; a PR still open at the same head is fetched once more |
| `work_step.result` (checkpoint output) | 30 days after the review is posted, or the work is superseded or abandoned |

Checkpoints are needed until the review is assembled and posted, so an open
or assigned item keeps them however long it waits. Pruning clears only what
the agents wrote; who finished which step, in which attempt and when stays.
The contribution ledger (`work`, `work_attempt`, `work_step`,
`node_dispatch`, `work_publication`, `device_pair_keys`, `projects`) is never
pruned: it is the public record of who did what.

## Contributor sign-in with GitHub

Every contributor is a GitHub account. Kinetic records which account each
node belongs to, so its work is credited to that person on GitHub. With
`KINETIC_HUB_GITHUB_CLIENT_ID` set, nodes pair by signing in to GitHub; no
operator approval is needed.

The node shows a code and opens `https://github.com/login/device`. Nodes open
only that exact page, whatever a hub sends. Once the contributor signs in, the
hub reads their account ID and login, binds the node's key to it, and discards
the token. GitHub's device code and token are never stored.

- Only user accounts can pair, not organizations or bots.
- `KINETIC_HUB_GITHUB_MIN_AGE_DAYS` (default 30) refuses newer accounts, which
  makes throwaway accounts less useful.
- `KINETIC_HUB_GITHUB_ALLOW` limits sign-in to the listed logins.

A refused account sees the reason on its node, and nothing is paired. One
account can pair several computers. Without a client ID, the operator approves
each node at `/pair`: it shows the device name and key fingerprint before
approval.

Contributors join your hub by pairing with
`KINETIC_HUB=https://kinetic.example.org kinetic`. The node records the hub
with its key.

## Projects join through the GitHub App

A project joins by installing the app. The installation is the maintainers'
consent: the hub only takes in pull requests from repositories the app is
installed on, and only from public, unarchived ones. With the App ID and key
set, the hub:

- syncs the projects registry at startup and every 10 minutes. A repository
  the app can no longer reach (removed from the installation, uninstalled,
  suspended, made private or archived) becomes inactive but keeps its row;
  renames are followed by repository ID.
- runs intake every 2 minutes. For each active project it reads the open pull
  requests labelled `kinetic` and queues a review of each head commit as open
  work, credited to the PR's author so nobody is given their own PR. Drafts
  and PRs from deleted or private forks are skipped. A new push replaces open
  work for the old head. The patch is split into steps (see
  [Steps, checkpoints and leases](#steps-checkpoints-and-leases)).
- publishes every 2 minutes. Each finished review is assembled from its
  steps' checkpoints and posted to its pull request as a comment review on the
  reviewed commit, headed "Kinetic review · contributed by @a, @b": everyone
  whose agent finished a step, in order. Kinetic never approves or requests
  changes, so it cannot block a merge. The model's summary and findings are
  quoted with @mentions and #references neutralized. A hidden marker prevents
  duplicate posts after a crash. A failed post is retried up to 5 times;
  output that is not a valid review is never posted. The `work_publication`
  table records the review URL or the last error.

Installation tokens live only in memory and are never logged. A patch over
64 KiB is read in full, up to 2 MiB, and checked file by file against
GitHub's own file list. Patches over 2 MiB (or 256 steps), and patches the
checker cannot verify (binary files, for example), are not queued; they are
recorded once per head in `intake_skips`.

## Steps, checkpoints and leases

The hub is a preemptive work coordinator that saves context: when an agent
fails, stalls, runs out of quota or its owner pauses, the hub reclaims the
work quickly and a fresh agent on another eligible node continues from the
saved context, never redoing finished work.

**Steps.** `addWork` splits each review into ordered steps (`work_step`):
contiguous slices of the patch, whole files packed together while they fit
36,000 bytes (JSON-encoded), a larger file cut at hunk boundaries, then at
line boundaries. The plan is stored with the work, so checkpoints always
refer to the same steps. A patch that fits one step behaves exactly as a
single review did before.

**Attempts and leases.** A node takes work by polling with a free slot. The
hub records an attempt (`work_attempt`, one round each) holding a lease of
**2 minutes** (`leaseMs`). Every poll and heartbeat from the node renews the
lease of attempts it is running (granted, unfinished); nodes poll every 3 s
and heartbeat every 10 s while an agent works. Work queued for a node that
never starts it is not renewed. At hub start every open attempt gets a fresh
lease, so a hub restart or upgrade never reclaims anything.

**The task.** A node that polls with `steps: "kinetic.step.v1"` gets a
stepped task (`kinetic.step-task.v1`, an ordinary signed role task): its
source is a JSON *frame* for the first step it should do:

| Field | Meaning |
| --- | --- |
| `step`, `total` | This step (0-based) and the number of steps |
| `label`, `patch` | The files in this step and their diff |
| `done` | Finished steps: step, label, verdict and findings, newest kept when the 16 KB context budget is tight |
| `omitted` | Older finished steps left out of `done` |
| `notes` | The running summary from the last finished step |
| `resumed`, `others` | Steps finished before this attempt began, and how many by other accounts |
| `remaining` | Labels of the steps still to come |

**Checkpoints.** After each step the node sends
`{op:'checkpoint', id, digest, step, output}`, where `output` is the agent's
JSON `{verdict, findings, notes}`. The hub saves it with the step (who, which
attempt, when), renews the lease and answers `{accepted:true, next}`: the next
step's frame, or `null` when every step is done. The node then sends its
`result` (the last step's output); the hub accepts it only once every step
has a checkpoint. A replayed checkpoint gets the same answer; one for a step
out of order is refused.

**Yields.** A node gives running stepped work back with
`{op:'yield', id, digest, reason}`, reason `paused` (the contributor paused or
revoked the agent), `hours` (active hours ended), `quota` (the agent reported
a usage or rate limit; the node then rests 15 minutes) or `stopped` (the node
is shutting down). It yields within a second of the pause; the step in
progress is lost, every finished one is saved. A node that polls with limit 0
also hands back, at once, work queued for it that it has not started.

**Reclaiming.** On each node exchange the hub settles open attempts:

| Event | Attempt outcome | Counts as a failure |
| --- | --- | --- |
| All steps saved, result delivered | `finished` | |
| Node reports a failure (agent exited, did not start, crashed and restarted) | `failed` | yes |
| Node refuses the grant (paused, no free slot, lost grant) | `refused` | no |
| Node yields, or polls with no capacity while work is queued | `yielded` | no |
| Lease missed (2 min without a poll or heartbeat) | `expired` | only if the attempt saved no checkpoint |

The attempt's reason (`exited`, `declined`, `paused`, `lease`, ...) is kept
with it. A reclaimed dispatch is terminal (`node_release`): it is never offered
again, and anything its node sends later is answered
`{accepted:false, reclaimed:true}`. The work reopens at once with its
checkpoints; work whose every step is saved is done whatever its last attempt
did. After 3 failures (`maxAttempts`) the work is abandoned; handoffs never
count.

**Fairness.** Nobody gets their own pull request. An account that already
attempted a work item (and so failed, yielded or lost it) does not get it
again unless the item has waited open 30 minutes (`retakeMs`) with no one
else taking it. Open work is offered oldest first, so resumed work keeps its
place in the queue.

**Nodes without steps.** Nodes from 0.2.x poll without `steps`. They are only
given work that fits one step, as the single-review task they know; their
review becomes that step's checkpoint. They never receive multi-step work,
cannot yield (a pause lets their task finish) and keep the lease alive with
their polls and heartbeats as before.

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
| `GET /`, `/app.js`, `/style.css` | anyone | Public site: leaderboard and contributor profiles (embedded in the binary) |
| `GET /api/v1/...` | anyone | Public REST API, below |
| `GET/POST /pair` | operator | Without GitHub sign-in: enter a device's code, review its name and key fingerprint, approve |
| `POST /pair/request`, `/pair/status` | nodes | Request a pairing code and poll for approval |
| `POST /node/v1` | paired nodes | Signed polls, heartbeats, checkpoints, yields and results |
| `GET /healthz` | monitoring | Liveness |

Node operations on `/node/v1`: `poll` (with `limit`, `held`, `projectRoles`,
`reviewPart`, `steps`, `projects`), `heartbeat`, `result`, `failed`, `refused`,
`checkpoint` and `yield` (see
[Steps, checkpoints and leases](#steps-checkpoints-and-leases)). Errors:
`401 unknown-device` (not approved or revoked),
`403 clock` (node clock more than 60 s off; the reply carries the hub's
time), `403 denied`, `413` (body over 424 KiB), `429` with `Retry-After`, and
`503 unavailable` (storage error; retry).

## Public REST API

Read-only JSON under `/api/v1`, open to any origin (CORS `*`), cached for 15
seconds. Lists take `limit` (1–100, default 50) and `cursor` (from `next`).

| Endpoint | Returns |
| --- | --- |
| `GET /api/v1/stats` | Contributor and project counts, work by state, finished attempts, `steps` saved, `handoffs` |
| `GET /api/v1/projects` | Active registered projects with open and done work counts |
| `GET /api/v1/work?state=&repo=` | Work items: repo, PR number, head, role, state, attempts, who finished it (`contributor`), `steps`, `steps_done`, `handoffs` and everyone who finished a step (`contributors`) |
| `GET /api/v1/contributors` | GitHub accounts with device counts, finished attempts, `steps` finished and `credited` reviews; ranked by credited reviews, then finished attempts, then steps |
| `GET /api/v1/contributors/{login}` | One contributor, their `steps` and `credited` totals, and their 50 most recent attempts (with `steps` saved and the `reason` it ended); an attempt's outcome may now be `yielded` |

It never returns device keys or pins, device names, task sources or model
output.

## Limits

- Request bodies: 512 KiB.
- Requests per client address per minute: 5 code requests, 60 status checks,
  60 operator requests, 240 node requests, 240 API requests, 60 for anything else.
- Pairing: one live request per device key, at most 1000 pending overall.

## Queueing work by hand

The operator CLIs run from a source checkout against the same database:
[PROJECT-CLI.md](PROJECT-CLI.md) for public pull request work,
[STANDALONE-PILOT.md](STANDALONE-PILOT.md) for the fixed review task, and
[PANEL.md](PANEL.md) for the read-only panel.
