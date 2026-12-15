# Standalone Kinetic CLI packaging

Run `./packaging/build.sh` to compile `src/node/kinetic.ts`.
The build requires Bun and either `sha256sum` or `shasum`. Bun may download
target runtimes for cross-compilation.

It also compiles the hub, `src/hub/kinetic-hub.ts`, which embeds the public
site from `site/`. The script writes seven release files to
`packaging/dist/`. The Linux x64 builds use Bun's baseline target.

- `kinetic-linux-x64`
- `kinetic-linux-arm64`
- `kinetic-darwin-x64`
- `kinetic-darwin-arm64`
- `kinetic-hub-linux-x64`
- `kinetic-hub-linux-arm64`
- `SHA256SUMS`

`sh packaging/hub-smoke.sh path/to/kinetic-hub [version]` starts a compiled
hub on a scratch database and checks health, the embedded site and backups.
`packaging/hub/` holds the hub's systemd unit, Dockerfile and Compose setup;
see [HUB.md](../HUB.md).

The installer expects those exact asset names on the latest GitHub release of
`RayforceDB/kinetic`. Keep the manifest and binaries together from the same
build.

## Install

With a copy of `install.sh`, run `sh install.sh`. The installer uses `curl`
and either `sha256sum` or `shasum` to download and verify the binary for the
current platform. It installs to `$HOME/.local/bin/kinetic` as the current
user. Git, Bun, and sudo are unnecessary on the install machine.

Run `"$HOME/.local/bin/kinetic"` directly, or add its directory to `PATH`
for the current shell:

```sh
export PATH="$HOME/.local/bin:$PATH"
kinetic
```

For future shells, add the export to your shell's startup file yourself if
needed. The installer leaves shell profiles untouched.

## Offline fixtures

Run `./packaging/test.sh` to check the build commands and installer against
local fixtures.

## Pairing vault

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
