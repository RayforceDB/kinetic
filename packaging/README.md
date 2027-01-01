# Kinetic packaging

Run `./packaging/build.sh` for the release files. It needs Bun and either
`sha256sum` or `shasum`, and writes to `packaging/dist/`:

- `kinetic`: the host wrapper, a POSIX sh script with the release's version
  (from `packaging/node/kinetic`)
- `kinetic-node.tar.gz`: the node image's build context (the Dockerfile from
  `packaging/node/`, `package.json`, `src/node`, `src/shared`, no tests)
- `kinetic-hub-linux-x64`, `kinetic-hub-linux-arm64`: the hub
- `kinetic-board.tar.gz`: the board built, for a hub run from the binary
- `SHA256SUMS`

`sh packaging/hub-smoke.sh path/to/kinetic-hub [version]` starts a compiled
hub on a scratch database and checks health, a board's directory, web sign-in and backups.
`packaging/hub/` holds the hub's systemd unit, Dockerfile and Compose setup
(`docker-compose.yml` pulls the published image, `docker-compose.build.yml`
builds it from the checkout instead);
see [HUB.md](../HUB.md).

## The node's container

`packaging/node/Dockerfile` builds `kinetic-node` from `oven/bun:1.4.4` (pulled through `mirror.gcr.io`, Google's Docker Hub mirror, so builds do not hit Docker Hub's pull limits) with
git, tzdata and the Claude Code CLI (its official installer, the latest
version, since new models come with it; `CLAUDE_VERSION` pins one). It runs as a user with the contributor's uid and gid (build
arguments `UID`, `GID`), with `CLAUDE_CONFIG_DIR=~/.kinetic/claude`. Its
entry point is the `kinetic` command; the default is `kinetic run`.

The release workflow publishes the image, built with uid and gid 1000, as
`ghcr.io/rayforcedb/kinetic-node:VERSION` (also `X.Y` and `latest`) for
linux/amd64 and linux/arm64, beside `ghcr.io/rayforcedb/kinetic-hub`. The
wrapper pulls the one for its version once and tags it `kinetic-node:VERSION`;
for another uid or gid it adds a layer that renumbers the image's user. When
the pull fails it builds the image instead, from
`~/.local/share/kinetic/node-VERSION` (where the installer unpacks
`kinetic-node.tar.gz`). `KINETIC_SOURCE` builds from a checkout, and
`KINETIC_IMAGE` pulls and runs that image as it is. The wrapper runs the
container with `--init` and the engine's default capabilities (agents have
passwordless sudo inside; never `--privileged`), `~/.kinetic` mounted at
`/home/kinetic/.kinetic`, `KINETIC_NETWORK` set to the network it chose
(`--network host` when `kinetic network host` asked for it), the host's time
zone and, with Podman, `--userns=keep-id`. `kinetic up` adds `--restart unless-stopped`.

## Install

With a copy of `install.sh`, run `sh install.sh`. It downloads `SHA256SUMS`,
`kinetic` and `kinetic-node.tar.gz` from the release, checks both against the
manifest, installs `$HOME/.local/bin/kinetic` and unpacks the image sources.
It needs `curl`, `tar`, `gzip` and `sha256sum` or `shasum`; Docker or Podman
is needed to run `kinetic`. Shell profiles are left untouched.

## Offline fixtures

`./packaging/test.sh` checks the build, the installer and the wrapper against
local stand-ins for curl, uname, bun and docker. It uses Python 3 to drive
the wrapper through an automatic update in a pseudo-terminal. `bash packaging/pty-test.sh`
drives the node's guided setup in a terminal.
