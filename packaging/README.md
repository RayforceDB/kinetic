# Kinetic packaging

Run `./packaging/build.sh` for the release files. It needs Bun and either
`sha256sum` or `shasum`, and writes to `packaging/dist/`:

- `kinetic`: the host wrapper, a POSIX sh script with the release's version
  (from `packaging/node/kinetic`)
- `kinetic-node.tar.gz`: the node image's build context (the Dockerfile from
  `packaging/node/`, `package.json`, `src/node`, `src/shared`, no tests)
- `kinetic-hub-linux-x64`, `kinetic-hub-linux-arm64`: the hub, which embeds
  the public site from `site/`
- `SHA256SUMS`

`sh packaging/hub-smoke.sh path/to/kinetic-hub [version]` starts a compiled
hub on a scratch database and checks health, the embedded site and backups.
`packaging/hub/` holds the hub's systemd unit, Dockerfile and Compose setup;
see [HUB.md](../HUB.md).

## The node's container

`packaging/node/Dockerfile` builds `kinetic-node` from `oven/bun:1.4.4` with
git, tzdata and the Claude Code CLI (its official installer; `CLAUDE_VERSION`
pins one). It runs as a user with the contributor's uid and gid (build
arguments `UID`, `GID`), with `CLAUDE_CONFIG_DIR=~/.kinetic/claude`. Its
entry point is the `kinetic` command; the default is `kinetic run`.

The wrapper builds the image once per version from
`~/.local/share/kinetic/node-VERSION` (where the installer unpacks
`kinetic-node.tar.gz`), or from a checkout with `KINETIC_SOURCE`, or pulls
`KINETIC_IMAGE` instead. It runs the container with `--init --cap-drop ALL
--security-opt no-new-privileges`, `~/.kinetic` mounted at
`/home/kinetic/.kinetic`, the host's time zone and, with Podman,
`--userns=keep-id`. `kinetic up` adds `--restart unless-stopped`.

## Install

With a copy of `install.sh`, run `sh install.sh`. It downloads `SHA256SUMS`,
`kinetic` and `kinetic-node.tar.gz` from the release, checks both against the
manifest, installs `$HOME/.local/bin/kinetic` and unpacks the image sources.
It needs `curl`, `tar`, `gzip` and `sha256sum` or `shasum`; Docker or Podman
is needed to run `kinetic`. Shell profiles are left untouched.

## Offline fixtures

`./packaging/test.sh` checks the build, the installer and the wrapper against
local stand-ins for curl, uname, bun and docker. `bash packaging/pty-test.sh`
drives the node's guided setup in a terminal.

## Pairing vault (legacy)

This section and the smoke test below cover `setup-node.ts`, the keychain
pairing of nodes before the container. The node now keeps its key in
`~/.kinetic/node.key`; `setup-node.ts` stays only while the hub's older tests
import it.

The standalone CLI includes Bun, and `setup-node.ts` uses the destination
machine's credential store for its device private key. Linux needs libsecret
and a running Secret Service provider, such as GNOME Keyring or KWallet, on
the user's D-Bus session with an unlocked default collection. macOS needs an
accessible login keychain. [Bun Secrets documentation](https://bun.com/docs/runtime/secrets)

If setup reports that it is unavailable, check the vault in the same login
session as Kinetic. On Linux, start the Secret Service and unlock the default
collection, or run setup from a desktop session with those services available.
On macOS, unlock the login keychain and allow Kinetic access if prompted.
Retry setup once the vault is available. If an already paired key is missing,
restore access to the original keychain or collection. Pairing has no plaintext
fallback. `kinetic status` and `kinetic pause` work without the vault.

## Isolated vault smoke test

On Linux, run `./packaging/vault-smoke.sh` with Bun, libsecret, `dbus-daemon`,
`dbus-send`, and `gnome-keyring-daemon` installed. It starts a private bus and
keyring under a temporary home. On macOS, use a disposable VM with a fresh
local user and an unlocked, empty login keychain. From that user's login
session, run `./packaging/vault-smoke.sh --disposable-macos-vm` and discard the
VM afterward. Leave the VM disconnected from live accounts and keychain sync.

The test compiles a native fixture that runs `setup-node.ts` with an in-memory
database and local pairing stubs. It checks that a generated device key can
be stored, read back and deleted. The test prints only status messages and
returns nonzero if isolation is unavailable or a check fails.
